import test from 'node:test'
import assert from 'node:assert/strict'
import { BaileysClient, MockAdapter } from '../dist/index.js'
import { normalizeMessage } from '../dist/adapters/baileys-adapter.js'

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

test('normalizeMessage clasifica medios entrantes con sus metadatos', () => {
  const image = normalizeMessage({
    key: { id: 'img-1', remoteJid: '1234@s.whatsapp.net', fromMe: false },
    message: {
      imageMessage: {
        caption: 'mi foto',
        mimetype: 'image/jpeg',
        fileLength: { low: 12345, high: 0, unsigned: true },
        url: 'https://cdn.test/x.jpg',
      },
    },
    messageTimestamp: 1700000000,
  })
  assert.equal(image.type, 'image')
  assert.equal(image.caption, 'mi foto')
  assert.equal(image.text, 'mi foto')
  assert.equal(image.mimetype, 'image/jpeg')
  assert.equal(image.fileSize, 12345)
  assert.deepEqual(image.key, { id: 'img-1', remoteJid: '1234@s.whatsapp.net', fromMe: false })

  const voice = normalizeMessage({
    key: { id: 'aud-1', remoteJid: '1234@s.whatsapp.net' },
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', seconds: 12, ptt: true } },
  })
  assert.equal(voice.type, 'audio')
  assert.equal(voice.duration, 12)
  assert.equal(voice.voiceNote, true)

  const doc = normalizeMessage({
    key: { id: 'doc-1', remoteJid: '1234@s.whatsapp.net' },
    message: {
      documentMessage: {
        title: 'reporte.pdf',
        fileName: 'reporte.pdf',
        mimetype: 'application/pdf',
        fileLength: 2048,
        caption: 'adjunto',
      },
    },
  })
  assert.equal(doc.type, 'document')
  assert.equal(doc.fileName, 'reporte.pdf')
  assert.equal(doc.mimetype, 'application/pdf')
  assert.equal(doc.fileSize, 2048)
  assert.equal(doc.caption, 'adjunto')

  const location = normalizeMessage({
    key: { id: 'loc-1', remoteJid: '1234@s.whatsapp.net' },
    message: { locationMessage: { degreesLatitude: 19.4326, degreesLongitude: -99.1332 } },
  })
  assert.equal(location.type, 'location')
  assert.equal(location.latitude, 19.4326)
  assert.equal(location.longitude, -99.1332)

  const sticker = normalizeMessage({
    key: { id: 'stk-1', remoteJid: '1234@s.whatsapp.net' },
    message: { stickerMessage: { mimetype: 'image/webp' } },
  })
  assert.equal(sticker.type, 'sticker')

  const text = normalizeMessage({
    key: { id: 'txt-1', remoteJid: '1234@s.whatsapp.net' },
    message: { conversation: 'hola' },
  })
  assert.equal(text.type, 'text')

  const reply = normalizeMessage({
    key: { id: 'btn-1', remoteJid: '1234@s.whatsapp.net' },
    message: { buttonsResponseMessage: { selectedButtonId: 'yes', selectedDisplayText: 'Sí' } },
  })
  assert.equal(reply.type, 'button')
  assert.equal(reply.buttonId, 'yes')

  const unknown = normalizeMessage({
    key: { id: 'unk-1', remoteJid: '1234@s.whatsapp.net' },
    message: { somethingNewMessage: {} },
  })
  assert.equal(unknown.type, 'unknown')
})

test('sendImage envía buffers con caption, citas y kind media', async () => {
  const { adapter, client } = await connectedClient('media-image-test')
  const buffer = Buffer.from('fake-jpeg')
  const quoted = { key: { id: 'orig' }, message: { conversation: 'original' } }

  const sent = client.waitForEvent('sent', 2000, (p) => p.kind === 'media')
  const result = await client.sendImage('1234@s.whatsapp.net', buffer, {
    caption: 'mi foto',
    quoted,
  })
  assert.equal(result.queued, false)
  await sent

  assert.equal(adapter.sentMedia.length, 1)
  assert.equal(adapter.sentMedia[0].to, '1234@s.whatsapp.net')
  assert.ok(Buffer.isBuffer(adapter.sentMedia[0].content.image))
  assert.equal(adapter.sentMedia[0].content.image.toString(), 'fake-jpeg')
  assert.equal(adapter.sentMedia[0].content.caption, 'mi foto')
  assert.equal(adapter.sentMetadata[0].quoted, quoted)
  assert.match(adapter.sentMetadata[0].id, /^local-/)

  await client.stop()
})

test('sendImage convierte URLs a { url } y sendVideo/sendAudio/sendSticker respetan opciones', async () => {
  const { adapter, client } = await connectedClient('media-sources-test')

  await client.sendImage('1@s.whatsapp.net', 'https://cdn.test/a.jpg')
  assert.deepEqual(adapter.sentMedia[0].content.image, { url: 'https://cdn.test/a.jpg' })

  await client.sendVideo('1@s.whatsapp.net', Buffer.from('vid'), { gifPlayback: true, caption: 'gif' })
  assert.equal(adapter.sentMedia[1].content.gifPlayback, true)
  assert.equal(adapter.sentMedia[1].content.caption, 'gif')

  await client.sendAudio('1@s.whatsapp.net', Buffer.from('aud'), { ptt: true, seconds: 9 })
  assert.equal(adapter.sentMedia[2].content.ptt, true)
  assert.equal(adapter.sentMedia[2].content.seconds, 9)

  await client.sendSticker('1@s.whatsapp.net', 'https://cdn.test/s.webp', { isAnimated: true })
  assert.deepEqual(adapter.sentMedia[3].content.sticker, { url: 'https://cdn.test/s.webp' })
  assert.equal(adapter.sentMedia[3].content.isAnimated, true)

  await client.stop()
})

test('sendDocument infiere el mimetype del fileName y lo exige si no hay forma de adivinarlo', async () => {
  const { adapter, client } = await connectedClient('media-document-test')

  await client.sendDocument('1@s.whatsapp.net', Buffer.from('pdf'), { fileName: 'reporte.pdf' })
  assert.equal(adapter.sentMedia[0].content.mimetype, 'application/pdf')
  assert.equal(adapter.sentMedia[0].content.fileName, 'reporte.pdf')

  await client.sendDocument('1@s.whatsapp.net', Buffer.from('zip'), {
    fileName: 'datos.xlsx',
    mimetype: 'application/octet-stream',
  })
  assert.equal(adapter.sentMedia[1].content.mimetype, 'application/octet-stream')

  await assert.rejects(
    () => client.sendDocument('1@s.whatsapp.net', Buffer.from('x'), {}),
    /mimetype/,
  )
  await assert.rejects(
    () => client.sendDocument('1@s.whatsapp.net', Buffer.from('x'), { fileName: 'sin-extension' }),
    /mimetype/,
  )

  await client.stop()
})

test('la multimedia se encola durante una caída y se envía intacta al reconectar', async () => {
  const adapter = new MockAdapter({ connectDelayMs: 5, qrOnFresh: false })
  adapter.markLinked()
  const client = new BaileysClient({ ...fastOptions, adapter, sessionDir: 'media-queue-test' })

  const firstConnected = client.waitForEvent('connected', 2000)
  await client.start()
  await firstConnected

  const disconnected = client.waitForEvent('disconnected', 2000, (p) => p.reason === 'network')
  const secondConnected = client.waitForEvent('connected', 3000)
  const flushed = client.waitForEvent('flushed', 3000)
  adapter.drop('network')
  await disconnected

  const buffer = Buffer.from('queued-media')
  const queued = await client.sendImage('1@s.whatsapp.net', buffer, { caption: 'en cola' })
  assert.equal(queued.queued, true)
  assert.equal(client.status.queueSize, 1)

  await secondConnected
  assert.equal((await flushed).sent, 1)
  assert.equal(adapter.sentMedia.length, 1)
  assert.equal(adapter.sentMedia[0].content.caption, 'en cola')
  assert.equal(adapter.sentMedia[0].content.image.toString(), 'queued-media')

  await client.stop()
})

test('sendReaction registra la reacción y falla sin conexión activa', async () => {
  const { adapter, client } = await connectedClient('reaction-test')

  await client.sendReaction('1234@s.whatsapp.net', { id: 'msg-1', remoteJid: '1234@s.whatsapp.net', fromMe: false }, '🔥')
  assert.equal(adapter.sentReactions.length, 1)
  assert.equal(adapter.sentReactions[0].reaction, '🔥')
  assert.equal(adapter.sentReactions[0].key.id, 'msg-1')

  await assert.rejects(() => client.sendReaction('1@s.whatsapp.net', {}, '👍'), /clave del mensaje/)

  await client.stop()
  await assert.rejects(
    () => client.sendReaction('1@s.whatsapp.net', { id: 'x' }, '👍'),
    /conexión activa/,
  )
})

test('sendRead marca los mensajes como leídos y valida las claves', async () => {
  const { adapter, client } = await connectedClient('read-test')

  const keys = [
    { id: 'a', remoteJid: '1234@s.whatsapp.net', fromMe: false },
    { id: 'b', remoteJid: '1234@s.whatsapp.net', fromMe: false },
  ]
  await client.sendRead('1234@s.whatsapp.net', keys)
  assert.equal(adapter.readReceipts.length, 1)
  assert.deepEqual(adapter.readReceipts[0].keys, keys)

  await assert.rejects(() => client.sendRead('1@s.whatsapp.net', []), /al menos una clave/)

  await client.stop()
})

test('downloadMedia devuelve el medio del mensaje entrante', async () => {
  const { adapter, client } = await connectedClient('download-test')

  const received = client.waitForEvent('message', 2000)
  adapter.pushMessage({ id: 'media-in-1', type: 'image', caption: 'entra', mimetype: 'image/png' })
  const message = await received

  const buffer = await client.downloadMedia(message)
  assert.ok(Buffer.isBuffer(buffer))
  assert.equal(buffer.toString(), 'mock-media:media-in-1')
  assert.equal(adapter.downloadedMedia[0].id, 'media-in-1')

  await client.stop()
})

test('sendText pasa quoted a través de metadata hacia el transporte', async () => {
  const { adapter, client } = await connectedClient('quoted-text-test')

  const quoted = { key: { id: 'orig' }, message: { conversation: 'original' } }
  await client.sendText('1@s.whatsapp.net', 'respondiendo', { quoted })
  assert.equal(adapter.sentMetadata[0].quoted, quoted)

  await client.stop()
})