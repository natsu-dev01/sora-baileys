import {
  getInteractiveReply,
  normalizeButtons,
  sendButtons as sendInteractiveButtons,
  sendCarousel as sendInteractiveCarousel,
  sendInteractiveMessage as relayRawInteractive,
  sendList as sendInteractiveList,
  sendListMessage as sendClassicList,
  sendTemplateButtons as sendInteractiveTemplateButtons,
} from '../core/interactive.js'
import type {
  ButtonInput,
  CarouselCardInput,
  InteractiveDeps,
  InteractiveSocket,
  UpstreamHelpers,
} from '../core/interactive.js'
import { readFileSync } from 'node:fs'
import { createRetryCache } from '../core/message-store.js'
import { extractGroupInviteLinks, extractLinks } from '../core/antiban.js'
import { toMillis } from '../core/time.js'
import type {
  AdvancedInteractiveOptions,
  AuthSession,
  ButtonMessageOptions,
  CarouselCard,
  CarouselOptions,
  CloseReason,
  ConnectAdapterOptions,
  ListMessageContent,
  LiveSocket,
  LoggerLike,
  MessageKey,
  MessageRetryOptions,
  MessageStore,
  MessageType,
  NormalizedMessage,
  RawInteractiveOptions,
  TemplateButtonsContent,
  SocketAdapter,
} from '../types.js'

/**
 * Tipos estructurales mínimos. Evitamos depender de los tipos de Baileys en
 * tiempo de compilación: el paquete es un peer opcional.
 */
interface DisconnectReasonMap {
  loggedOut: number
  forbidden: number
  badSession: number
  restartRequired: number
  [key: string]: number
}

interface BaileysModule {
  makeWASocket: (options: Record<string, unknown>) => BaileysSocket
  useMultiFileAuthState: (dir: string) => Promise<{
    state: Record<string, unknown>
    saveCreds: () => Promise<void>
  }>
  DisconnectReason: DisconnectReasonMap
  Browsers: {
    ubuntu: (name: string) => unknown
    windows: (name: string) => unknown
  }
  downloadMediaMessage?: (
    message: Record<string, unknown>,
    type: 'buffer' | 'stream',
    options?: Record<string, unknown>,
    ctx?: Record<string, unknown>,
  ) => Promise<Buffer>
}

interface BaileysSocket {
  ev: {
    on(event: string, listener: (payload: never) => void): void
  }
  sendMessage(jid: string, content: Record<string, unknown>, options?: Record<string, unknown>): Promise<{
    key?: { id?: string }
  } | undefined>
  requestPairingCode?: (phoneNumber: string) => Promise<string>
  requestPlaceholderResend?: (
    key: Record<string, unknown>,
    data?: Record<string, unknown>,
  ) => Promise<string | undefined>
  sendPresenceUpdate?: (presence: string, jid: string) => Promise<void>
  newsletterFollow?: (jid: string) => Promise<unknown>
  newsletterMute?: (jid: string) => Promise<unknown>
  readMessages?: (keys: Record<string, unknown>[]) => Promise<void>
  sendReceipts?: (keys: Record<string, unknown>[], type: string) => Promise<void>
  sendReceipt?: (jid: string, participant: string | undefined, messageIds: string[], type: string) => Promise<void>
  relayMessage?(
    jid: string,
    message: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>
  waUploadToServer?(source: unknown, type?: string): Promise<unknown>
  end?: (error?: unknown) => void
  authState?: { creds?: { registered?: boolean; me?: { id?: string } } }
  user?: { id?: string }
  ws?: { readyState?: number }
}

let cachedModule: BaileysModule | undefined

async function importTransport(specifier: string): Promise<BaileysModule> {
  // Specifier variable: mantiene el peer opcional fuera del grafo de tipos.
  return (await import(specifier)) as unknown as BaileysModule
}

async function loadBaileysModule(logger?: LoggerLike): Promise<BaileysModule> {
  if (cachedModule) return cachedModule
  try {
    // Preferimos el subpath propio; si el peer no está instalado caemos al directo.
    cachedModule = await importTransport('@sora/baileys/upstream')
  } catch {
    try {
      cachedModule = await importTransport('@whiskeysockets/baileys')
    } catch (error) {
      logger?.error('@whiskeysockets/baileys is required for BaileysAdapter')
      throw new Error(
        'BaileysAdapter necesita @whiskeysockets/baileys. Instálalo con: npm install @whiskeysockets/baileys',
        { cause: error },
      )
    }
  }
  return cachedModule
}

/**
 * Defaults de reintento más conservadores que los de Baileys. Los valores
 * agresivos (250 ms, 5 reintentos, recreación automática de sesión) disparan
 * ráfagas de `retryReceipt` y bucles de `Bad MAC` en cuentas con mucho tráfico.
 */
export function resolveBaileysRetryOptions(retry: MessageRetryOptions = {}): {
  retryRequestDelayMs: number
  maxMsgRetryCount: number
  enableAutoSessionRecreation: boolean
  enableRecentMessageCache: boolean
} {
  return {
    retryRequestDelayMs: Math.max(0, retry.retryRequestDelayMs ?? 1000),
    maxMsgRetryCount: Math.max(1, Math.floor(retry.maxMsgRetryCount ?? 3)),
    enableAutoSessionRecreation: retry.enableAutoSessionRecreation ?? false,
    enableRecentMessageCache: retry.enableRecentMessageCache ?? true,
  }
}

/**
 * Adaptador de transporte sobre Baileys. Toda la lógica de reconexión, cola y
 * salud vive en el cliente; aquí solo se traducen eventos y se llama al socket.
 */
export class BaileysAdapter implements SocketAdapter {
  readonly name = 'baileys'

  constructor(private readonly logger?: LoggerLike) {}

  async loadAuth(options: { sessionDir: string; logger?: LoggerLike }): Promise<AuthSession> {
    const mod = await loadBaileysModule(options.logger ?? this.logger)
    const { state, saveCreds } = await mod.useMultiFileAuthState(options.sessionDir)
    const creds = state.creds as { me?: unknown; registered?: boolean } | undefined
    return {
      isFresh: !creds?.me,
      save: saveCreds,
      snapshot: state,
    }
  }

  async connect(options: ConnectAdapterOptions): Promise<LiveSocket> {
    const mod = await loadBaileysModule(options.logger)
    const auth = options.auth.snapshot as Record<string, unknown> | undefined

    const retry = resolveBaileysRetryOptions(options.retry)
    const messageStore = options.messageStore
    const socket = mod.makeWASocket({
      auth,
      printQRInTerminal: false,
      browser: mod.Browsers.ubuntu(options.appName ?? 'Sora Baileys'),
      ...retry,
      msgRetryCounterCache: options.retryCache ?? createRetryCache(),
      // Baileys invoca este callback cuando el móvil pide reenviar un mensaje
      // que no pudo descifrar. Sin él aparece el placeholder en el chat.
      getMessage: async (key: Record<string, unknown>) => {
        const content = await messageStore?.get(key as MessageKey)
        return content ?? undefined
      },
      ...options.socketOptions,
    })

    const emit = options.onEvent

    socket.ev.on('connection.update', (payload: never) => {
      const update = payload as {
        connection?: string
        qr?: string
        lastDisconnect?: { error?: unknown }
      }
      if (update.qr) emit('qr', { raw: update.qr })

      if (update.connection === 'open') {
        emit('open', { at: Date.now() })
      } else if (update.connection === 'connect') {
        // Baileys pide recrear el socket tras escanear el QR en algunas versiones.
        emit('restartRequested', { at: Date.now() })
      } else if (update.connection === 'close') {
        const error = update.lastDisconnect?.error
        emit('close', { reason: classifyClose(mod, error), error, at: Date.now() })
      }
    })

    socket.ev.on('messages.upsert', (payload: never) => {
      const update = payload as { messages?: Record<string, unknown>[] }
      for (const message of update.messages ?? []) {
        if (message.key && (message.key as { fromMe?: boolean }).fromMe) continue
        emit('message', normalizeMessage(message))
      }
    })

    socket.ev.on('creds.update', () => {
      emit('credsUpdated', { at: Date.now() })
    })

    if (options.phoneNumber) {
      const registered = (socket.authState?.creds?.registered ??
        ((auth?.creds as { registered?: boolean } | undefined)?.registered)) === true
      if (!registered && socket.requestPairingCode) {
        void socket.requestPairingCode(options.phoneNumber)
          .then((code) => emit('pairingCode', { code }))
          .catch((error: unknown) => emit('error', { error, where: 'requestPairingCode' }))
      }
    }

    return new BaileysLiveSocket(
      socket,
      messageStore,
      options.sendTimeoutMs,
      mod as unknown as UpstreamHelpers,
      mod,
    )
  }
}

export function classifyClose(mod: BaileysModule, error: unknown): CloseReason {
  const status = extractStatus(error)
  const reasons = mod.DisconnectReason
  if (status === reasons.loggedOut || status === reasons.badSession) return 'loggedOut'
  if (status === reasons.forbidden) return 'banned'
  if (status === reasons.restartRequired) return 'restart'
  // 440: la sesión se abrió en otro dispositivo. Reconectar solo genera un bucle.
  if (status === reasons.connectionReplaced) return 'replaced'
  return 'network'
}

function extractStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const direct = (error as { statusCode?: unknown }).statusCode
  if (typeof direct === 'number') return direct
  const output = (error as { output?: { statusCode?: unknown } }).output
  if (output && typeof output.statusCode === 'number') return output.statusCode
  const boom = (error as { isBoom?: boolean; data?: unknown }).data
  if (boom && typeof boom === 'object' && 'statusCode' in boom) {
    const value = (boom as { statusCode?: unknown }).statusCode
    if (typeof value === 'number') return value
  }
  return undefined
}

export function normalizeMessage(message: Record<string, unknown>): NormalizedMessage {
  const key = (message.key ?? {}) as {
    id?: string
    remoteJid?: string
    participant?: string
    fromMe?: boolean
  }
  const content = (message.message ?? {}) as {
    conversation?: string
    extendedTextMessage?: { text?: string }
    buttonsResponseMessage?: { selectedButtonId?: string; selectedDisplayText?: string }
    templateButtonReplyMessage?: { selectedId?: string; selectedDisplayText?: string }
    interactiveResponseMessage?: {
      nativeFlowResponseMessage?: { name?: string; paramsJson?: string }
      body?: { text?: string }
    }
  }
  const buttonReply = (content.buttonsResponseMessage ?? content.templateButtonReplyMessage) as
    | { selectedButtonId?: string; selectedId?: string; selectedDisplayText?: string }
    | undefined
  const buttonId = buttonReply?.selectedButtonId ?? buttonReply?.selectedId
  const buttonText = buttonReply?.selectedDisplayText

  const nativeFlow = content.interactiveResponseMessage?.nativeFlowResponseMessage
  const nativeParams = parseJson<{
    id?: string
    button_id?: string
    selectedId?: string
    selected_id?: string
    display_text?: string
    text?: string
  }>(nativeFlow?.paramsJson)
  const interactiveId = nativeParams?.id
    ?? nativeParams?.button_id
    ?? nativeParams?.selectedId
    ?? nativeParams?.selected_id
    ?? getInteractiveReply(message)
    ?? undefined
  const interactiveText = nativeParams?.display_text ?? content.interactiveResponseMessage?.body?.text

  const rawStub = message.messageStubType
  const stubType = typeof rawStub === 'number'
    ? rawStub
    : rawStub === 'CIPHERTEXT' ? 2 : rawStub === 'FUTUREPROOF' ? 3 : 0
  const stubParams = (Array.isArray(message.messageStubParameters) ? message.messageStubParameters : [])
    .map((param) => String(param))
  const missingContent = stubParams.some((param) =>
    param === 'Message absent from node' || param === 'Key used already or never filled',
  )
  // 2 = CIPHERTEXT, 3 = FUTUREPROOF en el enum de WhatsApp.
  const unavailable = stubType === 2 || stubType === 3 || missingContent
  const unavailableReason = missingContent
    ? stubParams.find((param) => param === 'Message absent from node' || param === 'Key used already or never filled')
    : stubType === 2 ? 'CIPHERTEXT' : stubType === 3 ? 'FUTUREPROOF' : undefined

  const remoteJid = key.remoteJid ?? ''
  const timestamp = toMillis(message.messageTimestamp)
  const media = unavailable
    ? { type: 'unknown' as MessageType }
    : detectMediaType(content as Record<string, unknown>, Boolean(buttonId ?? interactiveId))

  const normalizedKey: MessageKey | undefined = key.id !== undefined || key.remoteJid !== undefined
    ? {
        ...(key.id !== undefined ? { id: key.id } : {}),
        ...(key.remoteJid !== undefined ? { remoteJid: key.remoteJid } : {}),
        ...(key.participant !== undefined ? { participant: key.participant } : {}),
        ...(key.fromMe !== undefined ? { fromMe: key.fromMe } : {}),
      }
    : undefined

  const text = content.conversation ?? content.extendedTextMessage?.text ?? buttonText ?? interactiveText ?? media.caption ?? ''
  const links = unavailable ? [] : extractLinks(text)
  const groupInviteLinks = unavailable ? [] : extractGroupInviteLinks(text)

  return {
    id: key.id ?? `unknown-${Date.now()}`,
    from: remoteJid,
    text,
    timestamp,
    groupId: remoteJid.endsWith('@g.us') ? remoteJid : undefined,
    buttonId: unavailable ? undefined : buttonId ?? interactiveId,
    buttonText: unavailable ? undefined : buttonText ?? interactiveText,
    unavailable: unavailable || undefined,
    unavailableReason,
    type: media.type,
    caption: media.caption,
    mimetype: media.mimetype,
    fileName: media.fileName,
    fileSize: media.fileSize,
    duration: media.duration,
    voiceNote: media.voiceNote,
    latitude: media.latitude,
    longitude: media.longitude,
    key: normalizedKey,
    links: links.length > 0 ? links : undefined,
    groupInviteLinks: groupInviteLinks.length > 0 ? groupInviteLinks : undefined,
    raw: message,
  }
}

function toNativeFlowButtons(buttons: ButtonInput[]): Array<{ name: string; buttonParamsJson: string }> {
  return normalizeButtons(buttons)
}

function parseJson<T>(raw: string | undefined): T | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

const MEDIA_UPLOAD_KEYS = ['image', 'video', 'audio', 'document', 'sticker'] as const

function isRemoteUrl(value: string): boolean {
  return /^(https?|data):/i.test(value)
}

/**
 * Baileys acepta `Buffer`, streams y `{ url }`. Las rutas de archivo que
 * llegan como string se leen a Buffer aquí; las URLs se envuelven en `{ url }`.
 */
function resolveMediaUploads(content: Record<string, unknown>): Record<string, unknown> {
  let changed = false
  const resolved: Record<string, unknown> = { ...content }
  for (const key of MEDIA_UPLOAD_KEYS) {
    const value = resolved[key]
    if (typeof value !== 'string') continue
    changed = true
    resolved[key] = isRemoteUrl(value) ? { url: value } : readFileSync(value)
  }
  return changed ? resolved : content
}

/** Convierte números, strings numéricos y `Long` de protobuf a number. */
function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  if (value !== null && typeof value === 'object' && 'low' in value) {
    const { low, high } = value as { low?: unknown; high?: unknown }
    if (typeof low === 'number') {
      const highValue = typeof high === 'number' ? high : 0
      return highValue * 4_294_967_296 + (low >>> 0)
    }
  }
  return undefined
}

interface MediaFields {
  type: MessageType
  caption?: string
  mimetype?: string
  fileName?: string
  fileSize?: number
  duration?: number
  voiceNote?: boolean
  latitude?: number
  longitude?: number
}

/** Detecta el tipo de contenido de un mensaje entrante y sus metadatos de medio. */
function detectMediaType(content: Record<string, unknown>, hasButtonReply: boolean): MediaFields {
  const image = content.imageMessage as Record<string, unknown> | undefined
  if (image) {
    return {
      type: 'image',
      caption: typeof image.caption === 'string' ? image.caption : undefined,
      mimetype: typeof image.mimetype === 'string' ? image.mimetype : undefined,
      fileSize: toNumber(image.fileLength),
    }
  }
  const video = content.videoMessage as Record<string, unknown> | undefined
  if (video) {
    return {
      type: 'video',
      caption: typeof video.caption === 'string' ? video.caption : undefined,
      mimetype: typeof video.mimetype === 'string' ? video.mimetype : undefined,
      fileSize: toNumber(video.fileLength),
      duration: toNumber(video.seconds),
    }
  }
  const audio = content.audioMessage as Record<string, unknown> | undefined
  if (audio) {
    return {
      type: 'audio',
      mimetype: typeof audio.mimetype === 'string' ? audio.mimetype : undefined,
      duration: toNumber(audio.seconds),
      voiceNote: audio.ptt === true || undefined,
    }
  }
  const document = content.documentMessage as Record<string, unknown> | undefined
  if (document) {
    return {
      type: 'document',
      caption: typeof document.caption === 'string' ? document.caption : undefined,
      mimetype: typeof document.mimetype === 'string' ? document.mimetype : undefined,
      fileName: typeof document.fileName === 'string' ? document.fileName : undefined,
      fileSize: toNumber(document.fileLength),
    }
  }
  const sticker = content.stickerMessage as Record<string, unknown> | undefined
  if (sticker) {
    return { type: 'sticker', mimetype: typeof sticker.mimetype === 'string' ? sticker.mimetype : undefined }
  }
  const location = content.locationMessage as Record<string, unknown> | undefined
  if (location) {
    return {
      type: 'location',
      latitude: toNumber(location.degreesLatitude),
      longitude: toNumber(location.degreesLongitude),
    }
  }
  const liveLocation = content.liveLocationMessage as Record<string, unknown> | undefined
  if (liveLocation) {
    return {
      type: 'live-location',
      latitude: toNumber(liveLocation.degreesLatitude),
      longitude: toNumber(liveLocation.degreesLongitude),
    }
  }
  if (content.contactMessage !== undefined) return { type: 'contact' }
  if (content.pollCreationMessage !== undefined) return { type: 'poll' }
  if (content.reactionMessage !== undefined) return { type: 'reaction' }
  if (hasButtonReply) return { type: 'button' }
  if (content.conversation !== undefined || content.extendedTextMessage !== undefined) {
    return { type: 'text' }
  }
  return { type: 'unknown' }
}

class BaileysLiveSocket implements LiveSocket {
  constructor(
    private readonly socket: BaileysSocket,
    private readonly store?: MessageStore,
    private readonly sendTimeoutMs = 0,
    private readonly upstream?: UpstreamHelpers,
    private readonly module?: BaileysModule,
  ) {}

  /** Timeout compartido por `sendMessage` y `relayMessage`. */
  private withTimeout<T>(work: Promise<T>, label: string): Promise<T> {
    if (this.sendTimeoutMs <= 0) return work
    let timer: NodeJS.Timeout | undefined
    return Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timeout after ${this.sendTimeoutMs}ms`)),
          this.sendTimeoutMs,
        )
        timer.unref?.()
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  /**
   * Envía con id estable y timeout. El id evita duplicados si un envío lento se
   * reintenta; el timeout evita promesas colgadas con el upstream.
   */
  private async send(
    to: string,
    content: Record<string, unknown>,
    metadata?: Record<string, unknown>,
  ): Promise<{ key?: { id?: string } } | undefined> {
    const options: Record<string, unknown> = { ...metadata }
    const id = typeof options.id === 'string' && options.id.length > 0 ? options.id : undefined
    if (id) options.messageId = id
    return this.withTimeout(this.socket.sendMessage(to, content, options), 'sendMessage')
  }

  private interactiveDeps(): InteractiveDeps {
    return { upstream: this.upstream }
  }

  private interactiveSocket(): InteractiveSocket {
    const relayMessage = this.socket.relayMessage
    if (!relayMessage) throw new Error('El socket no puede enviar mensajes interactivos')
    return {
      relayMessage: relayMessage.bind(this.socket),
      ...(this.socket.sendMessage ? { sendMessage: this.socket.sendMessage.bind(this.socket) } : {}),
      ...(this.socket.waUploadToServer
        ? { waUploadToServer: this.socket.waUploadToServer.bind(this.socket) }
        : {}),
      ...(this.socket.authState ? { authState: this.socket.authState } : {}),
      ...(this.socket.user ? { user: this.socket.user } : {}),
    }
  }

  private messageId(metadata?: Record<string, unknown>): string | undefined {
    const id = metadata?.id
    return typeof id === 'string' && id.length > 0 ? id : undefined
  }

  private rememberInteractive(
    result: { key?: { id?: string }; message?: Record<string, unknown> } | null | undefined,
    to: string,
    metadata?: Record<string, unknown>,
  ): void {
    if (!result?.message) return
    this.remember(result.message, to, result.key?.id, this.messageId(metadata))
  }

  private resultId(
    result: { key?: { id?: string } } | null | undefined,
    metadata?: Record<string, unknown>,
  ): string {
    return result?.key?.id ?? this.messageId(metadata) ?? `unknown-${Date.now()}`
  }

  async sendPresenceUpdate(presence: 'composing' | 'paused', jid: string): Promise<void> {
    if (!this.socket.sendPresenceUpdate) return
    await this.socket.sendPresenceUpdate(presence, jid)
  }

  async followNewsletter(jid: string): Promise<unknown> {
    if (!this.socket.newsletterFollow) return undefined
    return await this.socket.newsletterFollow(jid)
  }

  async muteNewsletter(jid: string): Promise<unknown> {
    if (!this.socket.newsletterMute) return undefined
    return await this.socket.newsletterMute(jid)
  }

  /** Guarda el contenido exacto que Baileys cifró para poder reenviarlo tras un retry. */
  private remember(
    content: Record<string, unknown>,
    remoteJid: string,
    resultId?: string,
    localId?: string,
  ): void {
    if (!this.store) return
    const ids = new Set<string>()
    if (resultId) ids.add(resultId)
    if (localId) ids.add(localId)
    for (const id of ids) {
      this.store.remember({ id, remoteJid, fromMe: true }, content)
    }
  }

  async requestMessageResend(key: MessageKey, raw?: unknown): Promise<void> {
    const request = this.socket.requestPlaceholderResend
    if (!request) return
    const message = (raw ?? {}) as {
      key?: Record<string, unknown>
      messageTimestamp?: unknown
      pushName?: string
    }
    const fullKey = {
      remoteJid: key.remoteJid,
      id: key.id,
      fromMe: key.fromMe,
      participant: key.participant,
    }
    await request(fullKey, {
      key: message.key ?? fullKey,
      ...(message.messageTimestamp !== undefined ? { messageTimestamp: message.messageTimestamp } : {}),
      ...(message.pushName ? { pushName: message.pushName } : {}),
    })
  }

  async sendText(to: string, text: string, metadata?: Record<string, unknown>): Promise<{ id: string }> {
    const content: Record<string, unknown> = { text }
    const result = await this.send(to, content, metadata)
    this.remember(content, to, result?.key?.id, this.messageId(metadata))
    return { id: result?.key?.id ?? this.messageId(metadata) ?? `unknown-${Date.now()}` }
  }

  async sendButtons(
    to: string,
    text: string,
    buttons: ButtonInput[],
    options: ButtonMessageOptions = {},
  ): Promise<{ id: string }> {
    if (this.socket.relayMessage) {
      const result = await this.withTimeout(sendInteractiveButtons(this.interactiveSocket(), to, {
        title: options.title ?? options.header,
        text,
        footer: options.footer,
        buttons,
        image: options.image,
        video: options.video,
        quoted: options.quoted,
        fallbackText: options.fallbackText,
        contextInfo: options.contextInfo,
        multiple: options.multiple,
        maxButtons: options.maxButtons,
        messageParams: options.messageParams,
        bottomSheet: options.bottomSheet,
        tapTarget: options.tapTarget,
        limitedTimeOffer: options.limitedTimeOffer,
        rawParams: options.rawParams,
        mdPatch: options.mdPatch,
        additionalNodes: options.additionalNodes,
      }, {
        quoted: options.quoted,
        mdPatch: options.mdPatch,
        fallbackText: options.fallbackText,
        messageId: this.messageId(options.metadata),
      }, this.interactiveDeps()), 'relayMessage')
      this.rememberInteractive(result, to, options.metadata)
      return { id: this.resultId(result, options.metadata) }
    }

    const content: Record<string, unknown> = {
      buttonsMessage: {
        contentText: text,
        ...(options.header ? { text: options.header, headerType: 2 } : { headerType: 1 }),
        ...(options.footer ? { footerText: options.footer } : {}),
        buttons: normalizeButtons(buttons).map((button, index) => {
          const params = parseJson<{ id?: string; display_text?: string; title?: string }>(button.buttonParamsJson)
          return {
            buttonId: params?.id ?? `button_${index + 1}`,
            buttonText: { displayText: params?.display_text ?? params?.title ?? `Botón ${index + 1}` },
            type: 1,
          }
        }),
      },
    }
    const result = await this.send(to, content, options.metadata)
    this.remember(content, to, result?.key?.id, this.messageId(options.metadata))
    return { id: this.resultId(result, options.metadata) }
  }

  async sendInteractive(
    to: string,
    text: string,
    buttons: ButtonInput[],
    options: ButtonMessageOptions = {},
  ): Promise<{ id: string }> {
    if (this.socket.relayMessage) {
      const result = await this.withTimeout(sendInteractiveButtons(this.interactiveSocket(), to, {
        title: options.title ?? options.header,
        text,
        footer: options.footer,
        buttons,
        image: options.image,
        video: options.video,
        quoted: options.quoted,
        fallbackText: options.fallbackText,
        contextInfo: options.contextInfo,
        multiple: options.multiple,
        maxButtons: options.maxButtons,
        messageParams: options.messageParams,
        bottomSheet: options.bottomSheet,
        tapTarget: options.tapTarget,
        limitedTimeOffer: options.limitedTimeOffer,
        rawParams: options.rawParams,
        mdPatch: options.mdPatch,
        additionalNodes: options.additionalNodes,
      }, {
        quoted: options.quoted,
        mdPatch: options.mdPatch,
        fallbackText: options.fallbackText,
        messageId: this.messageId(options.metadata),
      }, this.interactiveDeps()), 'relayMessage')
      this.rememberInteractive(result, to, options.metadata)
      return { id: this.resultId(result, options.metadata) }
    }

    const content: Record<string, unknown> = {
      interactiveMessage: {
        body: { text },
        ...(options.header ? { header: { title: options.header } } : {}),
        ...(options.footer ? { footer: { text: options.footer } } : {}),
        nativeFlowMessage: {
          buttons: toNativeFlowButtons(buttons),
          messageVersion: 3,
        },
      },
    }
    const result = await this.send(to, content, options.metadata)
    this.remember(content, to, result?.key?.id, this.messageId(options.metadata))
    return { id: this.resultId(result, options.metadata) }
  }

  async sendCarousel(
    to: string,
    cards: Array<CarouselCard | CarouselCardInput>,
    options: CarouselOptions = {},
  ): Promise<{ id: string }> {
    if (this.socket.relayMessage) {
      const contentText = options.header ?? (options as CarouselOptions & { text?: string }).text
      const result = await this.withTimeout(sendInteractiveCarousel(this.interactiveSocket(), to, {
        text: contentText ?? cards[0]?.text ?? '',
        footer: options.footer,
        cards: cards as CarouselCardInput[],
        quoted: options.quoted,
        fallbackText: options.fallbackText,
        mdPatch: options.mdPatch,
        additionalNodes: options.additionalNodes,
      }, {
        quoted: options.quoted,
        mdPatch: options.mdPatch,
        fallbackText: options.fallbackText,
        messageId: this.messageId(options.metadata),
      }, this.interactiveDeps()), 'relayMessage')
      this.rememberInteractive(result, to, options.metadata)
      return { id: this.resultId(result, options.metadata) }
    }

    const content: Record<string, unknown> = {
      interactiveMessage: {
        body: { text: options.header ?? cards[0]?.text ?? '' },
        ...(options.footer ? { footer: { text: options.footer } } : {}),
        carouselMessage: {
          cards: cards.map((card) => ({
            ...(card.title || card.subtitle
              ? { header: { title: card.title ?? '', subtitle: card.subtitle ?? '', hasMediaAttachment: false } }
              : {}),
            body: { text: card.body ?? card.text ?? '' },
            ...(card.footer ? { footer: { text: card.footer } } : {}),
            ...(card.buttons && card.buttons.length > 0
              ? { nativeFlowMessage: { buttons: toNativeFlowButtons(card.buttons), messageVersion: 3 } }
              : {}),
          })),
          messageVersion: 1,
          carouselCardType: 1,
        },
      },
    }
    const result = await this.send(to, content, options.metadata)
    this.remember(content, to, result?.key?.id, this.messageId(options.metadata))
    return { id: this.resultId(result, options.metadata) }
  }

  async sendListMessage(
    to: string,
    content: ListMessageContent,
    options: AdvancedInteractiveOptions = {},
  ): Promise<{ id: string }> {
    const messageId = this.messageId(options.metadata)
    const result = await this.withTimeout(sendClassicList(this.interactiveSocket(), to, {
      title: content.title,
      text: content.text,
      footer: content.footer,
      buttonText: content.buttonText,
      sections: content.sections ?? [],
      listType: content.listType,
      quoted: content.quoted ?? options.quoted,
      fallbackText: content.fallbackText ?? options.fallbackText,
      contextInfo: content.contextInfo ?? options.contextInfo,
    }, { quoted: content.quoted ?? options.quoted, mdPatch: options.mdPatch, messageId }, this.interactiveDeps()), 'relayMessage')
    this.rememberInteractive(result, to, options.metadata)
    return { id: this.resultId(result, options.metadata) }
  }

  async sendTemplateButtons(
    to: string,
    content: TemplateButtonsContent,
    options: AdvancedInteractiveOptions = {},
  ): Promise<{ id: string }> {
    const messageId = this.messageId(options.metadata)
    const result = await this.withTimeout(sendInteractiveTemplateButtons(this.interactiveSocket(), to, {
      text: content.text,
      footer: content.footer,
      buttons: content.buttons ?? [],
      quoted: content.quoted ?? options.quoted,
      fallbackText: content.fallbackText ?? options.fallbackText,
      contextInfo: content.contextInfo ?? options.contextInfo,
    }, { quoted: content.quoted ?? options.quoted, mdPatch: options.mdPatch, messageId }, this.interactiveDeps()), 'relayMessage')
    this.rememberInteractive(result, to, options.metadata)
    return { id: this.resultId(result, options.metadata) }
  }

  async sendInteractiveMessage(
    to: string,
    content: Record<string, unknown>,
    options: RawInteractiveOptions = {},
  ): Promise<{ id: string }> {
    const messageId = this.messageId(options.metadata)
    const result = await this.withTimeout(relayRawInteractive(this.interactiveSocket(), to, content, {
      quoted: options.quoted,
      mdPatch: options.mdPatch,
      additionalNodes: options.additionalNodes,
      messageId,
    }, this.interactiveDeps()), 'relayMessage')
    this.rememberInteractive(result, to, options.metadata)
    return { id: this.resultId(result, options.metadata) }
  }

  async sendMedia(
    to: string,
    content: Record<string, unknown>,
    metadata?: Record<string, unknown>,
  ): Promise<{ id: string }> {
    const resolved = resolveMediaUploads(content)
    const result = await this.send(to, resolved, metadata)
    this.remember(resolved, to, result?.key?.id, this.messageId(metadata))
    return { id: this.resultId(result, metadata) }
  }

  async sendReaction(to: string, key: MessageKey, reaction: string): Promise<{ id: string }> {
    const fullKey: Record<string, unknown> = {
      remoteJid: key.remoteJid ?? to,
      id: key.id,
      fromMe: key.fromMe ?? false,
      ...(key.participant ? { participant: key.participant } : {}),
    }
    const result = await this.send(to, { react: { text: reaction, key: fullKey } })
    return { id: this.resultId(result) }
  }

  async sendReadReceipt(to: string, keys: MessageKey[], type: 'read' = 'read'): Promise<void> {
    const socket = this.socket
    const rawKeys = keys as Array<Record<string, unknown>>
    if (socket.readMessages) {
      await socket.readMessages(rawKeys)
      return
    }
    if (socket.sendReceipts) {
      await socket.sendReceipts(rawKeys, type)
      return
    }
    if (socket.sendReceipt) {
      const ids = keys
        .map((key) => key.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      await socket.sendReceipt(to, undefined, ids, type)
      return
    }
    throw new Error('el socket no soporta acuses de lectura')
  }

  async downloadMedia(message: NormalizedMessage): Promise<Buffer> {
    const download = this.module?.downloadMediaMessage
    if (!download) {
      throw new Error('la versión de Baileys instalada no exporta downloadMediaMessage')
    }
    const raw = message.raw as Record<string, unknown> | undefined
    if (!raw) {
      throw new Error('downloadMedia requiere el mensaje crudo (message.raw)')
    }
    return await download(raw, 'buffer', {})
  }

  isHealthy(): boolean {
    if (!this.socket.ws) return true
    return this.socket.ws.readyState === 1
  }

  async disconnect(): Promise<void> {
    this.socket.end?.(new Error('sora/baileys: client stopped'))
  }
}
