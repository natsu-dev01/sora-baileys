import type { LoggerLike } from '../types.js'

/**
 * Capa de anti-baneo. No reimplementa el protocolo: añade reglas de ritmo y
 * topes por grupo, chat y link que la aplicación activa según su riesgo.
 *
 * Diseñada para inyectar un `now()` y ser probada de forma pura: `inspect()`
 * calcula esperas y violaciones sin efectos secundarios; `admit()` las aplica.
 */

/** Clasificación de una URL a efectos de riesgo. */
export type LinkClass = 'group-invite' | 'shortener' | 'url'

/** Códigos de bloqueo duro (lanzan `AntiBanError`). */
export type AntiBanBlockCode =
  | 'SHORTENER_BLOCKED'
  | 'GROUP_LIMIT'
  | 'CHAT_HOUR_LIMIT'
  | 'CHAT_DAY_LIMIT'
  | 'LINK_LIMIT'
  | 'INVITE_LIMIT'

export interface AntiBanOptions {
  /** Máximo de grupos *distintos* a los que se puede escribir en una hora. */
  maxGroupsPerHour?: number
  /** Espera mínima entre mensajes al mismo grupo (ms). Se suma al cooldown del limiter. */
  groupCooldownMs?: number
  /** Máximo de mensajes por hora a un mismo chat (grupo o privado). */
  maxPerChatPerHour?: number
  /** Máximo de mensajes por día a un mismo chat. */
  maxPerChatPerDay?: number
  /** Máximo de envíos que contienen cualquier link por hora. */
  maxLinkSendsPerHour?: number
  /** Máximo de veces por hora que se comparte un link de invitación a grupo. */
  maxInviteSharesPerHour?: number
  /** Espera mínima entre compartidos de links de invitación (ms). */
  inviteCooldownMs?: number
  /** Lanza error al enviar acortadores (bit.ly, tinyurl…) en vez de solo limitarlos. */
  blockShorteners?: boolean
  /** Calentamiento progresivo de número nuevo (usa contador persistido). */
  warmup?: WarmupOptions
  /** Periodo de menor actividad: añade una espera extra a cada envío. */
  quietHours?: QuietHoursOptions
}

export interface WarmupOptions {
  /** Activar el calentamiento. Por defecto false. */
  enabled?: boolean
  /** Envíos acumulados hasta alcanzar el ritmo completo. Por defecto 50. */
  messages?: number
  /** Espera extra máxima (ms) al empezar el calentamiento. Por defecto 2000. */
  maxDelayMs?: number
}

export interface QuietHoursOptions {
  /** Hora de inicio del periodo tranquilo (0-23, hora local del proceso). */
  start: number
  /** Hora de fin (0-23). Si `end < start` cruza medianoche. */
  end: number
  /** Espera extra (ms) añadida a cada envío durante el periodo. Por defecto 5000. */
  delayMs?: number
}

/** Contexto de un envío que consulta la política. */
export interface AdmitContext {
  /** JID destino. */
  to: string
  /** true si el destino es un grupo (`@g.us`). */
  isGroup: boolean
  /** Texto que se va a enviar (para detectar links). */
  text: string
}

/** Resultado puro de evaluar la política (sin esperas ni contadores). */
export interface AntiBanVerdict {
  /** Espera total recomendada antes de enviar (ms). */
  waitMs: number
  /** Bloqueo duro, si lo hay. */
  block?: { code: AntiBanBlockCode; message: string }
  /** Motivos de espera, para logs/debug. */
  reasons: string[]
}

export class AntiBanError extends Error {
  readonly code: AntiBanBlockCode
  constructor(code: AntiBanBlockCode, message: string) {
    super(message)
    this.name = 'AntiBanError'
    this.code = code
  }
}

/** `true` si el error fue un bloqueo duro de la política anti-ban. */
export function isAntiBanError(error: unknown): error is AntiBanError {
  return error instanceof AntiBanError
}

const URL_REGEX = /https?:\/\/[^\s<>'")]+/gi

const SHORTENER_DOMAINS = new Set([
  'bit.ly', 'bitly.com', 'is.gd', 'buff.ly', 'ow.ly', 'tinyurl.com', 't.co',
  'goo.gl', 'rebrand.ly', 'cutt.ly', 'shorturl.at', 'rb.gy', 'tiny.cc',
  'lnkd.in', 'dlvr.it', 'flip.it', 'soo.gd', 'cli.gs', 'ping.fm', 'tr.im',
])

/** Extrae y deduplica las URLshttp(s) de un texto, limpiando puntuación final. */
export function extractLinks(text: string | undefined | null): string[] {
  if (!text) return []
  const matches = String(text).match(URL_REGEX)
  if (!matches) return []
  const cleaned = matches.map((url) => url.replace(/[.,;:!?'"）（)+\]]+$/u, ''))
  return Array.from(new Set(cleaned))
}

function parseUrl(url: string): URL | undefined {
  try {
    return new URL(url)
  } catch {
    return undefined
  }
}

/** Clasifica una URL: invitación a grupo, acortador o URL normal. */
export function classifyLink(url: string): LinkClass | undefined {
  const parsed = parseUrl(url)
  if (!parsed) return undefined
  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname.toLowerCase()
  if (host === 'chat.whatsapp.com') return 'group-invite'
  if (host === 'wa.me' && path.startsWith('/joinchat')) return 'group-invite'
  if (SHORTENER_DOMAINS.has(host)) return 'shortener'
  return 'url'
}

/** true si la URL es un link de invitación a grupo de WhatsApp. */
export function isGroupInviteLink(url: string): boolean {
  return classifyLink(url) === 'group-invite'
}

/** Extrae los links de invitación a grupo presentes en un texto. */
export function extractGroupInviteLinks(text: string | undefined | null): string[] {
  return extractLinks(text).filter((url) => isGroupInviteLink(url))
}

/** Resume los links de un texto para inspección o logging. */
export function inspectLinks(text: string | undefined | null): {
  links: string[]
  invites: string[]
  shorteners: string[]
  classes: Array<{ url: string; class: LinkClass }>
} {
  const links = extractLinks(text)
  const classes = links
    .map((url) => ({ url, class: classifyLink(url) }))
    .filter((entry): entry is { url: string; class: LinkClass } => entry.class !== undefined)
  return {
    links,
    invites: classes.filter((entry) => entry.class === 'group-invite').map((entry) => entry.url),
    shorteners: classes.filter((entry) => entry.class === 'shortener').map((entry) => entry.url),
    classes,
  }
}

/** Ventana deslizante de conteo por clave. */
class SlidingWindow {
  private readonly events: number[] = []
  constructor(private readonly windowMs: number) {}

  count(now: number): number {
    this.prune(now)
    return this.events.length
  }

  /** Registra un evento. Devuelve el conteo tras el registro. */
  record(now: number): number {
    this.prune(now)
    this.events.push(now)
    return this.events.length
  }

  /** true si registrar un evento más superaría el máximo. */
  wouldExceed(max: number, now: number): boolean {
    this.prune(now)
    return this.events.length >= max
  }

  private prune(now: number): void {
    const threshold = now - this.windowMs
    while (this.events.length > 0 && (this.events[0] as number) <= threshold) {
      this.events.shift()
    }
  }
}

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

interface AntiBanDeps {
  now?: () => number
  logger?: LoggerLike
  /** Se llama tras admitir un envío (para persistir el contador de calentamiento). */
  onAdmit?: () => void
  /** Envíos acumulados del número (para el calentamiento). */
  lifetimeSends?: () => number
}

/**
 * Política de anti-baneo. Todos los topes son opcionales: si no se configuran,
 * no se aplican (comportamiento permissivo por defecto).
 */
export class AntiBanPolicy {
  private readonly opts: Required<Pick<AntiBanOptions,
    | 'maxGroupsPerHour' | 'groupCooldownMs' | 'maxPerChatPerHour' | 'maxPerChatPerDay'
    | 'maxLinkSendsPerHour' | 'maxInviteSharesPerHour' | 'inviteCooldownMs' | 'blockShorteners'
  >> & { warmup: WarmupOptions; quietHours?: QuietHoursOptions }
  private readonly now: () => number
  private readonly logger?: LoggerLike
  private readonly deps: AntiBanDeps

  private readonly chatHourly = new Map<string, SlidingWindow>()
  private readonly chatDaily = new Map<string, SlidingWindow>()
  private readonly groupSends = new Map<string, number[]>()
  private readonly linkHourly = new SlidingWindow(HOUR_MS)
  private readonly inviteHourly = new SlidingWindow(HOUR_MS)
  private lastInviteAt = 0

  constructor(options: AntiBanOptions = {}, deps: AntiBanDeps = {}) {
    this.opts = {
      maxGroupsPerHour: options.maxGroupsPerHour ?? 0,
      groupCooldownMs: Math.max(0, options.groupCooldownMs ?? 0),
      maxPerChatPerHour: Math.max(0, options.maxPerChatPerHour ?? 0),
      maxPerChatPerDay: Math.max(0, options.maxPerChatPerDay ?? 0),
      maxLinkSendsPerHour: Math.max(0, options.maxLinkSendsPerHour ?? 0),
      maxInviteSharesPerHour: Math.max(0, options.maxInviteSharesPerHour ?? 0),
      inviteCooldownMs: Math.max(0, options.inviteCooldownMs ?? 0),
      blockShorteners: options.blockShorteners ?? false,
      warmup: options.warmup ?? {},
      quietHours: options.quietHours,
    }
    this.now = deps.now ?? (() => Date.now())
    this.logger = deps.logger
    this.deps = deps
  }

  /** Evalúa la política sin aplicarla. Puro (salvo leer el reloj). */
  inspect(ctx: AdmitContext): AntiBanVerdict {
    const now = this.now()
    const reasons: string[] = []
    let waitMs = 0
    const info = inspectLinks(ctx.text)
    const hasLink = info.links.length > 0
    const hasInvite = info.invites.length > 0
    const hasShortener = info.shorteners.length > 0

    // 1. Bloqueo duro de acortadores.
    if (hasShortener && this.opts.blockShorteners) {
      return {
        waitMs: 0,
        block: { code: 'SHORTENER_BLOCKED', message: `antiban: acortador de links bloqueado (${info.shorteners[0]})` },
        reasons: ['shortener'],
      }
    }

    // 2. Topes por chat (hora y día).
    if (this.opts.maxPerChatPerHour > 0) {
      const window = this.window(this.chatHourly, ctx.to, HOUR_MS)
      if (window.wouldExceed(this.opts.maxPerChatPerHour, now)) {
        return { waitMs: 0, block: { code: 'CHAT_HOUR_LIMIT', message: `antiban: límite horario de chat (${ctx.to})` }, reasons: ['chat-hour'] }
      }
    }
    if (this.opts.maxPerChatPerDay > 0) {
      const window = this.window(this.chatDaily, ctx.to, DAY_MS)
      if (window.wouldExceed(this.opts.maxPerChatPerDay, now)) {
        return { waitMs: 0, block: { code: 'CHAT_DAY_LIMIT', message: `antiban: límite diario de chat (${ctx.to})` }, reasons: ['chat-day'] }
      }
    }

    // 3. Grupos: cooldown por grupo y diversidad horaria.
    if (ctx.isGroup) {
      if (this.opts.groupCooldownMs > 0) {
        const last = this.groupSends.get(ctx.to)?.slice(-1)[0]
        if (last !== undefined) {
          const elapsed = now - last
          if (elapsed < this.opts.groupCooldownMs) {
            waitMs = Math.max(waitMs, this.opts.groupCooldownMs - elapsed)
            reasons.push('group-cooldown')
          }
        }
      }
      if (this.opts.maxGroupsPerHour > 0) {
        this.pruneGroups(now)
        const isNewGroup = !this.groupSends.has(ctx.to)
        if (isNewGroup && this.groupSends.size >= this.opts.maxGroupsPerHour) {
          return { waitMs: 0, block: { code: 'GROUP_LIMIT', message: `antiban: máximo de grupos por hora (${this.opts.maxGroupsPerHour})` }, reasons: ['group-limit'] }
        }
      }
    }

    // 4. Links: tope horario global.
    if (hasLink && this.opts.maxLinkSendsPerHour > 0) {
      if (this.linkHourly.wouldExceed(this.opts.maxLinkSendsPerHour, now)) {
        return { waitMs: 0, block: { code: 'LINK_LIMIT', message: `antiban: máximo de envíos con link por hora (${this.opts.maxLinkSendsPerHour})` }, reasons: ['link-limit'] }
      }
    }

    // 5. Invitaciones a grupo: cooldown + tope horario (el vector de baneo típico).
    if (hasInvite && (this.opts.maxInviteSharesPerHour > 0 || this.opts.inviteCooldownMs > 0)) {
      if (this.opts.inviteCooldownMs > 0 && this.lastInviteAt > 0) {
        const elapsed = now - this.lastInviteAt
        if (elapsed < this.opts.inviteCooldownMs) {
          waitMs = Math.max(waitMs, this.opts.inviteCooldownMs - elapsed)
          reasons.push('invite-cooldown')
        }
      }
      if (this.opts.maxInviteSharesPerHour > 0 && this.inviteHourly.wouldExceed(this.opts.maxInviteSharesPerHour, now)) {
        return { waitMs: 0, block: { code: 'INVITE_LIMIT', message: `antiban: máximo de invites por hora (${this.opts.maxInviteSharesPerHour})` }, reasons: ['invite-limit'] }
      }
    }

    // 6. Calentamiento de número nuevo.
    if (this.opts.warmup.enabled) {
      const warmDelay = this.warmupDelay()
      if (warmDelay > 0) {
        waitMs = Math.max(waitMs, warmDelay)
        reasons.push('warmup')
      }
    }

    // 7. Horas tranquilas.
    if (this.opts.quietHours && this.isQuiet(now)) {
      waitMs = Math.max(waitMs, this.opts.quietHours.delayMs ?? 5000)
      reasons.push('quiet-hours')
    }

    return { waitMs, block: undefined, reasons }
  }

  /**
   * Aplica la política: espera lo necesario y lanza `AntiBanError` si hay tope.
   * Registra los contadores tras pasar (llama a `onAdmit` para persistir).
   */
  async admit(ctx: AdmitContext): Promise<void> {
    const verdict = this.inspect(ctx)
    if (verdict.block) {
      this.logger?.warn('antiban block', { code: verdict.block.code, to: ctx.to })
      throw new AntiBanError(verdict.block.code, verdict.block.message)
    }
    if (verdict.waitMs > 0) {
      this.logger?.debug?.('antiban waiting', { to: ctx.to, waitMs: verdict.waitMs, reasons: verdict.reasons })
      await sleep(verdict.waitMs)
    }
    this.record(ctx)
  }

  /** Registra el envío en los contadores (tras pasar la política). */
  private record(ctx: AdmitContext): void {
    const now = this.now()
    const info = inspectLinks(ctx.text)

    this.window(this.chatHourly, ctx.to, HOUR_MS).record(now)
    this.window(this.chatDaily, ctx.to, DAY_MS).record(now)

    if (ctx.isGroup) {
      const list = this.groupSends.get(ctx.to) ?? []
      list.push(now)
      this.groupSends.set(ctx.to, list)
      this.pruneGroups(now)
    }
    if (info.links.length > 0) this.linkHourly.record(now)
    if (info.invites.length > 0) {
      this.inviteHourly.record(now)
      this.lastInviteAt = now
    }
    this.deps.onAdmit?.()
  }

  private window(map: Map<string, SlidingWindow>, key: string, windowMs: number): SlidingWindow {
    let window = map.get(key)
    if (!window) {
      window = new SlidingWindow(windowMs)
      map.set(key, window)
    }
    return window
  }

  private pruneGroups(now: number): void {
    const threshold = now - HOUR_MS
    for (const [jid, list] of this.groupSends) {
      const fresh = list.filter((ts) => ts > threshold)
      if (fresh.length === 0) this.groupSends.delete(jid)
      else this.groupSends.set(jid, fresh)
    }
  }

  private warmupDelay(): number {
    const warmup = this.opts.warmup
    const target = Math.max(1, warmup.messages ?? 50)
    const maxDelay = Math.max(0, warmup.maxDelayMs ?? 2000)
    const sent = this.deps.lifetimeSends?.() ?? 0
    if (sent >= target) return 0
    const scale = Math.min(1, sent / target)
    return Math.round((1 - scale) * maxDelay)
  }

  private isQuiet(now: number): boolean {
    const quiet = this.opts.quietHours
    if (!quiet) return false
    const hour = new Date(now).getHours()
    const start = ((quiet.start % 24) + 24) % 24
    const end = ((quiet.end % 24) + 24) % 24
    if (start === end) return false
    return start < end ? hour >= start && hour < end : hour >= start || hour < end
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    // Timer referenciado a propósito: durante un cooldown hay un envío en
    // curso y el proceso debe permanecer vivo hasta completarlo. Con `unref`
    // un proceso corto podía vaciar el event loop y colgar la promesa.
    setTimeout(resolve, ms)
  })
}

/** Preset "equilibrado": protege sin frenar el uso legítimo. */
export const BALANCED_ANTIBAN: AntiBanOptions = {
  maxGroupsPerHour: 40,
  groupCooldownMs: 2000,
  maxPerChatPerHour: 60,
  maxPerChatPerDay: 400,
  maxLinkSendsPerHour: 30,
  maxInviteSharesPerHour: 8,
  inviteCooldownMs: 90_000,
  blockShorteners: false,
  warmup: { enabled: false, messages: 50, maxDelayMs: 2000 },
}

/** Preset "paranoico": para números calientes o campañas sensibles. */
export const PARANOID_ANTIBAN: AntiBanOptions = {
  maxGroupsPerHour: 12,
  groupCooldownMs: 6000,
  maxPerChatPerHour: 20,
  maxPerChatPerDay: 120,
  maxLinkSendsPerHour: 8,
  maxInviteSharesPerHour: 3,
  inviteCooldownMs: 300_000,
  blockShorteners: true,
  warmup: { enabled: true, messages: 100, maxDelayMs: 4000 },
}