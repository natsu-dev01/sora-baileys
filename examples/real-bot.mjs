import { BaileysClient, isAntiBanError } from '../dist/index.js'

/**
 * Bot real. Requiere el peer opcional:
 *   npm install @whiskeysockets/baileys
 *
 * Opcional: PHONE_NUMBER=52155... para usar pairing code en vez de QR.
 */
const client = new BaileysClient({
  sessionDir: './sessions/real-bot',
  appName: 'Sora Bot',
  phoneNumber: process.env.PHONE_NUMBER,
  printQR: false,
  backoff: { baseMs: 1000, maxMs: 60_000, jitter: 0.3 },
  socketOptions: {
    // Baileys dibuja el QR en terminal cuando no hay sesión guardada.
    printQRInTerminal: !process.env.PHONE_NUMBER,
    markOnlineOnConnect: false,
  },
  // Protección anti-baneo: topes por grupo/chat/link, cooldown al compartir
  // invites y calentamiento de número nuevo. Ajusta los valores a tu caso.
  antiBan: {
    maxGroupsPerHour: 30,
    groupCooldownMs: 3000,
    maxPerChatPerHour: 50,
    maxInviteSharesPerHour: 6,
    inviteCooldownMs: 120_000,
    blockShorteners: false,
    warmup: { enabled: true, messages: 40, maxDelayMs: 2500 },
  },
})

client.on('qr', ({ raw }) => console.log('QR recibido (valor raw):', raw))
client.on('pairingCode', ({ code }) => console.log('Código de vinculación:', code))
client.on('connected', () => console.log('✅ conectado'))
client.on('disconnected', ({ reason, willReconnect }) => {
  console.log(`🔌 desconectado: ${reason} | reconectar: ${willReconnect}`)
})
client.on('error', ({ where, error }) => console.error(`error en ${where}:`, error))
client.on('button', (reply) => {
  console.log(`🔘 ${reply.from} pulsó ${reply.buttonId} (${reply.buttonText ?? ''})`)
})
client.on('message', async (message) => {
  const text = message.text.trim().toLowerCase()
  console.log(`mensaje de ${message.from}: ${message.text || '[respuesta de botón]'}`)

  try {
    if (text === 'ping') {
      await client.sendText(message.from, 'pong 🤖')
    } else if (text === '/link') {
      // Extrae y devuelve los links de invitación a grupo del mensaje recibido.
      const invites = client.extractGroupInviteLinks(message)
      const reply = invites.length > 0
        ? `Links de grupo detectados:\n${invites.join('\n')}`
        : 'Ese mensaje no trae links de invitación a grupo.'
      await client.sendText(message.from, reply)
    } else if (text === '/foto') {
      await client.sendImage(message.from, 'https://picsum.photos/640/480', {
        caption: 'foto de ejemplo 📷',
        quoted: message.raw,
      })
    } else if (text === '/reaccion') {
      await client.sendReaction(message.from, message.key, '🔥')
    } else if (text === '/botones') {
      await client.sendButtons(
        message.from,
        'Elige una opción',
        [
          { id: 'opcion_1', label: 'Opción 1' },
          { id: 'opcion_2', label: 'Opción 2' },
          { id: 'opcion_3', label: 'Opción 3' },
        ],
        { header: 'Sora Baileys', footer: 'Respuesta rápida' },
      )
    }
  } catch (error) {
    // Un tope anti-ban duro no es un fallo del bot: se salta el envío y sigue.
    if (isAntiBanError(error)) {
      console.warn(`⛔ anti-ban (${error.code}): ${error.message}`)
    } else {
      throw error
    }
  }
})

const shutdown = async () => {
  console.log('deteniendo...')
  await client.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

await client.start()
console.log('bot iniciado; status:', client.status)
