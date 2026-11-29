# Deployment

Two containers (`docker-compose.yml`): `eink-server` (Fastify, SQLite in `./data`) and
`eink-nginx` (the built web app, proxies `/api` to the server) on `127.0.0.1:8310`. Put a
TLS-terminating reverse proxy or tunnel in front of nginx and point `SERVICE_URL` at it.
Any Docker host works (a Linux server, a home server or a NAS); the server needs about 400 MB of
RAM, nginx much less.

## First start

```bash
git clone https://github.com/cpusmsng/inkhub.git inkhub && cd inkhub
cp .env.example .env && nano .env     # see below
mkdir -p data && sudo chown 1000:1000 data   # the server runs as uid 1000 (node)
docker compose build eink-server && docker compose build eink-nginx
docker compose up -d
```

Building the images one after the other keeps memory usage low on small hosts.

`.env` (all variables are documented in `.env.example`):

| Variable | Value |
|---|---|
| `SERVICE_URL` | public URL of the web app, e.g. `https://inkhub.example.com` (CSRF origin check, Secure cookie, OAuth redirect) |
| `TZ_DISPLAY` | IANA time zone of the display, default `Europe/Berlin` |
| `AUTH_MODE` | `password` (default, built-in login) or `proxy` (forward auth of your reverse proxy) |
| `ADMIN_PASSWORD` | required with `AUTH_MODE=password`, the server refuses to start without it |
| `MEMBER_PASSWORD` | optional: household members without admin settings |
| `AUTH_PROXY_USER_HEADER`, `AUTH_PROXY_ADMINS` | `AUTH_MODE=proxy` only: user header (default `Remote-User`) and admin user names (empty = everyone is admin) |
| `EXT_API_TOKENS` | `name:token,…` Bearer tokens for the ext API (Hermes, scripts); without it the ext API answers 503 |
| `WEBHOOK_SECRET` | `openssl rand -hex 32`; the same value goes to the receiver (Hermes subscription) |
| `WEBHOOK_URL` | where outgoing webhooks go (can also be changed in the web app) |
| `SECRETS_KEY` | `openssl rand -hex 32`, encrypts calendar and connector secrets in the DB |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | optional: Google Calendar OAuth (`docs/GOOGLE-CALENDAR.md`) |
| `WARNINGS_COUNTRY` | optional: default MeteoAlarm country feed for weather warnings, e.g. `germany` (default empty = off, Europe only); admins can change it in the web |
| `OPENAI_API_KEY` | optional: transcription of voice notes; without it recordings are only stored and transcribed once the key is set |
| `STT_MODEL` | optional, default `gpt-4o-transcribe` |
| `VOICE_LANGUAGE` | optional, default spoken language of voice notes, `en`; admins can change it in the web |

**Proxy mode:** the server trusts the user header as is. Make sure the server and nginx are
reachable only through your forward-auth proxy, and that the proxy overwrites the header on
every request (a client must never be able to send its own `Remote-User`).

Check:

```bash
curl -s http://127.0.0.1:8310/api/health                          # {"status":"ok",…}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8310/api/me  # 401 without login
curl -s -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer wrong' \
  http://127.0.0.1:8310/api/ext/v1/status                         # 401
```

## Reverse proxy in front of nginx

- Terminate TLS there and forward to `127.0.0.1:8310`. The devices talk HTTPS to `SERVICE_URL`
  and verify the certificate against the standard CA bundle, so use a publicly trusted certificate
  (e.g. Let's Encrypt).
- The bundled `nginx.conf` takes the client IP from `CF-Connecting-IP` (Cloudflare tunnel). With
  another proxy, change `real_ip_header` / `set_real_ip_from` there, otherwise rate limits see the
  proxy's IP for every client.
- Allow request timeouts of at least 60 s: the device long-poll `/api/device/v1/wait` holds for up
  to 50 s.
- Do not put a browser challenge (bot protection, captcha, SSO login page) or a cache in front of
  `/api/device/*`, `/api/ext/*` and `/api/hook/*`: the ESP32, Hermes and webhook senders have no
  browser. With Cloudflare this means a WAF skip rule for Bot Fight Mode and a cache bypass rule on
  those paths; its proxy timeout is 100 s, which is why the long-poll stops at 50 s.
- Uploads: nginx allows 21 MB on `/api/*` (photos) and 30 MB on `/api/ext/*`; give your proxy at
  least the same body size limit.

## Voice notes

Recordings (Ogg Opus, max. 2 MB / 65 s) are in `data/voice/<id>.ogg`, transcript and state in the DB
(`voice_notes`). nginx has its own block for `POST /api/device/v1/voice` with a 2 MB limit (the rest
of the device API 64 kB). Transcription errors:

```bash
docker logs eink-server 2>&1 | grep -i 'voice'
```

## Update

```bash
git pull --ff-only
docker compose build eink-server && docker compose build eink-nginx
docker compose up -d
```

Database migrations run automatically at start.

## Backup

Everything the server keeps is in `./data` (SQLite database, images, voice recordings, uploaded
firmware). Back up that directory together with `.env` (without `SECRETS_KEY` the stored calendar
and connector secrets cannot be decrypted). For a consistent copy of the database, stop the
server first or use `sqlite3 data/inkhub.db ".backup /path/to/inkhub-backup.db"`.

## Firmware: release, OTA and web flasher

On a development machine with PlatformIO:

```bash
# 1. bump FW_VERSION in firmware/src/app/version.h (OTA compares versions)
pwsh -File firmware/tools/build-release.ps1      # PowerShell 7 on Linux/macOS, powershell on Windows
# → firmware/release/<version>/eink-<version>.bin and eink-merged-<version>.bin + SHA-256
```

Without PowerShell: `cd firmware && python -m platformio run -e app`; the OTA image is
`.pio/build/app/firmware.bin` and the merged image `.pio/build/app/firmware.factory.bin`.
PlatformIO (pioarduino) builds the merged image on every build (`esptool merge-bin`: bootloader
0x0, partitions 0x8000, boot_app0 0xe000, app 0x10000, flash header from `platformio.ini`). If it
is missing, the release script merges it itself with esptool.

In the web app (admin): **Device → Firmware → Versions, .bin upload and web flasher**

1. upload `eink-<version>.bin` as "firmware.bin (OTA)" – the server checks 0xE9 at the start and
   the version in the binary (`eink-fw/<version>`), stores the file in `DATA_DIR/firmware/` and
   computes the SHA-256,
2. optionally upload `eink-merged-<version>.bin` for the same version (web flasher),
3. select the version as the **target** (for all devices) or per device.

The device gets the offer at the next sync (on battery only above the configured %), downloads,
verifies, restarts and confirms the version after the first successful sync; otherwise it rolls
back to the previous one and reports `rolled_back`. The state is in the table below the firmware.

**Web flasher** (USB cable, Chrome or Edge on a computer): "Prepare flasher" loads ESP Web Tools
(bundled with the web app) and writes the merged image. It erases Wi-Fi and the token – the device
starts setup and pairing again (settings on the server stay, the MAC is the same).
**Back up the stock firmware before the first flash** (`docs/HARDWARE.md`). A normal PlatformIO
upload does not erase NVS:

```bash
cd firmware && python -m platformio run -e app -t upload --upload-port <SERIAL_PORT>
```

Flashing is an irreversible step – the person who owns the device does it.

## Local development

```bash
corepack pnpm install
corepack pnpm -r run build          # protocol and render-core for the server
corepack pnpm dev:server            # http://localhost:3000, login skipped via DEV_AUTH_USER (apps/server/dev.env)
corepack pnpm --filter @inkhub/web dev  # http://localhost:5173, /api proxied to :3000
corepack pnpm sim pair --server http://localhost:3000 --code 123456
```

A second copy next to a running one (another worktree): server with `PORT=3310`,
`DATA_DIR=./data-2`, web app with `EINK_API_URL=http://localhost:3310` and `EINK_WEB_PORT=5310`
(`apps/web/vite.config.ts`).

Ext API locally: add `DEV_EXT_TOKEN=<anything>` to `apps/server/dev.env` (ignored in production)
and call it with `Authorization: Bearer <anything>`.
