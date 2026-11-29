# eink — Hermes plugin

Telegram command `/eink` and LLM tools for the e-ink display (reTerminal E1002). The plugin is
only a thin layer over the **ext API of the inkhub server** — it neither renders nor stores
anything, the server renders.

API contract: `docs/API-EXT.md` in the inkhub repo. Deployment: `integrations/README.md`.

## Configuration

Each value is read first from the Hermes `.env` file and, if it is not there, from the gateway
environment (so the Hermes container does not have to be recreated because of a token).

| Variable | Default | Meaning |
|---|---|---|
| `EINK_TOKEN` | – | API token from `EXT_API_TOKENS` of the inkhub server (`hermes:<token>`), sent as `Authorization: Bearer` |
| `EINK_BASE` | `https://inkhub.example.com` | inkhub server; the plugin calls `{EINK_BASE}/api/ext/v1/...` |
| `EINK_SENDER` | `Alex` | author of notes from `/eink <text>` |
| `EINK_TZ` | `Europe/Berlin` | time zone for times in replies |
| `EINK_STEPS_SCRIPT` | – | optional executable run by `/eink steps` before `GET /steps` (e.g. a wrapper around `push_steps.py`) |
| `TELEGRAM_BOT_TOKEN` | – | from the same `.env` (inline buttons, photo preview) |
| `EINK_ENV_FILE` | `$HERMES_HOME/.env`, else `~/.hermes/.env` | path to the `.env` file |

The `.env` file wins over the environment on purpose: a stale `EINK_BASE` baked into the
container environment is ignored once the file has the right value (`install.sh` checks it).

## Server calls

| Call | What for |
|---|---|
| `POST /board` | `/eink <text>` — add a note (the reply uses `display_eta.text`) |
| `GET /board` | list of notes with `#id`, choices for the buttons |
| `GET /board/history?limit=8` | history |
| `POST /board/{id}/archive` | mark one note as done |
| `POST /board/{id}/only` | keep only this one, mark the others as done |
| `POST /board/clear` | empty the board |
| `GET /steps` | steps (after running `EINK_STEPS_SCRIPT`, if set) |
| `GET /status` | `/eink status` |
| `POST /show {text, duration_min: 60}` | `/eink message <text>` |
| `POST /show {page}`, `GET /pages` | `/eink page <name>`, page picker |
| `POST /refresh` | `/eink refresh` |
| `GET /messages`, `POST /messages/{id}/cancel` | `/eink cancel` |
| `POST /images` (multipart `file`, `caption`), `GET preview_url` | photo with the caption `/eink` |

HTTP goes through `urllib` with `ProxyHandler({})` (directly, not through a SOCKS proxy from
`HTTP(S)_PROXY`), timeout 15 s. Every `POST` carries an `Idempotency-Key` (uuid4); on a network
error or 5xx it is retried once with the same key, so the server never does anything twice.

## Usage

```
/eink Buy milk            → adds a note to the board
/eink                     → button menu
/eink list                → list of notes with numbers
/eink done 12             → marks note #12 as done
/eink only 12             → keeps only #12, marks the others as done
/eink clear               → empties the board (asks for confirmation)
/eink message Dinner!     → full-screen text for 60 min
/eink cancel              → cancels the active full-screen message
/eink page Weather        → shows a page from the playlist (without a name: pick with buttons)
/eink refresh             → refreshes (and whitens) the display at the next contact
/eink steps               → refreshes the steps and sends them to the display
/eink history             → recent notes
/eink status              → what is on the display, battery, USB, when it wakes up, notes, message
photo with "/eink"        → full-screen photo (60 min), a preview comes back
photo with "/eink Trip"   → the same with a caption at the bottom of the display (max 120 characters)
```

## LLM tools (toolset `eink`)

| Tool | What it does |
|---|---|
| `eink_board_add` | adds a note to the board (`text`, `title?`), author `Hermes` |
| `eink_show_text` | full-screen text (`text`, `duration_min?`, `until?`, `template?`, `beep?`) |
| `eink_show_image` | image from an https URL (`url`, `caption?`, `fit?`, duration) |
| `eink_status` | display status + notes on the board with ids |
| `eink_board_done` | marks note `id` as done, without `id` the whole board |

The tools are available only with `EINK_TOKEN` set (`check_fn`). If the agent does not see
them, enable the `eink` toolset with `hermes tools`.

## Implementation notes

* **Photo:** for a photo with the caption `/eink …`, Hermes may not call the command handler
  (which would get only the text anyway). So the `pre_gateway_dispatch` hook catches it: the
  event has `text` = caption, `media_urls` = photo paths in the gateway cache and
  `media_types` / `message_type == PHOTO`. The hook runs **before** the gateway authorization,
  so the plugin checks the sender itself via `gateway._is_user_authorized_for_source(source)`
  (fail-closed: without that method it leaves the photo to the gateway). Then it starts the
  upload in a thread and returns `{"action": "skip"}` so the photo does not go to the LLM. The
  preview is sent via the Bot API `sendPhoto` (multipart), on error at least text.
* **Inline buttons:** we send them ourselves via the Telegram Bot API with full labels, but
  register the `clarify_id` in `clarify_gateway` **and** in `adapter._clarify_state` —
  otherwise the gateway treats the click as already resolved. Waiting for the answer must go
  through `asyncio.to_thread`, otherwise it blocks the event loop and clicks never arrive.
* **Blocking calls in the async handler** (subprocess, urllib) go through `asyncio.to_thread` —
  otherwise the gateway freezes.
* **`args_hint` must be empty**, otherwise Hermes drops the command from the Telegram menu.
* **Subprocess** (`EINK_STEPS_SCRIPT`) runs with `_clean_env()` — without the Hermes
  `PYTHONPATH`, otherwise a script in another venv would pick up foreign C libraries.
* Telegram calls go through plain `urlopen` (with the proxy from the environment), calls to
  the inkhub server go directly.

## Installation

`integrations/install.sh` (backup, copy, token check, restart). By hand:

```bash
docker cp eink/. hermes:<HERMES_HOME>/plugins/eink/
docker exec hermes s6-svc -r /run/service/gateway-default
```

The plugin must be enabled in `config.yaml` (`plugins.enabled: [eink]`). Plugins are loaded at
start, after a change the **gateway must be restarted**.

## Tests

```bash
python -m unittest discover -s integrations/hermes-plugin/eink/tests
```

A fake ext API server and Telegram Bot API in `http.server`, stubs for `gateway.*` and
`tools.clarify_gateway`. "Now" is frozen, so the tests do not depend on the date.
