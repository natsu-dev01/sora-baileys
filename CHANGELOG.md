# Changelog

Todos los cambios notables de este proyecto se documentan en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/)
y el proyecto adhiere a [Versionado Semántico](https://semver.org/lang/es/).

## [Unreleased]

## [0.3.3] - 2026-12-18

### Fixed
- `AntiBanPolicy.admit`: el `sleep` de los cooldowns usa ahora un timer **referenciado**. Con `unref`, un proceso de corta duración podía vaciar el event loop durante una espera de cooldown y colgar la promesa (mismo clase de bug que el arreglo de `waitForEvent` en 0.3.1).

## [0.3.2] - 2026-12-18

### Changed
- **`@whiskeysockets/baileys` actualizado de `7.0.0-rc14` a `^7.2.4`** (versión `latest`): incluye el fix oficial del ack de stanzas `<status>` (llegó en 7.0.1, que evitaba el corte de sesión cada ~50 min con código 500) y los ajustes de protocolo hasta 7.2.4.
- Verificado: `makeWASocket`, `useMultiFileAuthState`, `DisconnectReason` (440/401/500/515/403), `Browsers`, `downloadMediaMessage`, `fetchLatestBaileysVersion`, `DEFAULT_CONNECTION_CONFIG`, `proto` y las 16 opciones de socket que usan el adaptador y los bots siguen existentes; suite 71/71 en verde.

## [0.3.1] - 2026-12-18

### Fixed
- `waitForState` y `waitForEvent` mantienen su timer de timeout **referenciado** (ya no `unref`). Antes, si el event loop se vaciaba mientras una espera estaba pendiente (los timers internos del cliente —heartbeat, backoff— también están `unref`'d), la promesa quedaba colgada y `node --test` cancelaba los tests con *"Promise resolution is still pending but the event loop has already resolved"*. Ahora una espera explícita mantiene vivo el proceso hasta el evento o el timeout.

### Added
- Automatización de releases: `CHANGELOG.md`, workflow de CI (`.github/workflows/ci.yml`, Node 20/22/24) y workflow de release (`.github/workflows/release.yml`, en tag `v*`: build + test + GitHub Release + npm opcional), más `RELEASING.md`.

## [0.3.0] - 2026-12-18

### Added
- **Paquete anti-ban** (`src/core/antiban.ts`):
  - Detección y clasificación de links: invitación a grupo (`chat.whatsapp.com`, `wa.me/joinchat`), acortadores (`bit.ly`, `tinyurl`…) y URLs normales.
  - `AntiBanPolicy` con topes por grupo (distintos/hora + cooldown), por chat (hora/día), por link/hora y shares de invitación/hora + cooldown entre invites.
  - Bloqueo duro opcional de acortadores mediante `AntiBanError` (con `code`).
  - Calentamiento de número nuevo con contador persistido (`<sessionDir>/antiban-warmup.json`).
  - Horas tranquilas (`quietHours`) que reducen el ritmo sin detener el bot.
  - Presets `BALANCED_ANTIBAN` y `PARANOID_ANTIBAN`; opción `antiBan: true | 'balanced' | 'paranoid' | objeto`.
  - Integrado en `dispatchOutbound`: cada envío pasa por grupo/chat/link antes de reservar slot.
  - `normalizeMessage` expone `links` y `groupInviteLinks`; helpers `extractLinks`, `extractGroupInviteLinks`, `classifyLink`, `isGroupInviteLink`, `inspectLinks` en el cliente y en el paquete.
- Opciones `reconnectOnReplaced` y `staleConfirmBeats`.

### Changed
- **Señal/estabilidad**:
  - `connectionReplaced` (440) se trata como motivo `replaced`: detiene por defecto para evitar el bucle de choques cuando la sesión se abre en otro dispositivo.
  - Un socket sano pero sin actividad (`stale`) se confirma en varios latidos (`staleConfirmBeats`, por defecto 2) antes de reconectar; un socket caído (`!healthy`) se corta al instante.

## [0.2.0] - 2026-12-18

### Added
- **Multimedia**: `sendImage`, `sendVideo`, `sendAudio`, `sendDocument`, `sendSticker` desde buffer, URL o ruta de archivo, y `sendMedia` para contenido crudo (polls, ubicación, contacto). Todo pasa por la misma cola, ritmo anti-ban y estadísticas.
- **Citas**: `quoted` en `sendText` y en todos los envíos multimedia.
- **Reacciones y lecturas**: `sendReaction` (emoji), `sendRead` (acuses de lectura) y `downloadMedia` (descarga el medio entrante como Buffer).
- `normalizeMessage` clasifica el contenido entrante: `type`, `caption`, `mimetype`, `fileName`, `fileSize`, `duration`, `voiceNote`, `latitude`/`longitude` y `key`.
- El `MockAdapter` soporta los nuevos métodos para tests.

### Changed
- `sendDocument` infiere el `mimetype` del `fileName` cuando se omite.

## [0.1.1] - 2026-12-17

### Added
- Licencia MIT y enlace en el README.

## [0.1.0] - 2026-11-24

### Added
- Perfiles de entorno (`lite`/`vps`/`full`) con defaults seguros para Termux, VPS y equipos locales.
- Silencio de los errores de descifrado de libsignal (`suppressDecryptErrors`).
- Núcleo de resiliencia: máquina de estados, backoff con jitter, heartbeat, generación de sockets, cola con TTL/dedupe e idempotencia, y guardado atómico de credenciales.
- Mensajes interactivos: botones de respuesta rápida, nativos (URL/llamada/copiar), listas, plantillas y carruseles.
- Reintentos de descifrado y reenvío automático de placeholders.
- Control de ritmo de envío y medidas anti-ban básicas (token bucket, cooldown por destinatario, límite diario).
- Re-export del transporte en `@sora/baileys/upstream` y menús CLI (`choose`, `promptText`).

[Unreleased]: https://github.com/natsu-dev01/sora-baileys/compare/v0.3.3...HEAD
[0.3.3]: https://github.com/natsu-dev01/sora-baileys/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/natsu-dev01/sora-baileys/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/natsu-dev01/sora-baileys/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/natsu-dev01/sora-baileys/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/natsu-dev01/sora-baileys/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/natsu-dev01/sora-baileys/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/natsu-dev01/sora-baileys/releases/tag/v0.1.0