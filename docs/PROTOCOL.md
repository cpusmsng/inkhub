# Device ↔ server protocol (v1)

Zod schemas: `packages/protocol/src/device.ts`, frame format: `packages/protocol/src/eif.ts`.
Implementation: `apps/server/src/routes/device.ts`, `apps/server/src/services/display.ts`.
Covered by the tests in `apps/server/src/app.test.ts` and by the simulator `tools/device-sim`.

Everything goes over HTTPS to the server URL configured on the device (normally the public
`SERVICE_URL`); there is no LAN discovery. Bodies are JSON, `User-Agent: eink-fw/<version>`.

## Authentication

`Authorization: Bearer <device_token>`. The token (32 B, base64url) is issued by the server once
during pairing; the DB stores only its SHA-256. Revoking the device in the UI invalidates the token
(the next request gets 401 → the firmware deletes the token and starts pairing).

## Pairing

1. The device generates a 6-digit code, shows it on the display and every 3 s sends
   `POST /api/device/v1/pair {mac, model:"e1002", fw, code}`.
2. While nobody has confirmed the code: `202 {status:"pending", retry_s:3}`. A request is valid for 15 min.
3. An admin enters the code in the web app (`POST /api/pairings/approve {code, name}`).
4. The device's next request: `200 {status:"paired", device_id, token}`. The request is deleted.
   Pairing the same MAC again keeps the device and its settings and replaces the token.

Limit: 40 attempts per minute per IP.

The response also carries `status` and `retry_s`, so the firmware does not have to rely on the
HTTP code alone and the server can control how often the device asks.

## Sync

`POST /api/device/v1/sync`

```json
{ "frame_etag": "a1b2c3d4e5f60718",
  "telemetry": { "battery_mv": 4128, "battery_pct": 92, "usb": true, "charging": null,
                 "temp_c": 23.8, "humidity": 39.5, "rssi": -58, "fw": "0.1.0",
                 "wake_reason": "timer", "prev_awake_ms": 3120, "failed_attempts": 0,
                 "free_heap": 300000, "free_psram": 8000000, "errors": [],
                 "battery_min_mv": 3890, "reset_reason": "deep_sleep", "boot_count": 412,
                 "brownouts": 0, "prev_min_mv": 3870, "prev_last_mv": 4110 } }
```

The fields from `battery_min_mv` on are sent by firmware 0.3.1+ (see Battery and restarts below).

`frame_etag` = what is **actually** on the display (null after the first boot). All telemetry
fields are optional. Response:

```json
{ "server_time": "2026-11-07T20:14:03.000Z", "server_epoch": 1794082443,
  "frame": { "etag": "a1b2c3d4e5f60718", "changed": true, "url": "/api/device/v1/frame/a1b2c3d4e5f60718" },
  "force_refresh": false,
  "panel": { "init": "seeed", "clean": false },
  "mode": "sleep", "next_wake_s": 1200, "min_refresh_s": 180,
  "feedback": { "beep": "none", "led": false }, "ota": null, "config_rev": 14,
  "voice_keys": ["KEY0"] }
```

- `changed` = the server wants a different frame than the device reports. Same content = same
  etag = no refresh.
- `mode: "sleep"` → deep sleep for `next_wake_s`; `"stay"` → stay online and go to `/wait`.
  The server picks the mode from the device's power setting (`auto` = by `telemetry.usb`,
  `always_online`, `battery`).
- `next_wake_s` (`DisplayService.nextWakeS`): the device interval (with rotation "on every
  wake-up", the duration of the playlist item being shown) × **battery saver** (battery below
  20 % = 2×, below 10 % = at least 7200 s), shortened to the next event: start/end of a message,
  boundary of a time rule, end of a manually selected page, next item with rotation "by time"
  (below 10 % no shortening applies). **Quiet hours** (`quietSleep`): if it is quiet time now or
  the wake-up would fall into it, the device sleeps until its end + 30 s. At most 86 400 s.
- **Quiet hours**: while they last, the server does not offer a new frame (`changed:false`,
  `etag` = the one on the display) – except for a button press, "refresh"/sound test from the
  web app and an empty display (`frame_etag` null). On USB, `/wait` holds the change until the
  end of quiet hours.
- **Sound test** (`POST /api/devices/:id/test-sound`, web app): a one-off `force_refresh` +
  `feedback.tune` at the next sync or `/wait` (which then returns immediately), even during quiet
  hours. Firmware 0.1.3 plays a tune only after showing a new frame, so the test redraws the display.
- `panel.init` (`seeed`|`short`): the panel init sequence; the firmware (0.1.1+) stores it in NVS
  and uses it from the next refresh. `panel.clean`: clean the panel to white before drawing (one
  more full refresh, ~23 s). The server sends it on refresh (button, web app, ext API) when the
  device has `cleanOnRefresh` enabled. Both are there to fight ghosting.
- `feedback.tune` (`[[hz, ms], …]`, max. 32 tones and 5 s, `hz` 0 = pause): tune for new
  information (first display of a message or a new board note); firmware 0.1.3+ plays it after
  drawing. Jingles and quiet hours are handled by the server (`packages/protocol/src/sound.ts`), so
  a new jingle needs no new firmware. `feedback.beep` (`none`|`short`|`double`) is the fallback
  for 0.1.2. In a response to a button press the firmware ignores both, the press already beeped.
- `voice_keys` (0.3.0+): buttons whose long press records a voice note (action `voice` in the
  mapping). The firmware stores them in NVS, because on a wake-up by button it decides before
  connecting to Wi-Fi. Until a sync arrives, `KEY0` applies.
- `server_epoch` (unix s) is included so the firmware does not have to parse an ISO date when
  setting its clock.

## Frame

`GET /api/device/v1/frame/{etag}` → `application/octet-stream`, `ETag: "<etag>"`,
`If-None-Match` → 304. The `.eif` format:

```
offset  type     meaning
0       char[4]  "EIF1"
4       u16      width (800)
6       u16      height (480)
8       u8       format: 1 = 4 bpp native codes, 2 px/byte, left pixel in the high nibble
9       u8       compression: 0 = none, 1 = zlib (with header, tinfl TINFL_FLAG_PARSE_ZLIB_HEADER)
10      u16      reserved (0)
12      u32      size of the unpacked data (192 000)
16      u32      payload size
20      u32      CRC-32 (IEEE, as zlib) of the unpacked data
24      u8[8]    etag = first 8 B of the SHA-256 of the unpacked data
32      …        payload
```

Little-endian. Native codes: black 0, white 1, yellow 2, red 3, blue 5, green 6
(docs/HARDWARE.md). Typical size after zlib: 3–30 kB (photos more).

## Buttons

`POST /api/device/v1/event {type:"button", key:"KEY0|KEY1|KEY2", press:"short|long|double",
frame_etag, telemetry}` → response like sync, `feedback` with a beep.

Default mapping (changed on the device page in the web app):

| Button | short press | long press | double press |
|---|---|---|---|
| KEY2 left | previous page | – | – |
| KEY1 middle | next page | back to playlist | – |
| KEY0 right, green | **refresh** | voice note (push-to-talk, 0.3.0+) | mark the board as done |

Refresh returns `force_refresh: true` and `changed: true` even with the same etag, and the
firmware redraws the panel (the server also renders the page with fresh data).

Actions (`packages/protocol/src/schedule.ts`): `next`, `prev`, `refresh`, `playlist` (start of the
playlist, rules apply again), `ack`, `none`, `page` (a specific page; outside the playlist for an
hour), `webhook` (event `eink.button` with a tag), `voice` (long press only; firmware 0.3.0 does
not send an event, it records – see Voice note).
Paging through pages while a rule is active pauses the rule until the end of its window.

A button press bypasses `min_refresh_s` (a human asked for the change).

What is on the display: the active **full-screen message** (newest) → the **board** while it
has something on it (`boardFirst`) → a **manually selected page** (button/web app, for an hour) →
a **rule by day and time** (first matching in order) → the **playlist** (without the Board page)
→ placeholder page. The `ack` action marks the board and active messages as done and sends the
`eink.ack` webhook.

Playlist: `[{pageId, durationS}]`, rotation `manual` (buttons only), `wake` (every wake-up by
timer = next page; on USB like `time`) or `time` (after the item's duration, default = the device
interval). Rules: days (1 = Monday), from–to in `TZ_DISPLAY`, a window across midnight belongs
to the day it starts, `from == to` = the whole day.
When the device reports the etag of a board or message frame, the server records `shown_at`
(delivery state "Shown at HH:MM").

## Voice note (0.3.0+)

Long press of a button from `voice_keys` (green by default): after the long-press threshold
(1 s) the firmware beeps, turns on the LED and records while the button is held (the release must
last 50 ms), at most 60 s (then a long beep). End = two beeps; shorter than 0.5 s = a low tone and
nothing is sent. The panel is not redrawn while recording (a refresh takes ~20 s).

- Microphone: PDM, CLK GPIO42, DATA GPIO41, power GPIO38 HIGH only while recording
  (`ESP_I2S`, `I2S_MODE_PDM_RX`, 16 kHz mono 16 bit). The first 100 ms are dropped.
- Processing: DC blocker + AGC (gain 1–16×, target peak ~-6 dBFS, gain grows only above the
  noise floor), `firmware/lib/voicecore/voice_logic.*`.
- Encoding on the device: libopus 1.3.1 (fixed-point, `pschatzmann/arduino-libopus`),
  20 ms frames, VOIP, wideband, VBR 24 kb/s, complexity 5 → Ogg Opus (RFC 7845, `OpusHead`
  pre-skip 312, ~1 s pages). PCM goes to PSRAM first (62 s), the encoder runs in a second task
  and finishes after release.
- On battery: the button wakes the device, recording happens before Wi-Fi, then upload and a
  normal sync (`wake_reason: button`). On USB the button task records and the long-poll keeps running.

`POST /api/device/v1/voice` (device token), `Content-Type: audio/ogg`, body = the whole Ogg Opus
file, at most 2 MB (`VOICE_MAX_BYTES`). The token is checked before the body is read. The server
checks that the body consists of complete Ogg pages with `OpusHead` and computes the duration
from the granule position (0.5–65 s). Limit: 20 recordings per 10 min per device.

```json
201 { "id": 12, "status": "done", "duration_ms": 4200, "text": "Buy milk." }
```

`status`: `done` (transcript ready and on the board), `pending` (transcription takes longer than
20 s, it finishes in the background), `error` (OpenAI failed even after retries; can be retried
from the web app), `no_key` (the server has no `OPENAI_API_KEY`, the recording is stored). Errors:
401 token, 400 invalid/short/long Ogg, 413 above 2 MB, 415 other type, 429 limit. On a network
error or 5xx the firmware tries once more after 2 s, then three low beeps (the recording is lost).

The server waits for the transcript at most 20 s, so the sync right after recording already shows
the note on the board (sender "Voice") and plays the new-information sound. Transcription: OpenAI
`POST /v1/audio/transcriptions` (multipart, `model` = `STT_MODEL` or `gpt-4o-transcribe`,
`language` = `VOICE_LANGUAGE`, default `en`), timeout 60 s, 3 attempts (2 s, 8 s) on network
errors, 429 and 5xx. Text above 600 characters is shortened on the board. An empty transcript
(silence) adds no note. Unfinished transcriptions are completed after a server restart. Web app:
`GET /api/voice`, `GET /api/voice/:id/audio.ogg` (Range), `POST /api/voice/:id/transcribe`,
`DELETE /api/voice/:id` (any logged-in user, like the board).

## Battery and restarts (firmware 0.3.1+)

For diagnosing sudden shutdowns. On every boot the firmware reads `esp_reset_reason()` and
measures the battery: the **resting voltage** right after boot (before Wi-Fi and the panel) and the
**minimum under load** (a background task, a batch of 8 ADC reads every 20 ms, minimum of the
moving average of 3 batches; it catches Wi-Fi connect, TLS, download and the ~23 s panel refresh).

Telemetry (sync, button event and OTA):

| Field | Meaning |
|---|---|
| `battery_mv` | resting voltage at boot (first report of a session), then current (USB mode) |
| `battery_pct` | % estimate from `battery_mv` |
| `battery_min_mv` | minimum under load since the last accepted report |
| `reset_reason` | why it booted: `deep_sleep` (normal wake-up), `power_on`, `brownout`, `power_glitch`, `software` (OTA, setup, 401), `panic`, `int_wdt`, `task_wdt`, `wdt`, `cpu_lockup`, `external`, `usb`, … `unknown` |
| `boot_count` | number of boots including wake-ups (NVS, survives power loss) |
| `brownouts` | number of brownout resets since 0.3.1 was installed (NVS) |
| `prev_min_mv`, `prev_last_mv` | minimum and last voltage of the **previous session** (including its refresh), only in the first report after boot |
| `reset` | reset report (below), on every boot except `deep_sleep`, until the server accepts it |

```json
"reset": { "reason": "brownout", "boot_count": 413, "source": "rtc", "usb": false, "rest_mv": 3880,
           "prev_state": "awake", "prev_phase": "refresh", "prev_rest_mv": 3900,
           "prev_min_mv": 3150, "prev_last_mv": 3700, "prev_uptime_ms": 14200,
           "prev_at": 1794168000, "prev_refresh_at": 1794167990 }
```

- `prev_state`: `awake` = power disappeared while awake ("asleep" was not recorded), `asleep` =
  the previous session went to sleep properly, `unknown` = nothing stored (first boot of 0.3.1).
  `prev_phase`: what the device was doing (`boot`, `wifi`, `net`, `refresh`, `voice`, `idle`, `sleep`).
- `source`: `rtc` = record from RTC memory (`RTC_NOINIT`, survives deep sleep, software reset,
  panic, watchdog and, depending on how deep the voltage dropped, a brownout), `nvs` = RTC was
  invalid after power loss, the data comes from the summary in NVS (written at boot and before
  sleep, so without the minimum of the last session), `none` = nothing.
- `prev_at`, `prev_refresh_at`: unix s, last known time and last panel refresh of the previous
  session (the clock is set from `server_epoch`; unknown after power loss until the first sync).
- NVS (`diag/st`, `diag/rep`): 2 writes per wake-up (boot, sleep); at 72 wake-ups a day this is
  far from the flash wear limit (NVS rotates pages of the 20 kB partition).

Server (`apps/server/src/services/battery.ts`): writes `reset` once per `boot_count` to
`device_events` (`kind: reset`); for firmware < 0.3.1 it treats `wake_reason: power_on` as a reset
without a reason (`legacy`; migration 10 also back-filled them from telemetry history). After each
telemetry report it runs a 7-day analysis (thresholds in `apps/server/src/services/battery.ts`),
stores the summary in `devices.battery_health` (ext API `/status` → `battery_health`) and on
"probably worn out" sends the `device.battery_warning` webhook, at most once per 24 h.

Web app (any logged-in user): `GET /api/devices/:id/battery?days=30` (chart points: average resting
and minimum load voltage on battery per interval, the last 50 restarts with a description, the
analysis, thresholds) and `GET /api/devices/:id/telemetry.csv?days=90` (raw telemetry, UTF-8 with BOM).

## Long-poll (USB)

`GET /api/device/v1/wait?etag=<on display>[&max_s=50]` → response like sync. It returns right away
when a different frame is available and `min_refresh_s` has passed since the last refresh;
otherwise after `max_s` at the latest (max 50 s, so it stays below the 100 s timeout of proxies such
as Cloudflare). If the change waits for `min_refresh_s`, the response has `changed:false` and the
etag of the shown frame → the device asks again.
The server treats `etag` in `/wait` as confirmation of what is on the display (delivery state).

## OTA (firmware 0.2.0+)

`ota: {version, url, size, sha256}` in the sync response when the device (`telemetry.fw`) runs a
different version than the target (global, or per device on the device page; `none` = never). On
battery only above `otaMinBattery` % (default 40), on USB always. After a failure the same version
is offered again after an hour at the earliest, after 3 failures not at all until an admin selects
the target again.

- `GET /api/device/v1/fw/{version}.bin` (`/fw/{version}.bin` under the device API prefix, so behind
  the same nginx block and proxy rules) – device token only.
- The firmware downloads over HTTPS with `esp_crt_bundle` straight into the other slot
  (`app0`/`app1`), checks size and SHA-256, `esp_ota_end` verifies the image, switches the boot
  partition and restarts. `url` must be relative (own server only).
- **Verification and rollback:** `verifyRollbackLater()` returns true, so Arduino does not mark the
  new version valid right away. It is marked only after a successful sync and frame display (within
  the same boot up to 3 more attempts after 20 s). The pioarduino bootloader has
  `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`: an unconfirmed version is rolled back at the next boot
  (including a wake-up from deep sleep). Fallback for a bootloader without rollback: a boot counter
  in NVS (`ota/boots`, at most 3).
- Result: `POST /api/device/v1/event {type:"ota", status:"ok"|"failed"|"rolled_back", version,
  error, frame_etag, telemetry}` → response like sync. `rolled_back` is sent by the old version after
  the rollback (NVS still has `ota/ver` of another version). The report stays in NVS until the server
  accepts it. The server writes `device_events` (`kind: ota`) and sends the `device.ota` webhook.
- The partition table (`firmware/partitions_32mb.csv`) has `otadata` and two 4 MB slots. Firmware
  0.1.x cannot do OTA: from there, flash 0.3.0 or newer once over USB.

Web flasher: `GET /api/flasher/manifest.json` (admin, ESP Web Tools) points to the merged image
`/api/flasher/{version}.merged.bin` from address 0 (bootloader + partitions + boot_app0 + app).
It erases NVS (Wi-Fi, token) → the device pairs again. Steps in `docs/DEPLOYMENT.md`.
