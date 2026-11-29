# Changelog — eink plugin

## 3.0.0

- **English only:** replies, menu buttons, help and tool descriptions are in English.
- **Command words are English** (breaking): `list`, `done N` (also `archive N`, `delete N`),
  `only N` (also `keep N`), `clear`, `message <text>`, `cancel`, `page <name>`, `refresh`,
  `steps`, `history`, `status`, `help`, `menu`, `photo`. The old Slovak words no longer work.
- **Configuration without fixed paths:** the `.env` file is `EINK_ENV_FILE`, otherwise
  `$HERMES_HOME/.env`, otherwise `~/.hermes/.env`. The steps script for `/eink steps` is
  optional (`EINK_STEPS_SCRIPT`); without it the plugin only reads `GET /steps`. Time zone for
  displayed times: `EINK_TZ` (default `Europe/Berlin`). Default `EINK_BASE` is the placeholder
  `https://inkhub.example.com`, default `EINK_SENDER` is `Alex`.
- Dates in replies: `21:34` (today) or `9 Nov 21:34`.
- Tests no longer depend on the current date (`_now()` is frozen in the tests).

## 2.0.1

- **Fix:** Mark as done, Keep only one, Clear the board, Cancel the message and Refresh the
  display returned `HTTP 415`: on an empty `POST`, `urllib` added
  `application/x-www-form-urlencoded` by itself. The plugin now sends `{}` as JSON (and the
  server accepts an empty body anyway).
- Button replies say when the change will show up (`display_eta` from the server) and, when
  marking as done, also the note text.
- **Current display status:** if the display has not shown the change yet, it says "the change
  is not on the display yet – …"; a missed wake-up ("should have woken up at … and did not
  check in"); firmware version.

## 2.0.0

- **New server:** the plugin calls the ext API of the inkhub server `{EINK_BASE}/api/ext/v1`
  with `Authorization: Bearer <EINK_TOKEN>` instead of the old local service
  (`http://127.0.0.1:8088`, `X-API-Key`). `EINK_API_KEY` is no longer used.
- **Configuration:** `EINK_BASE` and `EINK_TOKEN` from the environment, otherwise from the
  Hermes `.env` — the Hermes container does not need to be recreated.
- **Reliability:** every `POST` carries an `Idempotency-Key`; on a network error or 5xx it is
  retried once with the same key. Timeout 15 s, direct calls (`ProxyHandler({})`).
- **Readable errors:** 401 (invalid token), 403 (scope write missing), 503 (ext API not
  configured), 429, server unreachable.
- **The reply after adding a note** says when it will show up (`display_eta.text` from the
  server).
- **New commands:** full-screen message (60 min), cancel, show a page, refresh; status now
  shows the device state (what is on the display, battery, USB, when it wakes up, number of
  notes, active message). Added to the menu and the help.
- **Photo with the caption `/eink [caption]`** → `POST /images`, a preview back to the chat
  (`sendPhoto`) and when it will show up. Caught by the `pre_gateway_dispatch` hook with its own
  authorization check.
- **LLM tools** (toolset `eink`): `eink_board_add`, `eink_show_text`, `eink_show_image`,
  `eink_status`, `eink_board_done`.
- Clearing no longer has a fallback loop via `archive` — the server has `POST /board/clear`.
- Kept: `_clean_env()` for the steps script, inline buttons via `clarify_gateway` +
  `adapter._clarify_state`, `asyncio.to_thread`, `args_hint=""`.

## 1.1.0

- **Inline buttons** for a bare `/eink` — 8 options (steps, list, mark a note as done, keep
  only one, clear the board, history, status, help). We send the buttons with full labels via
  the Telegram Bot API, but register the `clarify_id` in the Hermes `clarify_gateway` so the
  gateway handles them natively.
- **Two-level picking** — "Mark a note as done" / "Keep only one" offer the list of notes as
  buttons (+ `⬅️ Back`).
- **Confirmation before clearing** — a bulk, irreversible action asks first.
- **Subcommands:** list, done N, only N, clear, steps, history, status, help.
- **New service calls:** `POST /api/messages/{id}/archive`,
  `POST /api/messages/{id}/only`, `POST /api/messages/clear`
  (with a fallback loop via `archive` if the service did not have `clear` yet).
- **Fix:** `/eink` without text reported "nothing on the display" even though the board had
  notes — `GET /api/current` returns `{"messages": [...]}`, not an object with `id`.
- **Fix:** `args_hint` must be empty, otherwise Hermes drops the command from the Telegram menu.
- Later, directly on the server: `_clean_env()` for the steps subprocess (without the Hermes
  `PYTHONPATH`).

## 1.0.0

- First version: `/eink <text>` adds a note to the board, `/eink` without text shows the
  current message.
