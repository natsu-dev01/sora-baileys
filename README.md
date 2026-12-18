# @sora/baileys

Cliente de WhatsApp Web propio, tipado y **orientado a resiliencia**. No es un copia/pega de Baileys: es una capa nueva con una máquina de estados, backoff con jitter, heartbeat, cola de envío y persistencia atómica. El transporte real se inyecta mediante un adaptador; el incluido usa `@whiskeysockets/baileys` como dependencia.

> Proyecto no oficial. Úsalo responsablemente y respeta los términos de WhatsApp.

## ¿Qué mejora frente al patrón clásico de Baileys?

| Problema común | Solución aquí |
| --- | --- |
| `connection.update` mal gestionado → reconexiones infinitas o ninguna | Máquina de estados con motivos normalizados (`loggedOut`, `banned`, `network`, `restart`, `stale`, `manual`) |
| Reconexiones sin backoff que saturan el servidor | `backoffDelay()` exponencial con jitter simétrico y techo configurable |
| Eventos de un socket viejo mezclados con el nuevo | `generation` invalida eventos tardíos tras cada reconexión |
| Mensajes enviados mientras no hay conexión se pierden | `RetryQueue` con TTL, dedupe por id, límite de intentos y flush al reconectar |
| Sesión corrupta al escribir | `JsonFileStore` escribe con `temp + rename` y aparta archivos corruptos |
| Guardado de credenciales concurrente | Guardado con debounce y cola serializada |
| QR/pairing mezclados en la lógica de negocio | Eventos `qr` y `pairingCode` separados, con opción de imprimir QR |
| Difícil de testear sin WhatsApp | `MockAdapter` incluido: fallos, caídas, mensajes, botones y healthcheck simulados |
| Elegir QR o pairing code a mano | Menú CLI con flechas/atajos en `examples/cli-bot.mjs` y `choose()` reutilizable |
| Botones de WhatsApp mezclados con texto plano | `sendButtons()`, native flow, listas y carruseles + evento `button` con `buttonId` normalizado |
| Placeholder «No se pudo cargar este mensaje» | Store de mensajes salientes + `getMessage` + reenvío automático |

## Instalación

Instálalo directamente desde GitHub:

```bash
npm install github:natsu-dev01/sora-baileys
```

El paquete se instala como `@sora/baileys`, así que los imports no cambian:

```js
import { BaileysClient } from '@sora/baileys'
```

Si además necesitas las primitivas del transporte, están re-exportadas en un subpath:

```js
import makeWASocket, { proto, Browsers, DisconnectReason } from '@sora/baileys/upstream'
```

`@whiskeysockets/baileys` se instala automáticamente como dependencia, así que no hace falta declararlo en tu bot. `require()` y `import` funcionan en los cuatro subpaths.

También puedes fijar un commit concreto:

```bash
npm install github:natsu-dev01/sora-baileys#<commit>
```

## Inicio rápido (con transporte real)

```js
import { BaileysClient } from '@sora/baileys'

const client = new BaileysClient({
  sessionDir: './sessions/bot',
  appName: 'Mi Bot',
  // phoneNumber: '5215512345678', // si quieres pairing code en vez de QR
  printQR: false,
  backoff: { baseMs: 1000, maxMs: 60_000, jitter: 0.3 },
  socketOptions: { printQRInTerminal: true },
})

client.on('qr', ({ raw }) => console.log('QR:', raw))
client.on('pairingCode', ({ code }) => console.log('Código:', code))
client.on('connected', () => console.log('conectado'))
client.on('disconnected', ({ reason, willReconnect }) => {
  console.log(`desconectado: ${reason} → reconectar: ${willReconnect}`)
})
client.on('message', async (msg) => {
  if (msg.text.toLowerCase() === 'ping') {
    await client.sendText(msg.from, 'pong')
  }
})

await client.start()
```

`start()` inicia el ciclo y resuelve cuando arranca el primer intento. Para esperar a la conexión:

```js
await client.start()
await client.waitForState('connected', 30_000)
```

## Inicio rápido (sin WhatsApp)

```js
import { BaileysClient, MockAdapter } from '@sora/baileys'

const adapter = new MockAdapter({ connectDelayMs: 10, dropAfterMs: 1000 })
const client = new BaileysClient({ adapter, sessionDir: 'demo-fresh' })

client.on('qr', ({ raw }) => console.log(raw))
client.on('disconnected', (p) => console.log('caída:', p.reason))
await client.start()
await client.waitForEvent('connected')

await client.sendText('123@s.whatsapp.net', 'hola')
adapter.drop('network') // provoca reconexión con backoff
```

## Botones de WhatsApp

```js
await client.sendButtons(
  msg.from,
  'Elige una opción',
  [
    { id: 'opcion_1', label: 'Opción 1' },
    { id: 'opcion_2', label: 'Opción 2' },
    { id: 'opcion_3', label: 'Opción 3' },
  ],
  { header: 'Sora', footer: 'Respuesta rápida' },
)

client.on('button', (reply) => {
  console.log(reply.buttonId, reply.buttonText, reply.from)
})
```

- WhatsApp permite **máximo 3** botones y textos de hasta 20 caracteres; el cliente valida ambos.
- Los mensajes con botones usan la misma cola que el texto: si se envían durante una caída, se reintentan al reconectar.
- El adaptador de Baileys usa native flow con nodos `biz`/`bot`, `cta_url`, `cta_call`, `cta_copy`, `single_select`, listas, plantillas, carruseles y flows (`galaxy_message`), con fallback a texto.
- El evento `button` se emite además de `message`, para que no tengas que inspeccionar el raw.

```js
import { button } from '@sora/baileys'

await client.sendInteractive(msg.from, 'Menú', [
  button.url('Web', 'https://sora.dev'),
  button.copy('Copiar', 'CUPON'),
  button.call('Llamar', '5215512345678'),
])

await client.sendListMessage(msg.from, {
  title: 'Opciones',
  sections: [{ title: 'Principal', rows: [{ id: 'a', title: 'A' }] }],
})

await client.sendCarousel(msg.from, [
  { title: 'Uno', body: 'Texto', image: 'https://.../1.jpg', buttons: [{ text: 'A', id: 'a' }] },
])
```

## Multimedia, citas y reacciones

```js
// Desde buffer, URL o ruta de archivo
await client.sendImage(msg.from, fs.readFileSync('./foto.jpg'), { caption: 'mi foto' })
await client.sendImage(msg.from, 'https://cdn.test/imagen.jpg')
await client.sendVideo(msg.from, './clip.mp4', { gifPlayback: true })
await client.sendAudio(msg.from, './nota.ogg', { ptt: true, seconds: 12 }) // nota de voz
await client.sendDocument(msg.from, './reporte.pdf', { fileName: 'reporte.pdf' }) // mimetype inferido
await client.sendSticker(msg.from, './selo.webp', { isAnimated: true })

// Contenido crudo en formato Baileys (polls, ubicación, contacto…)
await client.sendMedia(msg.from, {
  poll: { name: '¿Te gusta?', values: ['Sí', 'No'] },
})
```

- Todo pasa por la misma cola, ritmo anti-ban y estadísticas que el texto: si mandas una imagen durante una caída, se reenvía al reconectar.
- Las URLs se envuelven en `{ url }` y las rutas de archivo se leen a `Buffer` en el adaptador.
- `sendDocument` exige `mimetype`: se infiere de `fileName` (pdf, docx, xlsx, mp3, zip…) o pasalo a mano.
- `quoted` funciona en `sendText` y en todos los envíos multimedia:

```js
await client.sendText(msg.from, 'respondiendo', { quoted: msg.raw })
await client.sendImage(msg.from, buffer, { caption: 'copiado', quoted: msg.raw })
```

### Reacciones y lecturas

```js
// Reaccionar con un emoji ('' la retira). Envío directo: requiere conexión activa.
await client.sendReaction(msg.from, msg.key, '🔥')

// Marcar como leídos (las claves suelen venir de los mensajes recibidos)
await client.sendRead(msg.from, [msg.key])

// Descargar el medio de un mensaje entrante
if (msg.type === 'image') {
  const buffer = await client.downloadMedia(msg)
}
```

### Mensajes entrantes normalizados

Además de `text`/`from`/`id`, cada `message` trae:

| Campo | Descripción |
| --- | --- |
| `type` | `text`, `image`, `video`, `audio`, `document`, `sticker`, `location`, `live-location`, `contact`, `poll`, `reaction`, `button`, `unknown` |
| `caption` | Pie de foto/video/documento (también cae en `text` si no hay otro texto) |
| `mimetype` | MIME type del medio |
| `fileName` / `fileSize` | Documento: nombre y tamaño en bytes |
| `duration` / `voiceNote` | Duración en segundos y si el audio es nota de voz |
| `latitude` / `longitude` | Coordenadas de ubicación |
| `key` | Clave del mensaje (`id`, `remoteJid`, `participant`, `fromMe`), lista para `sendReaction` o `quoted` |

## API principal

### `new BaileysClient(options)`

| Opción | Default | Descripción |
| --- | --- | --- |
| `sessionDir` | `./sessions/default` | Carpeta de credenciales del adaptador. |
| `appName` | `Sora Baileys` | Nombre del dispositivo vinculado. |
| `phoneNumber` | — | Si se da, se solicita pairing code. Se normaliza a dígitos. |
| `printQR` | `false` | Imprime el valor raw del QR en consola además de emitir el evento. |
| `backoff` | `{baseMs:1000,maxMs:60000,factor:2,jitter:0.25}` | Política de reintento. |
| `maxReconnectAttempts` | `Infinity` | Intentos consecutivos fallidos antes de detenerse. |
| `heartbeatEveryMs` | `30000` | Frecuencia del chequeo de salud (mínimo 1000). |
| `staleAfterMs` | `120000` | Sin actividad durante este tiempo se fuerza reconexión. |
| `reconnectOnLoggedOut` | `false` | Reconectar incluso tras logout. |
| `reconnectOnBanned` | `false` | Reconectar incluso tras `403`. |
| `reconnectOnReplaced` | `false` | Reconectar incluso si la sesión fue reemplazada (`440`). |
| `staleConfirmBeats` | `2` | Latidos `stale` con socket sano antes de forzar reconexión. |
| `restartDelayMs` | `250` | Pausa antes de recrear el socket tras un `restart` interno. |
| `queue` | `{maxSize:1000,ttlMs:300000,maxAttempts:5}` | Cola de mensajes pendientes. |
| `adapter` | `BaileysAdapter` | Transporte inyectable. |
| `logger` | logger console | Implementa `debug/info/warn/error`. |
| `socketOptions` | `{}` | Opciones crudas para el socket del adaptador. |
| `retry` | ver abajo | Reintentos de descifrado y reenvío de mensajes. |
| `autoFollowNewsletters` | `[]` | Canales a seguir al conectar, sin logs ni eventos. |
| `sending` | ver abajo | Velocidad, ritmo anti-ban y señales de escritura. |
| `antiBan` | — (sin topes) | Topes por grupo/chat/link, calentamiento y horas tranquilas. Ver sección Anti-ban. |

### Métodos

- `start(): Promise<void>` — arranca el ciclo (idempotente).
- `stop(): Promise<void>` — detiene, guarda credenciales y suelta el socket (idempotente).
- `restart(): Promise<void>` — `stop()` + limpieza + `start()`.
- `sendText(to, text, metadata?): Promise<{id, queued}>` — envía o encola. Acepta `quoted` en metadata.
- `sendImage/sendVideo/sendAudio/sendDocument/sendSticker(to, source, options?)` — multimedia desde buffer, URL o archivo; pasa por cola y anti-ban.
- `sendMedia(to, content, options?)` — contenido multimedia crudo en formato Baileys (polls, ubicación…).
- `sendReaction(to, key, reaction)` — reacciona a un mensaje con un emoji (`''` la retira); directo, sin cola.
- `sendRead(to, keys)` — marca mensajes como leídos.
- `downloadMedia(message)` — descarga el medio de un mensaje entrante como Buffer.
- `extractLinks(textOrMessage)` / `extractGroupInviteLinks(…)` / `inspectLinks(…)` — helpers de links (aceptan texto o mensaje).
- `sendButtons(to, text, buttons, options?): Promise<{id, queued}>` — respuesta rápida (máx. 3) o botones avanzados.
- `sendInteractive(to, text, buttons, options?)` — URL, llamada, copiar, listas y flows.
- `sendCarousel(to, cards, options?)` — hasta 10 tarjetas con multimedia y botones.
- `sendListMessage(to, content)` / `sendList(...)` — lista clásica con secciones y filas.
- `sendTemplateButtons(to, content)` — botones heredados `buttonsMessage`.
- `sendInteractiveMessage(to, content, options?)` — contenido nativo crudo con nodos `biz`/`bot`.
- `interactive` y `button` — helpers del módulo interactivo avanzado.
- `requestResend(key, raw?)` — pide al móvil que reenvíe un placeholder; devuelve `true` si se solicitó.
- `storedMessages` — store de mensajes salientes usado por Baileys para responder reenvíos.
- `choose(config)` / `promptText(question)` — menú CLI y entrada de texto, exportados desde el paquete.
- `waitForState(state, timeoutMs?)` / `waitForEvent(event, timeoutMs?, predicate?)`.
- `on/once/off` para los eventos tipados.
- `status` — `{ state, attempt, queueSize, stats, sending }`.

### Eventos

`state`, `connecting`, `connected`, `disconnected`, `qr`, `pairingCode`, `message`, `messageUnavailable`, `button`, `sent`, `queued`, `flushed`, `limitReached`, `error`.

## Reintentos de descifrado

El cliente guarda los mensajes salientes y se los pasa a Baileys mediante `getMessage`. Cuando el móvil vinculado no puede descifrar un mensaje, Baileys vuelve a enviarlo en vez de dejar el placeholder «No se pudo cargar este mensaje…».

```js
const client = new BaileysClient({
  retry: {
    retryRequestDelayMs: 1000,
    maxMsgRetryCount: 3,
    enableAutoSessionRecreation: false,
    suppressDecryptErrors: true,
    messageTtlMs: 3_600_000,
    maxRememberedMessages: 1000,
    maxResendRequests: 2,
    resendCooldownMs: 30_000,
  },
})

client.on('messageUnavailable', async (msg) => {
  await client.requestResend({ id: msg.id, remoteJid: msg.from }, msg.raw)
})
```

Los placeholders no se emiten como `message`. El evento `messageUnavailable` ya dispara un reenvío automático limitado (2 por mensaje, con pausa de 30 s y ventana de 5 min) y los mensajes duplicados con `Key used already or never filled` se ignoran. Llama a `requestResend()` solo si quieres forzar otro intento.

`suppressDecryptErrors: true` (por defecto) oculta únicamente los `console.error` que libsignal escribe al fallar el descifrado (`Failed to decrypt message with any known session...` y `Session error: ... Bad MAC ...`); el resto de errores de la app siguen viéndose. Ponlo en `false` para verlos. Puedes consultar cuántos se silenciaron con `getSuppressedDecryptErrorCount()` o instalar el filtro manualmente con `silenceDecryptLogs()` (devuelve una función para liberarlo).

## Termux y VPS

El cliente detecta el entorno al arrancar y elige defaults más seguros sin que tengas que configurar nada:

| Perfil | Cuándo | Mensajes recordados | Cola | Envíos paralelos | Heartbeat |
| --- | --- | ---: | ---: | ---: | ---: |
| `lite` | Termux, `SORA_LOW_MEMORY=1` o RAM ≤ 2 GB | 200 | 300 | 1 | 60 s |
| `vps` | Docker/container con más RAM | 500 | 600 | 2 | 45 s |
| `full` | Equipo local con recursos | 1000 | 1000 | 3 | 30 s |

Afecta a `retry`, `queue`, `sending` y al watchdog, tanto en `BaileysClient` como si usas `createMessageStore()`, `createRetryCache()`, `RetryQueue` o `resolveSending()` directamente. **Cualquier opción que pases tú gana siempre** sobre el default del perfil.

```bash
SORA_PROFILE=lite node bot.js          # fuerza el perfil reducido
SORA_LOW_MEMORY=1 node bot.js          # lo detecta como lite
```

Puedes consultar el perfil con `environment`, `detectEnvironment()` y `describeEnvironment()`. El filtro de logs de descifrado (`suppressDecryptErrors`) viene activo en los tres perfiles.

La librería **no** instala manejadores de `SIGINT`/`SIGTERM`: eso debe hacerlo la aplicación, llamando a `client.stop()` antes de salir.

## Estabilidad y rendimiento

- **Cola O(1)**: deduplicación y borrado por id mediante un índice, en vez de buscar linealmente en cada mensaje.
- **Flush coalescido**: si llegan mensajes mientras se está vaciando la cola, se hace una segunda pasada inmediata (no hay que esperar otra reconexión).
- **Heartbeat a prueba de carreras**: tras esperar `isHealthy()` se verifica que el socket siga siendo el mismo; un check lento ya no puede cerrar una conexión recién iniciada.
- **Store con prune diferido**: solo se barre completo al superar el límite (o al consultar `size`), no en cada `remember()`.
- **Escrituras sobre la misma carpeta**: `JsonFileStore` cachea el `mkdir` y agrupa escrituras de credenciales.

## Velocidad y anti-ban

Por defecto los envíos van a 60 mensajes/minuto con ráfaga inicial de 5, hasta 3 destinatarios en paralelo, 800 ms de separación por chat + jitter y timeout de 15 s. Cada mensaje usa un id estable: si un envío se reintenta, WhatsApp lo deduce en vez de duplicarlo.

```js
const client = new BaileysClient({
  sending: {
    maxConcurrent: 3,
    messagesPerMinute: 60,
    burst: 5,
    perRecipientCooldownMs: 800,
    jitterMs: 400,
    sendTimeoutMs: 15_000,
    dailyLimit: 500,
    typing: true,
    typingMs: 1200,
  },
})

client.on('limitReached', ({ limit }) => console.log('tope diario', limit))
```

Pon `messagesPerMinute: 0` y `perRecipientCooldownMs: 0` si necesitas envíos sin ritmo (no recomendado para números nuevos). `status.sending` expone `dailyCount` e `inFlight`.

Otras medidas ya activas: backoff con jitter en reconexiones, dedupe por id en la cola, guardado de credenciales serializado y sin borrado de sesión tras un logout.

## Anti-ban: grupos, links y calentamiento

La capa `antiBan` añade topes de ritmo por **grupo**, **chat** y **link**, pensados sobre todo para evitar el baneo al **compartir links de invitación a grupo** (el vector más común). Se activa con la opción `antiBan`:

| Valor | Efecto |
| --- | --- |
| (sin definir) | No aplica ningún tope (comportamiento clásico). |
| `true` / `'balanced'` | Preset equilibrado: protege sin frenar el uso legítimo. |
| `'paranoid'` | Preset estricto para números calientes o campañas sensibles. |
| objeto | Se fusiona sobre el preset equilibrado (tú ganas). |

```js
const client = new BaileysClient({
  // ...
  antiBan: {
    maxGroupsPerHour: 40,        // grupos *distintos* por hora
    groupCooldownMs: 2000,       // espera mínima entre mensajes al mismo grupo
    maxPerChatPerHour: 60,       // tope horario por chat
    maxPerChatPerDay: 400,       // tope diario por chat
    maxLinkSendsPerHour: 30,     // envíos con cualquier link por hora
    maxInviteSharesPerHour: 8,   // shares de invite-link por hora
    inviteCooldownMs: 90_000,    // espera entre shares de invite-link
    blockShorteners: false,      // lanza error al enviar bit.ly/tinyurl…
    warmup: { enabled: true, messages: 50, maxDelayMs: 2000 }, // número nuevo
    quietHours: { start: 1, end: 6, delayMs: 5000 },           // menos ritmo de madrugada
  },
})
```

- **Invites y links**: `sendText`/`sendImage`… detectan los links en el texto. Compartir un `https://chat.whatsapp.com/…` respeta `inviteCooldownMs` y `maxInviteSharesPerHour`; al superar un tope duro se lanza `AntiBanError` (con `code`) en vez de encolar, para no reintentar de inmediato.
- **Grupos**: además del cooldown por grupo, `maxGroupsPerHour` limita cuántos grupos *nuevos* tocas por hora (evita el patrón "martillar" miles de grupos).
- **Calentamiento**: con `warmup.enabled` lleva un contador persistido (`<sessionDir>/antiban-warmup.json`); los primeros envíos van más lentos y llegan al ritmo completo a partir de `messages` envíos.
- **Horas tranquilas**: `quietHours` añade una espera extra en franjas horarias (por defecto reduce el ritmo, no para el bot).

### Errores y eventos

Los bloqueos duros lanzan `AntiBanError` (`error.code` ∈ `SHORTENER_BLOCKED`, `GROUP_LIMIT`, `CHAT_HOUR_LIMIT`, `CHAT_DAY_LIMIT`, `LINK_LIMIT`, `INVITE_LIMIT`). Captúralo con `isAntiBanError(error)`.

### Extraer links de mensajes entrantes

`normalizeMessage` ya rellena `msg.links` y `msg.groupInviteLinks`. Además el cliente expone helpers:

```js
client.on('message', (msg) => {
  const invites = client.extractGroupInviteLinks(msg) // ['https://chat.whatsapp.com/…']
  const info = client.inspectLinks(msg)               // { links, invites, shorteners, classes }
})
```

También puedes importar las funciones puras: `extractLinks`, `extractGroupInviteLinks`, `classifyLink`, `isGroupInviteLink`, `inspectLinks`, `BALANCED_ANTIBAN`, `PARANOID_ANTIBAN`.

## Estado de la sesión

- `loggedOut` (401) y `badSession` (500) detienen por defecto: requieren borrar la carpeta de sesión y volver a vincular.
- `forbidden` (403) se trata como `banned` y detiene por defecto.
- `connectionReplaced` (440) —la sesión se abrió en otro dispositivo— **detiene** por defecto: reconectar solo produce un bucle de choques. Actívalo con `reconnectOnReplaced: true` si asumes el riesgo.
- `restartRequired` (515) provoca un reinicio controlado del socket sin esperar el backoff completo.
- `network`, `connectionLost` y `timedOut` reconectan con backoff.
- Un socket sano pero sin actividad (`stale`) se confirma en varios latidos antes de reconectar (`staleConfirmBeats`, por defecto 2), para no cortar chats tranquilos. Un socket realmente caído (`!healthy`) se corta al instante.

Puedes cambiar este comportamiento con `reconnectOnLoggedOut`, `reconnectOnBanned`, `reconnectOnReplaced`, `staleConfirmBeats` y `maxReconnectAttempts`.

## Escribir tu propio adaptador

Implementa `SocketAdapter`:

```ts
interface SocketAdapter {
  name: string
  loadAuth(options: { sessionDir: string; logger?: LoggerLike }): Promise<AuthSession>
  connect(options: ConnectAdapterOptions): Promise<LiveSocket>
}
```

El adaptador debe traducir los eventos de su transporte a `open`, `close`, `qr`, `pairingCode`, `message`, `restartRequested`, `credsUpdated` y `error`. Toda la política de resiliencia queda en el cliente.

## Correcciones incluidas en esta pasada

- Race condición real: si el adaptador emitía `open` antes de devolver el socket, la cola no se vaciaba. Ahora se fuerza un segundo flush al asignar el socket.
- El mock volvía a pedir QR tras cada reconexión; ahora marca la sesión como vinculada después del primer `open`.
- Respuestas de botón de `buttonsResponseMessage` y `templateButtonReplyMessage` se normalizan en `buttonId`/`buttonText`.
- Validación de botones (1-3, id/label obligatorios, 20 caracteres máximos) antes de tocar el transporte.
- `messageTimestamp` de Baileys (segundos o `Long`) se normaliza a ms; el heartbeat ya no cierra el socket con `stale` falso.
- TypeScript actualizado a 7.x y build/tests verificados (38/38).

## Limitaciones

- No reimplementa el protocolo de WhatsApp: el transporte real sigue siendo Baileys. La mejora está en la capa de confiabilidad y diseño.
- No incluye motor de bases de datos: la persistencia de sesión la gestiona el adaptador (por defecto, archivos).
- El QR entregado en el evento `qr` es el valor raw; para dibujarlo en terminal usa `socketOptions.printQRInTerminal` o una librería de QR.

## Licencia

MIT. Consulta el texto completo en [LICENSE](LICENSE).
