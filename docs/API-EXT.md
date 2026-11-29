# Ext API for Hermes and other machines (v1)

Base: `<SERVICE_URL>/api/ext/v1`. Bodies are JSON (UTF-8), except for image upload.
Actions without a body (`/refresh`, `/board/{id}/archive`, `/only`, `/clear`, `/messages/{id}/cancel`)
accept an empty body with any `Content-Type` (Python `urllib` adds
`application/x-www-form-urlencoded` to an empty POST by itself); a non-empty form returns `415`.
Implementation: `apps/server/src/routes/ext.ts`, schemas `packages/protocol/src/ext.ts`.

## Authentication

```
Authorization: Bearer <token>
```

Tokens are configured on the server in `EXT_API_TOKENS=name:token,name2:token2` (generate each
with `openssl rand -hex 32`, at least 16 characters). Every token can read and write; the server
compares SHA-256 digests in constant time. Remove a token from the list and restart to revoke it.

| Response | When |
|---|---|
| `401 {"error": …}` | the token is missing or invalid |
| `429 {"error": …}` | rate limit (120/min per token) or too many invalid tokens from one IP (10/min) |
| `503 {"error": …}` | the ext API is not configured (`EXT_API_TOKENS` is empty) |

The author of writes is `sender` from the body, otherwise `Hermes`; the audit log gets `token:<name>`.

## Idempotency

Every `POST` may carry `Idempotency-Key: <any string up to 200 characters>`. The same key
from the same token within 24 h returns the stored response (same status and body) and does
nothing again. A client that retries should send the same key.

## `display_eta`

When the change shows up on the display. Every write that changes the picture returns it:

```json
{ "immediate": true, "at": null, "text": "on USB, showing now" }
{ "immediate": false, "at": "2026-11-08T20:34:00.000Z", "text": "device is asleep, it will show around 21:34" }
```

`text` is in English and can be passed straight to the user. The time is in `TZ_DISPLAY`.
With several devices the nearest one is used. Add ~25 s for the panel refresh.

## Board

The board is a list of short notes (max. 6 active; the oldest above the limit are marked as
done automatically). The display shows it while it has something on it (it takes precedence
over the playlist, not over a full-screen message). A double press of the green button marks
it all as done and sends the `eink.ack` webhook.

Note:

```json
{ "id": 22, "text": "Buy milk", "sender": "Alex", "title": null,
  "created_at": "2026-11-08T11:02:03.000Z", "shown_at": null, "archived_at": null }
```

`shown_at` = when the display actually drew it (the device reports the etag of the shown frame).

| Method | Path | Scope | Body / parameters | Response |
|---|---|---|---|---|
| `GET` | `/board` | read | – | `{count, messages:[note…]}` oldest first |
| `GET` | `/board/history` | read | `?limit=20` (1–200) | `{messages:[note…]}` newest first, including done |
| `POST` | `/board` | write | `{text, sender?, title?, sound?}`; text 1–600 characters, sender ≤ 40 | `201 {message, display_eta}` |
| `POST` | `/board/{id}/archive` | write | – | `{archived:1, messages:[note], display_eta}`; `404` when it does not exist or is already done |
| `POST` | `/board/{id}/only` | write | – | `{archived:n, kept:id, messages:[done…], display_eta}`; `404` as above |
| `POST` | `/board/clear` | write | – | `{archived:n, messages:[done…], display_eta}` |

`archive`, `only` and `clear` send the `eink.ack` webhook with the notes marked as done (if any).

## Full-screen messages and images

A message temporarily takes over the display (before the board and the playlist). Then the
display goes back. The newest active message wins.

Message:

```json
{ "id": "m_8f3a…", "kind": "text|image|page", "title": "Dinner is ready",
  "author": "Alex", "created_at": "…", "starts_at": "…", "ends_at": "…|null",
  "until_ack": false, "status": "sent|waiting|shown|acked|expired|canceled",
  "shown_at": "…|null", "acked_at": "…|null", "preview_url": "/api/ext/v1/messages/m_8f3a…/preview.png" }
```

States: `sent` = not started yet (`starts_at` in the future), `waiting` = waiting for the device,
`shown` = the display drew it, `acked` = marked as done with the green button, `expired` = timed
out, `canceled` = canceled.

**Duration** (the same for text, image and page):

| Field | Meaning |
|---|---|
| `duration_min` | 1–1440 minutes from the start |
| `until` | `"evening"` = until 21:00 (if it is already past 20:00, then +1 h), `"ack"` = until someone double-presses the green button, `"manual"` = until someone cancels it |
| nothing | 60 min for text, page and image |

`starts_at` (ISO) = schedule for later, otherwise now.

## Sound

When the display shows a new message or a new board note for the first time, it plays a
jingle (firmware 0.1.3+). Field `sound` on `/board`, `/show` and `/images`:

| Value | Sound |
|---|---|
| nothing | per device setting (web app → device → "Sound for new information") |
| `none` | silent |
| `ding` | Ding |
| `dingdong` | Doorbell (ding-dong) |
| `chime` | Rising tones |
| `notify` | Double beep |
| `melody` | Melody |
| `bubble` | Bubble |
| `fanfare` | Fanfare |
| `alert` | Urgent |

During the device's quiet hours (default 22:00–07:00) it is always silent. The old `beep: true`
means `notify` when the device would otherwise be silent. Tunes are in `packages/protocol/src/sound.ts`.

| Method | Path | Scope | Body | Response |
|---|---|---|---|---|
| `POST` | `/show` | write | `{text, template?, color?, background?, align?, size?, duration_min?, until?, starts_at?, beep?}` | `201 {message, display_eta}` |
| `POST` | `/show` | write | `{page: "<id or name>", duration_min?, until?, starts_at?}` | `201 {message, display_eta}`; `404` unknown page |
| `POST` | `/images` | write | multipart `file` + fields below, or JSON `{url}` / `{base64}` + fields | `201 {id, message, preview_url, display_eta}` |
| `GET` | `/images/{id}/preview.png` | read | – | PNG exactly as on the display (perceived palette) |
| `GET` | `/messages` | read | `?limit=20` | `{messages:[message…]}` newest first |
| `GET` | `/messages/{id}/preview.png` | read | – | PNG as on the display |
| `POST` | `/messages/{id}/cancel` | write | – | `{message, display_eta}`; also cancels a shown one (the display goes back) |

Message text (`/show` with `text`): 1–600 characters. `template`: `plain` (default), `important`
(red band), `notice` (yellow), `reminder` (with an alarm clock icon). `color` / `background`:
`black|white|yellow|red|blue|green`. `align`: `left|center` (default `center`). `size`:
`"auto"` (default, the largest font that fits, 18–120 px) or a number in px.

Image (`/images`): JPEG, PNG, WebP or GIF (first frame), max. 20 MB. With JSON `{url}` the server
downloads it (`https` only, max. 20 MB, 15 s). Fields: `fit` = `cover` (default, fills and crops) or
`contain` (whole image, white margins), `dither` = `floyd-steinberg` (default) | `atkinson` |
`jarvis` | `bayer8` | `none`, `caption` = caption at the bottom of the display (max. 120 characters),
plus duration as above. EXIF orientation is applied.

## Other

| Method | Path | Scope | Body | Response |
|---|---|---|---|---|
| `GET` | `/status` | read | – | status (below) |
| `GET` | `/pages` | read | – | `{pages:[{id, name}]}` published |
| `POST` | `/refresh` | write | – | `{display_eta}`; refreshes (and cleans) the display at the next contact |
| `POST` | `/steps` | write | `{people:[{name, steps, goal?}]}` max. 6. People supplied by the Garmin connector (including kids from Garmin Jr.; name compared ignoring accents and case) are skipped by the server | `{stored, skipped, people}` |
| `GET` | `/steps` | read | – | `{updated_at, people}` |
| `POST` | `/savings` | write | `{kid, amount, note?, kind?}` – kids' savings: `kid` = name (accents ignored) or id, `amount` in € (negative = withdrawal), `kind` `deposit`/`withdraw`/`bonus`/`goal`, or `set` = new piggy bank balance (`amount` = balance; the adjustment does not count towards levels or badges, the response also has `diff`) | `{kid, balance, unlocked[], display_eta}` (201); 404 = no such kid, 400 = withdrawal above the balance |
| `GET` | `/savings` | read | – | `{kids:[{id, name, balance, goal, level, streak_weeks, badges}]}` |
| `POST` | `/push/{key}` | write | any JSON up to 256 kB | `{stored:true, key}` (Push data source); a data change refreshes the pages that use it right away |

`/status`:

```json
{ "devices": [ { "id": "…", "name": "kitchen", "online": true, "usb": false,
                 "battery_pct": 92, "battery_mv": 4128, "temp_c": 23.8, "humidity": 40.1,
                 "last_seen_at": "…", "next_wake_at": "…", "shown_at": "…",
                 "showing": { "kind": "board|message|page|placeholder", "title": "Board" },
                 "up_to_date": true, "firmware": "0.3.1",
                 "display_eta": { … },
                 "battery_health": { "level": "ok|watch|bad|unknown",
                                     "verdict": "The battery looks fine (…).", "updated_at": "…" } } ],
  "board": { "count": 2 },
  "message": { …active message… } | null }
```

`showing` is what belongs on the display; `up_to_date` says whether the display already shows it
(confirmed the frame), otherwise the change shows up according to `display_eta`. `firmware` = the
version reported by the device. `online` = the device checked in on time (a sleeping one at most
10 min after `next_wake_at`, on USB within the last 2 min). `battery_health` (firmware 0.3.1+,
otherwise `null`) = summary of the battery and restart analysis over 7 days, `verdict` is an
English sentence (thresholds in `apps/server/src/services/battery.ts`, details in the web app on
the device page → Battery and restarts).

## Incoming webhooks (custom data sources)

For systems without an ext API token (sensors, Home Assistant, IFTTT, scripts). An admin creates
a source of type **Webhook** in Data sources and gets its URL and source token. Outside
`/api/ext/v1`, no login.

```
POST /api/hook/<id>
Authorization: Bearer <source token>        # or ?token=<source token>
Content-Type: application/json              # or application/x-www-form-urlencoded
```

| Response | When |
|---|---|
| `200 {ok:true}` | data stored (on change, pages using the source are refreshed) |
| `401` | the token is missing or wrong |
| `404` | the source does not exist (or is not a webhook) |
| `413` | body above 256 kB |
| `422 {ok:false, error}` | the transform script failed, the old data stays |
| `429` | more than 60 requests per minute per source and IP (nginx: 2/s, burst 20) |

The body goes through the source's optional transform script (`function transform(response, ctx)`,
where `response.body` is the received body and `ctx.previous` the previous data) and the result is
available on pages under the source name, e.g. `{{ outside.temperature }}`. A token in the header is
safer (`?token=` is visible to every proxy; the server and nginx leave it out of their logs).
"Generate a new token" invalidates the old one immediately.

```bash
curl -X POST 'https://inkhub.example.com/api/hook/src_0123456789ab' \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"temperature": 21.5}'
```

## Outgoing webhooks

The server sends a `POST` to the URL from the settings (admin, web app → Data sources → Hermes),
for Hermes e.g. `http://hermes.example.com:8644/webhooks/eink`. JSON body, headers:

```
X-Eink-Event: eink.ack
X-Eink-Delivery: <uuid>
X-Eink-Signature: sha256=<hex HMAC-SHA256(WEBHOOK_SECRET, body)>
X-Webhook-Timestamp: <unix s>
X-Webhook-Signature-V2: <hex HMAC-SHA256(WEBHOOK_SECRET, "<timestamp>.<body>")>
```

The first signature is the original inkhub one; the second is what the Hermes webhook adapter
verifies. On failure (network, 5xx) the server retries: 1, 5, 15, 60 min, then gives up. A
failure never delays the device.

| `event` | When | Extra body |
|---|---|---|
| `eink.ack` | the board was marked as done (button, web app, ext API) | `count`, `messages:[{id, sender, text, created_at}]`, `by` (`button`, e-mail or token name) |
| `device.battery_low` | the battery dropped below 20 % (again only after charging above 30 %) | `device:{id, name}`, `battery_pct`, `battery_mv` |
| `device.offline` | the device did not check in on time (see `online`) | `device`, `last_seen_at` |
| `device.online` | it checked in again after `device.offline` | `device`, `offline_since` |
| `eink.button` | a button with the action "Custom webhook" (mapping on the device page) | `device`, `key` (`KEY0`…), `press` (`short`/`long`/`double`), `tag` |
| `device.ota` | result of a firmware update | `device`, `status` (`ok`/`failed`/`rolled_back`), `version`, `error`, `fw` |
| `connector.reauth` | a connector (so far Garmin) lost its login; log in again in the web app (Data sources → Connectors) | `connector` (`garmin`), `text` |
| `device.battery_warning` | the battery and restart analysis says "probably worn out" (brownout, shutdown while awake, large drop under load…), at most once per 24 h | `device`, `level` (`bad`), `reason` (English sentence), `reasons` (all reasons), `battery_mv`, `battery_min_mv`, `battery_pct`, `brownouts` |

Every body has `event`, `event_type` (the same; Hermes filters by it) and `at` (ISO with time
zone). `eink.ack` has the shape `{event, count, at, messages[]}`.

## Examples

```bash
T=<token>
curl -s -H "Authorization: Bearer $T" https://inkhub.example.com/api/ext/v1/status
curl -s -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" -d '{"text":"Buy milk","sender":"Alex"}' \
  https://inkhub.example.com/api/ext/v1/board
curl -s -H "Authorization: Bearer $T" -F file=@photo.jpg -F caption='From our trip' -F until=evening \
  https://inkhub.example.com/api/ext/v1/images
```
