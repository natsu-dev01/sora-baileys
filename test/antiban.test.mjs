import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AntiBanPolicy,
  AntiBanError,
  BALANCED_ANTIBAN,
  PARANOID_ANTIBAN,
  BaileysClient,
  MockAdapter,
  classifyLink,
  extractGroupInviteLinks,
  extractLinks,
  inspectLinks,
  isGroupInviteLink,
} from '../dist/index.js'
import { classifyClose, normalizeMessage } from '../dist/adapters/baileys-adapter.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Reloj falso controlable para probar la política de forma determinista.
function fakeClock(start = new Date(2024, 0, 1, 12, 0, 0).getTime()) {
  let now = start
  return {
    now: () => now,
    set: (value) => { now = value },
    advance: (ms) => { now += ms },
  }
}

const fastOptions = {
  backoff: { baseMs: 5, maxMs: 20, jitter: 0 },
  restartDelayMs: 5,
  heartbeatEveryMs: 1000,
  staleAfterMs: 5000,
  sending: {
    maxConcurrent: 1,
    messagesPerMinute: 0,
    perRecipientCooldownMs: 0,
    jitterMs: 0,
    sendTimeoutMs: 0,
  },
}

async function connectedClient(sessionDir, extra = {}) {
  const adapter = new MockAdapter({ connectDelayMs: 5, qrOnFresh: false })
  adapter.markLinked()
  const client = new BaileysClient({ ...fastOptions, adapter, sessionDir, ...extra })
  const connected = client.waitForEvent('connected', 2000)
  await client.start()
  await connected
  return { adapter, client }
}

// --- Utilidades de links ---------------------------------------------------

test('extractLinks y classifyLink detectan invites, acortadores y URLs', () => {
  const text = 'Únete https://chat.whatsapp.com/ABC123 o mira https://bit.ly/x y docs https://sora.dev/guia.'
  const links = extractLinks(text)
  assert.deepEqual(links, [
    'https://chat.whatsapp.com/ABC123',
    'https://bit.ly/x',
    'https://sora.dev/guia',
  ])

  assert.equal(classifyLink('https://chat.whatsapp.com/ABC123'), 'group-invite')
  assert.equal(classifyLink('https://wa.me/joinchat/XYZ'), 'group-invite')
  assert.equal(classifyLink('https://wa.me/5215512345678'), 'url')
  assert.equal(classifyLink('https://bit.ly/abc'), 'shortener')
  assert.equal(classifyLink('https://sora.dev'), 'url')
  assert.equal(isGroupInviteLink('https://chat.whatsapp.com/ABC'), true)

  const invites = extractGroupInviteLinks(text)
  assert.deepEqual(invites, ['https://chat.whatsapp.com/ABC123'])

  const info = inspectLinks('ve a https://bit.ly/x y a https://chat.whatsapp.com/ZZZ')
  assert.equal(info.shorteners.length, 1)
  assert.equal(info.invites.length, 1)
  assert.equal(info.links.length, 2)

  assert.deepEqual(extractLinks('sin links aquí'), [])
  assert.equal(classifyLink('no es una url'), undefined)
})

test('normalizeMessage expone links y groupInviteLinks del mensaje entrante', () => {
  const msg = normalizeMessage({
    key: { id: 'l1', remoteJid: '1234@s.whatsapp.net' },
    message: { conversation: 'únete https://chat.whatsapp.com/ABC y https://bit.ly/x' },
  })
  assert.deepEqual(msg.links, ['https://chat.whatsapp.com/ABC', 'https://bit.ly/x'])
  assert.deepEqual(msg.groupInviteLinks, ['https://chat.whatsapp.com/ABC'])

  const plain = normalizeMessage({
    key: { id: 'l2', remoteJid: '1234@s.whatsapp.net' },
    message: { conversation: 'hola sin links' },
  })
  assert.equal(plain.links, undefined)
  assert.equal(plain.groupInviteLinks, undefined)
})

// --- classifyClose: connectionReplaced -------------------------------------

test('classifyClose mapea 440 (connectionReplaced) a "replaced"', () => {
  const mod = {
    DisconnectReason: {
      loggedOut: 401, badSession: 500, forbidden: 403,
      restartRequired: 515, connectionReplaced: 440,
    },
  }
  assert.equal(classifyClose(mod, { statusCode: 440 }), 'replaced')
  assert.equal(classifyClose(mod, { statusCode: 403 }), 'banned')
  assert.equal(classifyClose(mod, { statusCode: 515 }), 'restart')
  assert.equal(classifyClose(mod, { statusCode: 999 }), 'network')
})

// --- Política: esperas y bloqueos (inspect, determinista) ------------------

test('la política computa esperas de calentamiento y horas tranquilas', () => {
  const clock = fakeClock()
  const quietNow = new Date(2024, 0, 1, 3, 0, 0).getTime()

  const warm = new AntiBanPolicy(
    { warmup: { enabled: true, messages: 50, maxDelayMs: 2000 } },
    { now: clock.now, lifetimeSends: () => 0 },
  )
  const v = warm.inspect({ to: '1@s.whatsapp.net', isGroup: false, text: 'hola' })
  assert.equal(v.waitMs, 2000)
  assert.ok(v.reasons.includes('warmup'))

  const mature = new AntiBanPolicy(
    { warmup: { enabled: true, messages: 50, maxDelayMs: 2000 } },
    { now: clock.now, lifetimeSends: () => 50 },
  )
  assert.equal(mature.inspect({ to: '1@s.whatsapp.net', isGroup: false, text: 'hola' }).waitMs, 0)

  clock.set(quietNow)
  const quiet = new AntiBanPolicy(
    { quietHours: { start: 1, end: 6, delayMs: 4000 } },
    { now: clock.now },
  )
  const qv = quiet.inspect({ to: '1@s.whatsapp.net', isGroup: false, text: 'hola' })
  assert.equal(qv.waitMs, 4000)
  assert.ok(qv.reasons.includes('quiet-hours'))

  // Fuera del periodo tranquilo (mediodía) no hay espera.
  clock.set(new Date(2024, 0, 1, 12, 0, 0).getTime())
  assert.equal(quiet.inspect({ to: '1@s.whatsapp.net', isGroup: false, text: 'hola' }).waitMs, 0)
})

test('la política bloquea acortadores cuando blockShorteners está activo', () => {
  const clock = fakeClock()
  const policy = new AntiBanPolicy({ blockShorteners: true }, { now: clock.now })
  const verdict = policy.inspect({ to: '1@s.whatsapp.net', isGroup: false, text: 've a https://bit.ly/abc' })
  assert.equal(verdict.block?.code, 'SHORTENER_BLOCKED')
})

test('la política aplica cooldown de invitación y tope horario de invites', async () => {
  const clock = fakeClock()
  const invite = { to: '1@s.whatsapp.net', isGroup: false, text: 'únete https://chat.whatsapp.com/ABC' }

  // Solo cooldown (tope desactivado): el primer admit no espera, el segundo computa la espera.
  const cooldown = new AntiBanPolicy(
    { inviteCooldownMs: 5000, maxInviteSharesPerHour: 0 },
    { now: clock.now },
  )
  await cooldown.admit(invite) // lastInviteAt = 0 -> sin espera, registra
  const wait = cooldown.inspect(invite)
  assert.equal(wait.waitMs, 5000)
  assert.ok(wait.reasons.includes('invite-cooldown'))

  // Tope horario: con cooldown 0, el segundo invite se bloquea al instante.
  const cap = new AntiBanPolicy(
    { inviteCooldownMs: 0, maxInviteSharesPerHour: 1 },
    { now: clock.now },
  )
  await cap.admit(invite)
  const blocked = cap.inspect(invite)
  assert.equal(blocked.block?.code, 'INVITE_LIMIT')
  await assert.rejects(() => cap.admit(invite), (error) => error instanceof AntiBanError && error.code === 'INVITE_LIMIT')
})

test('la política limita grupos distintos por hora y cooldown por grupo', async () => {
  const clock = fakeClock()
  const g1 = { to: 'g1@g.us', isGroup: true, text: 'hola' }
  const g2 = { to: 'g2@g.us', isGroup: true, text: 'hola' }

  const diversity = new AntiBanPolicy(
    { maxGroupsPerHour: 1, groupCooldownMs: 0 },
    { now: clock.now },
  )
  await diversity.admit(g1)
  assert.equal(diversity.inspect(g2).block?.code, 'GROUP_LIMIT')
  // El mismo grupo repetido no cuenta como nuevo.
  assert.equal(diversity.inspect(g1).block, undefined)

  const cooldown = new AntiBanPolicy(
    { maxGroupsPerHour: 0, groupCooldownMs: 3000 },
    { now: clock.now },
  )
  await cooldown.admit(g1)
  assert.equal(cooldown.inspect(g1).waitMs, 3000)
})

test('la política aplica topes por chat (hora y día)', async () => {
  const clock = fakeClock()
  const ctx = { to: '1@s.whatsapp.net', isGroup: false, text: 'hola' }

  const hourly = new AntiBanPolicy({ maxPerChatPerHour: 1 }, { now: clock.now })
  await hourly.admit(ctx)
  assert.equal(hourly.inspect(ctx).block?.code, 'CHAT_HOUR_LIMIT')

  const daily = new AntiBanPolicy({ maxPerChatPerDay: 1 }, { now: clock.now })
  await daily.admit(ctx)
  assert.equal(daily.inspect(ctx).block?.code, 'CHAT_DAY_LIMIT')
})

test('la política limita envíos con link por hora', async () => {
  const clock = fakeClock()
  const ctx = { to: '1@s.whatsapp.net', isGroup: false, text: 'mira https://sora.dev' }
  const policy = new AntiBanPolicy({ maxLinkSendsPerHour: 1, maxInviteSharesPerHour: 0 }, { now: clock.now })
  await policy.admit(ctx)
  assert.equal(policy.inspect(ctx).block?.code, 'LINK_LIMIT')
})

test('los presets equilibrado y paranoico traen valores coherentes', () => {
  assert.ok(BALANCED_ANTIBAN.maxInviteSharesPerHour < PARANOID_ANTIBAN.maxInviteSharesPerHour * 4)
  assert.equal(PARANOID_ANTIBAN.blockShorteners, true)
  assert.equal(PARANOID_ANTIBAN.warmup.enabled, true)
  assert.equal(BALANCED_ANTIBAN.warmup.enabled, false)
  assert.ok(PARANOID_ANTIBAN.inviteCooldownMs > BALANCED_ANTIBAN.inviteCooldownMs)
})

// --- Integración con el cliente --------------------------------------------

test('el cliente bloquea el segundo share de un invite link con antiBan', async () => {
  const { client } = await connectedClient('antiban-invite-test', {
    antiBan: { maxInviteSharesPerHour: 1, inviteCooldownMs: 0 },
  })

  const text = 'únete https://chat.whatsapp.com/ABC123'
  const first = await client.sendText('1@s.whatsapp.net', text)
  assert.equal(first.queued, false)

  await assert.rejects(
    () => client.sendText('1@s.whatsapp.net', text),
    (error) => error instanceof AntiBanError && error.code === 'INVITE_LIMIT',
  )

  await client.stop()
})

test('sin antiBan el cliente no aplica topes (comportamiento previo)', async () => {
  const { client } = await connectedClient('antiban-off-test')
  const text = 'únete https://chat.whatsapp.com/ABC123'
  await client.sendText('1@s.whatsapp.net', text)
  const second = await client.sendText('1@s.whatsapp.net', text)
  assert.equal(second.queued, false)
  await client.stop()
})

test('client.extractGroupInviteLinks lee de texto o mensaje', async () => {
  const { client } = await connectedClient('antiban-extract-test')
  assert.deepEqual(
    client.extractGroupInviteLinks('ve https://chat.whatsapp.com/XYZ'),
    ['https://chat.whatsapp.com/XYZ'],
  )
  const msg = { text: 'link https://chat.whatsapp.com/ABC' }
  assert.deepEqual(client.extractGroupInviteLinks(msg), ['https://chat.whatsapp.com/ABC'])
  assert.deepEqual(client.extractLinks('nada'), [])
  await client.stop()
})

test('connectionReplaced detiene el cliente por defecto y reconecta con opción', async () => {
  {
    const { adapter, client } = await connectedClient('antiban-replaced-stop')
    const stopped = client.waitForState('stopped', 2000)
    adapter.drop('replaced')
    await stopped
    assert.equal(client.status.state, 'stopped')
    await client.stop()
  }
  {
    const adapter = new MockAdapter({ connectDelayMs: 5, qrOnFresh: false })
    adapter.markLinked()
    const client = new BaileysClient({
      ...fastOptions,
      adapter,
      sessionDir: 'antiban-replaced-reconnect',
      reconnectOnReplaced: true,
    })
    const first = client.waitForEvent('connected', 2000)
    await client.start()
    await first
    const second = client.waitForEvent('connected', 3000)
    adapter.drop('replaced')
    await second
    assert.equal(client.status.state, 'connected')
    await client.stop()
  }
})

test('un socket sano y tranquilo sobrevive al primer latido stale y se reconecta al confirmar', async () => {
  const adapter = new MockAdapter({ connectDelayMs: 5, qrOnFresh: false })
  adapter.markLinked()
  const client = new BaileysClient({
    ...fastOptions,
    adapter,
    sessionDir: 'antiban-stale-confirm',
    heartbeatEveryMs: 1000,
    staleAfterMs: 2000,
    staleConfirmBeats: 2,
  })

  const connected = client.waitForEvent('connected', 2000)
  await client.start()
  await connected

  // Antes de que venza `staleAfterMs` + un latido, la conexión sigue viva.
  await delay(2500)
  assert.equal(client.status.state, 'connected')

  // Tras confirmar el stale en dos latidos, fuerza reconexión.
  const stale = client.waitForEvent('disconnected', 8000, (p) => p.reason === 'stale')
  await stale
  await client.stop()
})