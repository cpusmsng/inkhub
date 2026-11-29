# inkhub — context for Claude Code

Custom firmware + self-hosted server + page editor + PWA for the **Seeed reTerminal E1002**
(ESP32-S3R8, E Ink Spectra 6, 800×480). It replaces the stock SenseCraft HMI firmware.
Docs: `README.md`, `CONTRIBUTING.md`, `docs/`.

## Rules that always apply

- Web app (`apps/web`): look, components and texts follow `docs/redesign/REDESIGN.md`; tokens in
  `apps/web/src/styles/tokens.css`.
- **Login is built in** (`apps/server/src/auth/session.ts`): `AUTH_MODE=password`
  (`ADMIN_PASSWORD`, `MEMBER_PASSWORD`, sessions in the `sessions` table, the DB stores only the
  SHA-256 of the token) or `AUTH_MODE=proxy` (header from a forward-auth proxy). Ext API:
  `EXT_API_TOKENS` (`auth/ext-token.ts`).
- **The server renders.** The firmware only downloads a finished frame (`.eif`) and sends it to the panel.
- **Irreversible steps** (flashing firmware, anything that wipes a device or production data) are
  done or confirmed by the user. Stop and wait.
- Before claiming "works on the display", check it on a device; otherwise write "verified only in
  the simulator".
- Device protocol names stay as they are for compatibility: `/api/device/v1`, `.eif`, webhook
  events `eink.*`, header `X-Eink-Signature`, user agent `eink-fw/<version>`.

## Conventions

- English everywhere: UI, texts on the display, docs, comments, logs, test names. US spelling,
  sentence case for UI labels.
- Secrets only in `.env` (not in git); `.env.example` with comments and `openssl rand -hex 32`.
- Line endings are LF (`.gitattributes`); mark scripts executable with
  `git update-index --chmod=+x <file>`.
- Small commits with clear messages; every change ends in a working, tested state.

## Layout and commands

| Where | What |
|---|---|
| `packages/protocol` | zod schemas: device API, scene model, `.eif`, palette, sounds, schedule |
| `packages/render-core` | scene rendering (Canvas 2D interface), text/autoscale, `.eif`, golden tests |
| `apps/server` | Fastify, login (`auth/`), device API, SQLite (migrations in `db/migrations.ts`) |
| `apps/web` | React + Vite web app and PWA (`views/`, `ui/`, `editor/`) |
| `apps/server/src/routes/ext.ts` | ext API for Hermes and scripts (`docs/API-EXT.md`), `web.ts` = the same for the web app (logged-in user) |
| `apps/server/src/services/hub.ts` | logic shared by the web app and the ext API (board, messages, images, steps) |
| `apps/server/src/services/sources.ts` | custom data sources (HTTP/JSON/XML, webhook `/api/hook/<id>`), `sandbox.ts` = QuickJS, `source-templates.ts` |
| `apps/server/src/services/voice.ts` | voice notes: Ogg Opus check, OpenAI transcription, board, `VoiceCommandHandler` |
| `firmware/lib/voicecore` | Ogg Opus writer, AGC, recording rules (native tests `test/test_voice`) |
| `apps/server/src/services/schedule.ts` | time rules (DST, across midnight), quiet hours, battery saver, rotation |
| `apps/server/src/services/firmware.ts`, `routes/fleet.ts` | OTA, web flasher, telemetry for the chart, sound test |
| `apps/server/src/services/battery.ts` | battery and restart analysis, `device.battery_warning` |
| `apps/web/src/views/Program.tsx`, `Device.tsx`, `Firmware.tsx` | Schedule (playlist, rules, quiet hours), Device (buttons, power, battery, OTA, flasher) |
| `firmware/src/app/ota.cpp`, `firmware/tools/build-release.ps1` | OTA with rollback, release (`firmware/release/<v>/`) |
| `apps/web/src/editor/` | page editor (Konva): `Canvas.tsx`, `Inspector.tsx`, `store.ts` (history), `snap.ts` (tests), `Selection.tsx` (multi-select), `ElementsPanel.tsx`, `model.ts` (`ELEMENT_LABEL`, `createElement`), `WeatherInspector.tsx`, `DataPanel.tsx` (Data tab) |
| `packages/render-core/src/components.ts` | components (clock, QR, barcode, chart, table, list, gauge, album); encoders in `barcode.ts` |
| `packages/render-core/src/widgets.ts` | widgets (board, steps, savings, buttons) and `expandWidgets` (dispatch of all composite elements) |
| `packages/render-core/assets/page-templates/` | page template gallery (JSON, loaded by the server at start) |
| `apps/web/src/editor/F6Inspector.tsx`, `MyWidgets.tsx` | inspector of the components, My widgets (`/api/widgets`, `routes/widgets.ts`) |
| `apps/server/src/services/connectors/` | connector catalog (`index.ts`), Garmin: `garmin-client.ts` (SSO, MFA, DI tokens), `garmin.ts` (sync, steps, activities); routes `routes/connectors.ts`, web `views/Connectors.tsx` |
| `apps/server/src/services/savings.ts` | kids' savings: transactions, levels, streak, badges, interest, announcements, voice commands (`savings-voice.ts`); routes `routes/savings.ts`, web `views/Savings.tsx`, widget `expandSavings` (`render-core/widgets.ts`) |
| `apps/server/src/services/warnings.ts`, `weather.ts` | MeteoAlarm weather warnings, Open-Meteo weather |
| `integrations/` | Hermes plugin `/eink`, `push_steps.py`, `install.sh` (Python, tests `python -m unittest`) |
| `tools/device-sim` | device simulator, frames to `out/*.png` |
| `firmware` | PlatformIO; env `app` = firmware, `f0test` = hardware test firmware, `native` = unit tests |

```bash
corepack pnpm install                       # pnpm 10 via corepack
corepack pnpm -r run build                  # needed before server tests (packages are used from dist/)
corepack pnpm -r test
corepack pnpm --filter @inkhub/render-core golden:update   # and LOOK at the result
corepack pnpm dev:server                    # login skipped via DEV_AUTH_USER in apps/server/dev.env
corepack pnpm --filter @inkhub/web dev      # http://localhost:5173
corepack pnpm sim pair --server http://localhost:3000
cd firmware && python -m platformio run -e app                          # build firmware
cd firmware && python -m platformio run -e f0test -t upload --upload-port <SERIAL_PORT>
```

## Pitfalls (known so far)

- Behind Cloudflare (or a similar proxy): no bot challenge and no cache on `/api/device/*`,
  `/fw/*`, `/api/ext/*`, `/api/hook/*`. Proxy timeout 100 s → long-poll max 50 s.
- Hermes gateway plugin: blocking calls via `asyncio.to_thread`, empty `args_hint`,
  local calls with `ProxyHandler({})` (`integrations/hermes-plugin/eink/README.md`).
- Garmin connector: DI OAuth2 tokens in the secrets vault; the refresh token changes on every
  refresh → store it right away. Ext `POST /steps` skips people supplied by the connector. Garmin
  turned off OAuth1 (garth) in 03/2026, old `oauth1_token.json` files no longer work. Login from
  the server can be rejected by Cloudflare (Node TLS fingerprint) → "Paste tokens" in the UI from
  `python-garminconnect`.
- PlatformIO on Windows: paths > 260 characters → set `PLATFORMIO_CORE_DIR` to a short path.
- CH340 corrupts data at 921600 baud, use 460800.
- better-sqlite3 13 ships prebuilt binaries; it is in `ignoredBuiltDependencies` in
  `pnpm-workspace.yaml`, otherwise pnpm runs node-gyp and fails without a C++ toolchain.
- The debug UART is UART0 (`Serial`), not `Serial1`.
- Board revisions without the SY6974B PMIC on I²C1 (v1.0/v1.1) detect USB through the CH340 RX
  line (GPIO44 HIGH = USB); `usbPresent()` in `firmware/src/app/hw.cpp` tries the PMIC first.
- CSRF: outside production any `http://localhost:<port>` is allowed, in production only
  `ALLOWED_ORIGINS`. `/api/auth/*` (login, logout) always requires Origin/Referer.
- Server tests: `buildTestApp` (`src/test/auth.ts`) prepares the sessions `admin-session` (admin) and
  `user-session` (member), so `cookie: session=admin-session` is enough.
- `@napi-rs/canvas`: `loadImage` already applies EXIF orientation (do not rotate twice);
  `Image.src = buf` gives the size right away but the pixels only asynchronously → image rendering
  reads PNG synchronously via `pngjs`.
- Dithering: clamp values to 0–255 before quantization, otherwise bright colors outside the panel
  gamut accumulate error into large blotches.
- Hermes webhook verifies `X-Webhook-Signature-V2` = HMAC(`<timestamp>.<body>`) with
  `X-Webhook-Timestamp`; it takes the event type from `event_type` in the body.
- Konva: a custom `Shape` with `sceneFunc` needs a `fill`/`stroke` attribute, otherwise it has no hit
  region (the click goes to the canvas). Element events are `mouse*`, not `pointer*` (watch out in
  synthetic tests).
- The server's first HTTPS connection after start (Open-Meteo) sometimes times out → `getJson`
  retries once.
- Bash tool: a heredoc with backticks (template strings) fails with "unexpected EOF" → write the
  script to a file.
- Native firmware tests (`python -m platformio test -e native`) need gcc/g++ in PATH. Without it:
  `zig c++` + `unity.c` from `firmware/.pio/libdeps/app/Unity/src` (after the first `app` build);
  `test_logic` has no `setUp`/`tearDown`, add a small C file with empty functions. At least a
  syntax check: `xtensa-esp32s3-elf-g++ -fsyntax-only -I.pio/libdeps/native/Unity/src …`.
- libopus (`arduino-libopus`) needs a big stack: encoding runs in a task with 32 kB.
  A task that encodes for long must `vTaskDelay` now and then, otherwise the task watchdog (IDLE) fires.
- Fastify: binary body (`audio/ogg`) via `addContentTypeParser(..., { parseAs: 'buffer' })`;
  check the device token in `onRequest`, not `preHandler`, otherwise the whole body is read first.
- Voice note: nginx has its own block for `/api/device/v1/voice` (2 MB), the rest of the device
  API 64 kB.
- QuickJS (`@jitl/quickjs-wasmfile-release-sync`): the package types are CJS, `import x from` gives
  the whole module in TS → `sandbox.ts` takes `.default ?? module`. The memory limit does not count
  large arrays from `new Array(n).fill()` (realloc), only the 500 ms time limit protects against them;
  the memory test uses `ArrayBuffer`.
- Custom sources: `/api/hook/*` has no login and no CSRF guard (it checks the source token); a token
  in `?token=` is not written to the Fastify or nginx log (`log_format eink_hook`).
- New time-based element: add it to `timeKey` and `TIME_ELEMENT_TYPES` (`render-core/datetime.ts`),
  otherwise the cached frame is not refreshed. New element with bindings: `usesBindings`
  (`components.ts`), otherwise the server does not send `vars`.
- `qrcode-generator` takes the lower 8 bits of each character: send content as UTF-8 bytes
  (`qrMatrix` does it), otherwise accented characters break.
- Migrations are numbered by their position in the array: when merging branches that both added a
  migration, put them one after the other (never reorder migrations that are already deployed).
- A wake-up from deep sleep goes through the bootloader: an unconfirmed version after OTA (IDF
  rollback) is rolled back then. While `ota::pendingVerify()`, the firmware must not sleep.
- pioarduino builds `firmware.factory.bin` (merged image from 0x0) on every build – that goes to the
  web flasher; it also overwrites NVS.
- Windows PowerShell 5.1 reads `.ps1` without a BOM as ANSI (non-ASCII text breaks) → save
  scripts with a UTF-8 BOM.
- `preview_start` reads `.claude/launch.json` of the main checkout, not of a worktree; start a second
  server with `PORT`/`DATA_DIR` and the web app with `EINK_API_URL`/`EINK_WEB_PORT` (vite.config.ts).
- The playlist in the DB is `[{pageId, durationS}]` since migration 8 (read it via `parsePlaylist`,
  which also handles the old shape); buttons are stored in the DB only as differences from
  `DEFAULT_BUTTON_MAP` (`@inkhub/protocol`).
- nginx `auth_request` (if you add forward auth in nginx): the `/auth-check` subrequest checks the
  original request's `Content-Length` against **its own** `client_max_body_size` (1m globally) →
  uploads > 1 MB return 500. Set `client_max_body_size 0` there.
- Return from Google OAuth (`#calendar/google-…`): the app rewrites the hash before the settings
  render → `CalendarSettings` reads the hash when the module loads.
- Webhook "This operation was aborted" = the receiver (e.g. Hermes) did not answer within 10 s.
- An element whose content depends on the device (`buttons`, the `board` footer): data via
  `dataFor(page, device)` and cache key via `dataKey(page, device)`; `pageTarget` gets `device`.
- Outgoing HTTP to a user-supplied address (image from URL, third-party site) only via
  `safeFetch` (`services/net-guard.ts`), never a plain `fetch` – otherwise SSRF into the LAN/metadata.
- `trustProxy` is a "first hop only" function (Fastify types do not take a number); nginx must send
  `X-Forwarded-For $remote_addr`, not `$proxy_add_x_forwarded_for`.
