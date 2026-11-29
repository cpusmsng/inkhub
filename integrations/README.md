# integrations — Hermes ↔ inkhub server

Everything that runs on the **Hermes** side (the AI agent, container `hermes`) and talks to the
inkhub server through the ext API (`https://inkhub.example.com/api/ext/v1`, contract
`docs/API-EXT.md`).

| File | What it is | Where it goes |
|---|---|---|
| `hermes-plugin/eink/` | Telegram command `/eink`, photos with the caption `/eink`, LLM tools (v3.0.0) | `$HERMES_HOME/plugins/eink/` in the container |
| `scripts/push_steps.py` | steps from Garmin → `POST /steps` (optional, the server has its own Garmin connector) | `$HERMES_HOME/scripts/push_steps.py` |
| `install.sh` | backup + copy of both + `EINK_TOKEN` check + gateway restart | run from a clone of the repo on the Hermes host |

`HERMES_HOME` is the Hermes data directory inside the container (`install.sh` reads it from
the container environment, or pass `--hermes-home DIR`). Details about the commands and tools:
[`hermes-plugin/eink/README.md`](hermes-plugin/eink/README.md).

## Deployment step by step

Prerequisite: the inkhub server runs at `https://inkhub.example.com` (your own address).

**1. Token.** Generate one (`openssl rand -hex 32`) and add it to the inkhub server `.env`:
`EXT_API_TOKENS=hermes:<token>` (every token can read and write), then restart the server.

**2. `EINK_BASE` and `EINK_TOKEN` into `$HERMES_HOME/.env`** in the Hermes container (the same
file the plugin reads `TELEGRAM_BOT_TOKEN` from):

```bash
docker exec -it hermes sh -c 'printf "\nEINK_BASE=https://inkhub.example.com\nEINK_TOKEN=%s\n" "<token>" >> "$HERMES_HOME/.env"'
docker exec hermes sh -c 'grep -cE "^EINK_(BASE|TOKEN)=" "$HERMES_HOME/.env"'    # should print 2
```

**`$HERMES_HOME/.env` wins over the container environment** (plugin and `push_steps.py`). If
the container environment holds a stale `EINK_BASE`, the file value is used and the container
does not have to be recreated.

**3. Installation** (from a clone of the inkhub repo):

```bash
cd <inkhub clone> && git pull
integrations/install.sh --base https://inkhub.example.com --dry-run   # checks and prints what it would do
integrations/install.sh --base https://inkhub.example.com             # backup, copy, gateway restart
```

The script stops **before any change** if `EINK_TOKEN` is missing or `EINK_BASE` in `.env`
points somewhere other than `--base` (a stale `EINK_BASE` in the environment only produces a
warning). If `EINK_STEPS_SCRIPT` is set, it warns when that script does not exist.

**4. Check**

```bash
docker logs --since 2m hermes 2>&1 | grep -i eink           # no errors while loading
docker exec hermes sh -c '<venv>/bin/python "$HERMES_HOME/scripts/push_steps.py" --dry-run'
```

In Telegram: `/eink status` (display status, battery, when it wakes up), `/eink` (menu),
`/eink list` (notes on the board), a photo with the caption `/eink` (a preview comes back).
LLM tools: ask Hermes e.g. "what is the display status?"; if it does not know them, enable the
`eink` toolset with `hermes tools`.

**Steps:** the inkhub server has a Garmin connector (Data sources → Connectors). When it is
connected, the server ignores those people in `POST /steps` (response `skipped`). If you use
the connector, you do not need `push_steps.py` or its cron job (they would only call Garmin
needlessly and risk 429). `push_steps.py` needs a venv with garminconnect/garth and the
`garmin_jr` component (`GARMIN_JR_DIR`), see the script header for all variables.

## Webhook `eink.ack` and device status to Telegram

The inkhub server sends webhooks (`eink.ack`, `device.battery_low`, `device.offline`,
`device.online`; since 0.3.1 also `device.battery_warning` – worn battery, field `reason`) to
the URL from the web settings (Settings → webhook), e.g.
`http://hermes.example.com:8644/webhooks/eink` (Hermes over a private network such as
Tailscale). On the Hermes side one subscription is enough:

```bash
docker exec hermes hermes webhook subscribe eink \
  --events eink.ack,device.battery_low,device.battery_warning,device.offline,device.online \
  --deliver telegram --deliver-chat-id <chat ID> --deliver-only \
  --secret <WEBHOOK_SECRET from the inkhub server .env> \
  --prompt "🖥 E-ink: {event} · notes done: {count} ({by}) · device: {device.name}, battery {battery_pct} %, last seen {last_seen_at} · {at}"
```

* The target platform must be connected in Hermes. If it is not, Hermes rejects every event
  with `502` and logs `direct-deliver target rejected … Platform … not connected`.
* `--secret` must be exactly `WEBHOOK_SECRET` from the inkhub server — Hermes checks the
  `X-Webhook-Signature-V2` header (HMAC-SHA256 of `"<timestamp>.<body>"`).
* The template can use only fields the payload has (`docs/API-EXT.md`, Outgoing webhooks):
  all events have `event`, `event_type`, `at`; `eink.ack` has `count`, `by`, `messages`;
  `device.*` have `device.id`, `device.name`, `battery_low` also `battery_pct`,
  `battery_mv`, `device.offline` `last_seen_at`, `device.online` `offline_since`.
  One template applies to all events, so fields an event does not have stay empty or remain
  as `{…}` — depending on how the Hermes webhook adapter substitutes them (not verified).
  `{messages}` is a list; how it is printed is not verified either, so it is not in the template.
* **`--deliver-only` sends the text without the LLM** — the template is filled in and sent as
  is, the agent does not process or rewrite it. If you want a human sentence per event type
  ("Board done: Buy milk, …"), leave out `--deliver-only` and put an instruction for the agent
  into `--prompt` (e.g. "Briefly say what happened with the e-ink display"); it costs tokens.
* If you want different texts for ack and for device status, the server has only one URL, so
  that works only with the LLM variant above.

Test: clear the board (double press of the green button or `/eink clear`) → a message arrives
in Telegram. On error the server retries after 1, 5, 15 and 60 min.

## Rollback

`install.sh` backs up before any change (`<date>` = `YYYYMMDD-HHMMSS` from the script output):

* the plugin to `$HERMES_HOME/plugins/eink.bak-<date>/` — **the manifest in the backup is
  renamed to `plugin.yaml.off`** so Hermes does not load two plugins named `eink`,
* the script to `$HERMES_HOME/scripts/push_steps.py.bak-<date>`.

```bash
D=<date>
docker exec hermes sh -c '
  cd "$HERMES_HOME" &&
  rm -rf plugins/eink &&
  mv plugins/eink.bak-'"$D"' plugins/eink &&
  mv plugins/eink/plugin.yaml.off plugins/eink/plugin.yaml &&
  cp -a scripts/push_steps.py.bak-'"$D"' scripts/push_steps.py'
docker exec hermes s6-svc -r /run/service/gateway-default
```

Note that plugin 3.0.0 changed the command words to English; a rollback brings back the old
ones. Remove a webhook subscription with `hermes webhook` (see `hermes webhook --help`).

## Tests

```bash
python -m unittest discover -s integrations/hermes-plugin/eink/tests
```

They run locally (Windows too) against a fake ext API and Telegram Bot API in `http.server`;
nothing connects to a real inkhub server or to Telegram.
