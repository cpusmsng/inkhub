# inkhub

Custom firmware, a self-hosted server, a web page editor and a PWA for the
**Seeed Studio reTerminal E1002**, the 7.3" color e-paper display with an ESP32-S3 and an
E Ink Spectra 6 panel (800×480, six colors). inkhub replaces the stock SenseCraft HMI firmware
with a stack you run yourself.

**The server renders, the device only displays.** Pages are designed in the browser, rendered on
the server into a compact frame (`.eif`, 4 bits per pixel, zlib) and the device downloads the
finished frame, draws it and goes back to deep sleep. No cloud account, no rendering on the
microcontroller, and the same frame you see in the web preview is what the panel shows.

![Render previews: family board, week calendar, kids' savings, weather, steps, charts](docs/images/screens.png)

> inkhub is an independent community project. It is not affiliated with, endorsed by or
> supported by Seeed Studio, E Ink or any other company named here.

## Status

inkhub runs every day on the author's own device. It is a hobby project: some features
(the newer components, voice notes with the real microphone, some battery diagnostics) have been
verified mainly with the device simulator, unit/golden tests and firmware builds rather than on a
range of devices. Expect rough edges, and back up your stock firmware before flashing (see below).

## Features

**Page editor and rendering**
- Browser editor (Konva) with snapping, smart guides, groups, layers, multi-select, undo/redo,
  keyboard shortcuts, autosave, versions, server-side preview and publishing.
- Elements: text with autoscale, shapes, lines, polygons, images with dithering
  (Floyd–Steinberg, Atkinson, Jarvis, Bayer, none), patterns, date/time, countdown, analog clock,
  QR code, Code 128 / EAN-13 barcodes, chart, table, list, gauge, photo album, icons, weather,
  weather warnings, calendar, board, steps, savings and a button legend.
- "My widgets" (save a group of elements and reuse it) and a gallery of page templates.
- Rendering on the server with Skia (`@napi-rs/canvas`), DejaVu fonts and Meteocons weather icons
  recolored for the six-color panel; golden image tests keep the output stable.

**Data**
- Bindings `{{ source.field }}` and conditions ("Show only if") on any element, plus an optional
  page script.
- Custom data sources: HTTP/JSON/XML with a transform script in a QuickJS sandbox, incoming
  webhooks (`/api/hook/<id>`) for Home Assistant, sensors or scripts, push data from the ext API,
  and ready-made source templates.
- Calendar from ICS URLs (Google, iCloud, Outlook, Nextcloud…) or Google Calendar via OAuth
  (read-only scopes).
- Weather from Open-Meteo anywhere in the world (forecast, air quality, pollen; default location
  Shenzhen) and MeteoAlarm weather warnings for European countries (off until a country is set).

**Family features**
- Family board: short notes that stay on the display until someone marks them as done (double
  press of the green button), with delivery state ("shown at 14:05") and history.
- Full-screen messages and photos with duration ("until evening", "until confirmed"), scheduling,
  sounds and share-to-display from the phone (PWA share target).
- Voice notes: hold the green button, the device records Ogg Opus on the device, the server
  transcribes it (OpenAI speech-to-text, language set in the web) and puts it on the board.
- Steps for the whole family, from the Garmin connector (including kids' Garmin Jr. accounts) or
  pushed by scripts.
- Kids' savings: a piggy bank per kid with goals, levels, weekly streaks, badges, interest,
  announcements on the board and voice commands in English ("Savings, add 5 euros to Ben").

**Automation and integrations**
- Ext API with Bearer tokens for agents and scripts (built for the Hermes agent, works with
  anything that speaks HTTP), idempotency keys and "when will it show" estimates.
- Signed outgoing webhooks (HMAC-SHA256): board done, button actions, device offline/online,
  low battery, OTA results, battery warnings.

**Device management**
- Playlists with per-page duration and rotation, rules by day and time (DST-safe, across
  midnight), quiet hours, battery saver, configurable button mapping, low-battery badge.
- Battery telemetry with a chart, restart reasons (brownout, power loss…) and a battery health
  verdict.
- OTA updates with SHA-256 check and automatic rollback, and a web flasher (ESP Web Tools) for
  the first flash from the browser.
- Device simulator (`tools/device-sim`) that pairs, syncs and saves every frame as PNG.

**Web app**
- React + Vite, installable PWA, light/dark mode, command palette (⌘K / Ctrl+K), mobile layout.
- Built-in login with an admin and an optional member password, or forward auth from your
  reverse proxy (Authelia, Authentik, oauth2-proxy…).

## Architecture

```
          browser / PWA                        Hermes, scripts, Home Assistant
                │  session cookie                       │  Bearer token / source token
                ▼                                       ▼
 ┌──────────────────────────── nginx (eink-nginx) ─────────────────────────────┐
 │  static web app  ·  /api/* → server  ·  rate limits  ·  security headers    │
 └────────────────────────────────────┬────────────────────────────────────────┘
                                      ▼
 ┌──────────────────────── Fastify server (eink-server) ───────────────────────┐
 │  pages, schedule, board, sources, calendar, weather, connectors, OTA        │
 │  render-core → .eif frames  ·  SQLite  ·  QuickJS sandbox                   │
 └────────────────────────────────────┬────────────────────────────────────────┘
                     device token, HTTPS (sync, frame, long-poll, voice, OTA)
                                      ▼
                     reTerminal E1002 (inkhub firmware, PlatformIO)
```

Monorepo (pnpm workspaces):

| Path | What |
|---|---|
| `packages/protocol` | zod schemas shared by everything: device API, scene model, `.eif`, palette, sounds, schedule |
| `packages/render-core` | scene rendering, text layout, widgets and components, dithering, `.eif` encoder, golden tests, page templates |
| `apps/server` | Fastify server: login, device API, web API, ext API, SQLite, services (calendar, weather, sources, voice, savings, connectors, OTA) |
| `apps/web` | React web app and PWA, page editor |
| `firmware` | ESP32-S3 firmware (PlatformIO, Arduino-ESP32 via pioarduino), F0 hardware test firmware |
| `tools/device-sim` | device simulator |
| `tools/font-gen`, `tools/weather-icons` | generators for firmware bitmap fonts and recolored weather icons |
| `integrations` | Hermes agent plugin `/eink`, `push_steps.py`, installer |
| `docs` | protocol, ext API, deployment, hardware, Google Calendar, licenses, web design spec |

Docs: [`docs/PROTOCOL.md`](docs/PROTOCOL.md) (device ↔ server),
[`docs/API-EXT.md`](docs/API-EXT.md) (ext API and webhooks),
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), [`docs/HARDWARE.md`](docs/HARDWARE.md),
[`docs/GOOGLE-CALENDAR.md`](docs/GOOGLE-CALENDAR.md), [`docs/F0-TEST.md`](docs/F0-TEST.md),
[`integrations/README.md`](integrations/README.md).

## Quick start (Docker Compose)

You need a Docker host and a reverse proxy or tunnel that terminates TLS with a publicly trusted
certificate (the device verifies HTTPS).

```bash
git clone https://github.com/cpusmsng/inkhub.git && cd inkhub
cp .env.example .env
# edit .env: at least SERVICE_URL, ADMIN_PASSWORD, SECRETS_KEY (openssl rand -hex 32)
mkdir -p data && sudo chown 1000:1000 data
docker compose build eink-server && docker compose build eink-nginx
docker compose up -d
curl -s http://127.0.0.1:8310/api/health
```

nginx listens on `127.0.0.1:8310`. Point your reverse proxy (Caddy, Traefik, another nginx,
a Cloudflare tunnel…) at it, open `SERVICE_URL` and log in with `ADMIN_PASSWORD`. Proxy notes,
updates and backups: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Configuration

All variables are documented in [`.env.example`](.env.example).

| Variable | Default | Purpose |
|---|---|---|
| `SERVICE_URL` | – (required) | public URL of the web app; CSRF origin, Secure cookie, OAuth redirect |
| `TZ_DISPLAY` | `Europe/Berlin` | IANA time zone for the display, rules and quiet hours |
| `AUTH_MODE` | `password` | `password` (built-in login) or `proxy` (forward-auth header) |
| `ADMIN_PASSWORD` | – | admin password, required with `AUTH_MODE=password` |
| `MEMBER_PASSWORD` | – | optional password for household members (no admin settings) |
| `AUTH_PROXY_USER_HEADER` | `Remote-User` | `proxy` mode: header with the user name |
| `AUTH_PROXY_ADMINS` | – | `proxy` mode: comma-separated admin users (empty = everyone is admin) |
| `EXT_API_TOKENS` | – | `name:token,…` for the ext API; empty = ext API off (503) |
| `WEBHOOK_SECRET` | – | HMAC secret for outgoing webhooks |
| `WEBHOOK_URL` | – | default webhook receiver (can be changed in the web app) |
| `SECRETS_KEY` | – | 64 hex characters; encrypts calendar and connector secrets |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | – | optional Google Calendar OAuth client |
| `GOOGLE_REDIRECT_URI` | `<SERVICE_URL>/api/connectors/google/callback` | override of the OAuth redirect |
| `WARNINGS_COUNTRY` | empty (off) | default MeteoAlarm country feed for weather warnings (e.g. `germany`; Europe only); changeable in the web |
| `OPENAI_API_KEY` | – | optional, transcription of voice notes |
| `STT_MODEL` | `gpt-4o-transcribe` | speech-to-text model |
| `VOICE_LANGUAGE` | `en` | default spoken language of voice notes; changeable in the web (savings voice commands are English) |
| `ALLOWED_ORIGINS` | `SERVICE_URL` | allowed origins for the CSRF check (`docker-compose.yml` sets it to `SERVICE_URL`) |

## Firmware

**Back up the stock firmware first.** Flashing replaces SenseCraft HMI. Read the whole 32 MB
flash with esptool and keep the file outside the repository; the exact commands and the way back
are in [`docs/HARDWARE.md`](docs/HARDWARE.md#back-up-the-stock-firmware-first).

Build and flash with [PlatformIO](https://platformio.org/) (the `pioarduino` platform is
downloaded automatically):

```bash
cd firmware
python -m platformio run -e app                                          # build
python -m platformio run -e app -t upload --upload-port <SERIAL_PORT>    # flash over USB (460800 baud)
python -m platformio device monitor -p <SERIAL_PORT> -b 115200           # serial log
```

On first boot the device opens a Wi-Fi access point `eink-XXXX` with a QR code on the display;
enter your Wi-Fi and the server URL, then confirm the 6-digit pairing code in the web app
("Add display"). Later updates go over the air: upload the release files in the web app
(Device → Firmware) and pick a target version. The **web flasher** in the same place can write the
merged image from Chrome or Edge over USB, without PlatformIO. Details:
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md#firmware-release-ota-and-web-flasher).

To check a new unit, the F0 test firmware (`-e f0test`) has a serial menu for colors, refresh,
sleep, sensors and buttons ([`docs/F0-TEST.md`](docs/F0-TEST.md)).

### Frame and wall mount

A 3D-printable frame for the E1002 that works as a wall mount or a desk stand is on Printables:
[Seeed reTerminal E1002 frame – wall mount & desk stand](https://www.printables.com/model/1924398-seeed-reterminal-e1002-frame-wall-mount-desk-stand).

## Development

Requirements: Node.js 22+, corepack (ships with Node), Python 3 with PlatformIO for the firmware.

```bash
corepack pnpm install
corepack pnpm -r run build          # packages are consumed from dist/, build before server tests
corepack pnpm -r test
corepack pnpm dev:server            # http://localhost:3000, settings in apps/server/dev.env
corepack pnpm --filter @inkhub/web dev   # http://localhost:5173, proxies /api to :3000
```

`apps/server/dev.env` skips the login screen (`DEV_AUTH_USER`) and accepts `dev-ext-token` on the
ext API; both are ignored in production.

No device? Use the simulator. It pairs, syncs, presses buttons and writes every frame to
`tools/device-sim/out/*.png`:

```bash
corepack pnpm sim pair --server http://localhost:3000   # then confirm the code in the web app
corepack pnpm sim sync
corepack pnpm sim press KEY0 short
corepack pnpm sim loop --usb
```

Rendering changes are checked by golden images:
`corepack pnpm --filter @inkhub/render-core golden:update`, then look at the changed PNGs before
committing. More in [`CONTRIBUTING.md`](CONTRIBUTING.md); [`CLAUDE.md`](CLAUDE.md) has the
project context and known pitfalls for contributors using Claude Code.

## Extending inkhub

inkhub is meant to be forked and extended. Typical extension points:

- **Connectors** – a new service that supplies data (like Garmin):
  `apps/server/src/services/connectors/`.
- **Components and widgets** – a new element type for the editor and the renderer:
  `packages/protocol/src/scene.ts`, `packages/render-core/src/components.ts`, the editor inspector.
- **Page templates** – a JSON file in `packages/render-core/assets/page-templates/`.
- **Custom data sources** – no code needed: any HTTP/JSON/XML API or webhook with a transform
  script; ready-made templates in `apps/server/src/services/source-templates.ts`.

Step-by-step guides are in [`CONTRIBUTING.md`](CONTRIBUTING.md). Forks and pull requests are welcome.

## Security

Run the server behind HTTPS, use strong passwords and keep `.env` out of git. Known limitations
(unsigned OTA images, open setup access point, custom sources reaching the LAN) and how to report a
vulnerability privately: [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE), together with the [disclaimer](DISCLAIMER.md): flashing custom firmware is at your
own risk and may brick the device or void its warranty, battery figures are estimates, the Garmin
connector uses unofficial endpoints, and you are responsible for the personal data you store. Read
both before using inkhub. Bundled fonts, icons and third-party libraries keep their
own licenses ([`docs/LICENSES.md`](docs/LICENSES.md)).

## Credits

- [DejaVu fonts](https://dejavu-fonts.github.io/) (Bitstream Vera / Arev license)
- [Meteocons](https://github.com/basmilius/meteocons) by Bas Milius (MIT)
- [ESP Web Tools](https://github.com/esphome/esp-web-tools) (Apache-2.0)
- [libopus](https://opus-codec.org/) via [arduino-libopus](https://github.com/pschatzmann/arduino-libopus) (BSD-3-Clause)
- [QuickJS](https://bellard.org/quickjs/) via [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten) (MIT)
- [Fastify](https://fastify.dev/) (MIT)
- [Konva](https://konvajs.org/) (MIT)
- [Skia](https://skia.org/) via [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) (BSD-3-Clause / MIT)
- [Open-Meteo](https://open-meteo.com/) weather data (CC BY 4.0) and [MeteoAlarm](https://meteoalarm.org/) warnings
- [Seeed Studio](https://www.seeedstudio.com/) for the reTerminal E1002 hardware and the open
  Seeed_GFX / SenseCraft HMI sources that documented the panel; [GxEPD2](https://github.com/ZinggJM/GxEPD2)

Not affiliated with Seeed Studio.
