"""eink plugin — /eink command and LLM tools for the e-ink display (reTerminal E1002).

A thin layer over the ext API of the inkhub server (`https://inkhub.example.com/api/ext/v1`,
`Authorization: Bearer <EINK_TOKEN>`). The contract is in the inkhub repo, `docs/API-EXT.md`.
The plugin neither renders nor stores anything, the server renders.

A bare `/eink` offers inline buttons. We send the buttons ourselves via the Telegram Bot API
with full labels, but register the clarify_id in the Hermes clarify_gateway so the gateway
handles the callbacks (cl:...) natively.

A photo with the caption `/eink [caption]` is caught by the `pre_gateway_dispatch` hook (the
event carries `media_urls` with the photo path in the gateway cache), sent to `POST /images`
and a preview goes back to the chat via the Bot API `sendPhoto`.
"""
from __future__ import annotations

import asyncio
import datetime
import http.client
import json
import logging
import mimetypes
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

logger = logging.getLogger(__name__)


def _default_env_file() -> str:
    home = os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")
    return os.path.join(home, ".env")


# Configuration: this file first, then environment variables (same as TELEGRAM_BOT_TOKEN),
# so the Hermes container does not have to be recreated because of a token.
ENV_FILE = os.environ.get("EINK_ENV_FILE") or _default_env_file()
DEFAULT_BASE = "https://inkhub.example.com"
API_PREFIX = "/api/ext/v1"
TELEGRAM_API = "https://api.telegram.org"
TIMEOUT = 15          # s, one HTTP call to the inkhub server
RETRY_DELAY = 1.0     # s, pause before the single retry (network / 5xx)
MAX_LEN = 600         # characters, both a note and a full-screen message
CAPTION_MAX = 120     # characters, photo caption at the bottom of the display
MESSAGE_MINUTES = 60  # duration of a full-screen message from /eink message
MAX_IMAGE_BYTES = 20 * 1024 * 1024
TZ_NAME = "Europe/Berlin"  # default, override with EINK_TZ
VERSION = "3.0.0"
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")

# We always call the inkhub server directly. Hermes may have a SOCKS tunnel in HTTP(S)_PROXY;
# the server could be in NO_PROXY, but we do not want to depend on that.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

# Telegram adapter + session info, captured by the hook.
_gateway_state = {"adapter": None, "session_key": None, "chat_id": None}

MISSING_TOKEN = ("❌ EINK_TOKEN is missing. Add a token to EXT_API_TOKENS on the inkhub server "
                 "(hermes:<token>), add the line `EINK_TOKEN=<token>` to the Hermes .env "
                 "and restart the gateway.")

MENU_CHOICES = [
    "📊 Send steps to the display",
    "📋 List notes",
    "✅ Mark a note as done",
    "🎯 Keep only one",
    "🧹 Clear the board",
    "📄 Show a page",
    "📣 Full-screen message",
    "❌ Cancel the message",
    "♻️ Refresh the display",
    "🕓 Message history",
    "🖥 Current display status",
    "ℹ️ Help",
]

HELP_TEXT = (
    "🖥 **E-ink board — options**\n\n"
    "• `/eink <text>` — adds a note to the board\n"
    "• `/eink list` — lists the notes with numbers\n"
    "• `/eink done 12` — marks note #12 as done\n"
    "• `/eink only 12` — keeps only #12, marks the others as done\n"
    "• `/eink clear` — empties the board (asks for confirmation)\n"
    "• `/eink message <text>` — full-screen text for 60 min\n"
    "• `/eink cancel` — cancels the active full-screen message\n"
    "• `/eink page <name>` — shows a page from the playlist\n"
    "• photo with the caption `/eink [caption]` — full-screen photo, returns a preview\n"
    "• `/eink refresh` — refreshes (and whitens) the display\n"
    "• `/eink steps` — refreshes and sends the steps\n"
    "• `/eink history` — recent messages\n"
    "• `/eink status` — what is on the display, battery, when it wakes up"
)

SHOW_HINT = ("📣 Write `/eink message <text>` — the text is shown full screen for "
             f"{MESSAGE_MINUTES} min. Cancel it with `/eink cancel`.")
PHOTO_HINT = ("🖼 Send a photo with `/eink` in the caption (optionally with text to show "
              "at the bottom of the display). You get a preview of how it will look.")


# ── configuration ───────────────────────────────────────────────────────────
def _clean_env() -> dict:
    """Environment without the Hermes PYTHON* variables (the venv has another Python version).

    Hermes sets PYTHONPATH to its own venv. A steps script running in a different venv
    would pick up a foreign C library (e.g. PIL/_imaging).
    """
    env = os.environ.copy()
    for _k in ("PYTHONPATH", "PYTHONHOME", "HERMES_SITE", "HERMES_PYTHON"):
        env.pop(_k, None)
    env["PYTHONNOUSERSITE"] = "1"
    return env


def _read_env_file(path: str | None = None) -> dict:
    """Reads KEY=VALUE lines from a .env file (no comments, quotes stripped)."""
    out: dict = {}
    try:
        with open(path or ENV_FILE, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                if line.startswith("export "):
                    line = line[len("export "):].strip()
                key, value = line.split("=", 1)
                out[key.strip()] = value.strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def _setting(name: str, default: str = "") -> str:
    """Value from ENV_FILE, otherwise from the environment, otherwise the default.

    The file wins on purpose: a stale value baked into the Hermes container environment
    would otherwise require recreating the container. The .env file can be edited
    without restarting the container.
    """
    value = (_read_env_file().get(name) or "").strip()
    if value:
        return value
    return (os.environ.get(name) or "").strip() or default


def _base() -> str:
    return _setting("EINK_BASE", DEFAULT_BASE).rstrip("/")


def _eink_token() -> str:
    return _setting("EINK_TOKEN")


def _sender() -> str:
    return _setting("EINK_SENDER", "Alex")


def _token() -> str:
    """Telegram bot token: from the .env file, the environment only as a fallback."""
    return _read_env_file().get("TELEGRAM_BOT_TOKEN") or (os.environ.get("TELEGRAM_BOT_TOKEN") or "").strip()


def _now() -> datetime.datetime:
    """Current time (UTC); tests replace it."""
    return datetime.datetime.now(datetime.timezone.utc)


# ── HTTP client for the ext API ─────────────────────────────────────────────
class EinkError(Exception):
    """An error whose `text` can be sent straight to the user."""

    def __init__(self, text: str, status: int | None = None):
        super().__init__(text)
        self.text = text
        self.status = status


class EinkNotFound(EinkError):
    pass


def _api_url(path: str) -> str:
    if path.startswith(("http://", "https://")):
        return path
    if path.startswith("/api/"):  # e.g. preview_url from the server
        return f"{_base()}{path}"
    return f"{_base()}{API_PREFIX}{path}"


def _error_field(exc: urllib.error.HTTPError) -> str:
    try:
        body = exc.read().decode("utf-8", "replace")
    except Exception:  # noqa: BLE001
        return ""
    try:
        data = json.loads(body)
        if isinstance(data, dict):
            return str(data.get("error") or data.get("message") or "")
    except ValueError:
        pass
    return body[:200]


def _http_error_text(code: int, err: str) -> str:
    if code == 401:
        return ("❌ Invalid EINK_TOKEN – it must be in EXT_API_TOKENS on the inkhub server "
                "(name:token).")
    if code == 403:
        return ("❌ EINK_TOKEN has no write permission (scope write is missing) – check "
                "EXT_API_TOKENS on the inkhub server.")
    if code == 503:
        return "❌ The inkhub server has no ext API configured (EXT_API_TOKENS) or is unavailable. Try again in a moment."
    if code == 429:
        return "❌ Too many requests to the inkhub server (limit 120/min). Try again in a minute."
    return f"❌ The inkhub server returned HTTP {code}" + (f": {err}" if err else ".")


def _request(method: str, path: str, *, json_body=None, multipart=None, raw: bool = False):
    """One ext API call. A POST carries an Idempotency-Key and on a network error or 5xx
    is retried once with the same key (the server returns the stored response, does nothing twice)."""
    token = _eink_token()
    if not token:
        raise EinkError(MISSING_TOKEN)
    url = _api_url(path)
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "*/*" if raw else "application/json",
        "User-Agent": f"inkhub-hermes-plugin/{VERSION}",
    }
    data = None
    if json_body is not None:
        data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif multipart is not None:
        data, headers["Content-Type"] = multipart
    if method == "POST":
        headers["Idempotency-Key"] = str(uuid.uuid4())
        if data is None:
            # POST without a body: urllib would add x-www-form-urlencoded itself (server 415) → empty JSON
            data = b"{}"
            headers["Content-Type"] = "application/json"

    for attempt in (1, 2):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with _opener.open(req, timeout=TIMEOUT) as resp:
                body = resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code >= 500 and attempt == 1:
                logger.info("eink %s %s -> HTTP %s, retrying", method, path, exc.code)
                time.sleep(RETRY_DELAY)
                continue
            err = _error_field(exc)
            if exc.code == 404:
                raise EinkNotFound(f"❌ Not found ({err or path}).", 404) from None
            raise EinkError(_http_error_text(exc.code, err), exc.code) from None
        except (urllib.error.URLError, http.client.HTTPException, OSError) as exc:
            if attempt == 1:
                logger.info("eink %s %s failed (%s), retrying", method, path, exc)
                time.sleep(RETRY_DELAY)
                continue
            reason = getattr(exc, "reason", None) or exc
            raise EinkError(f"❌ The inkhub server is unreachable ({_base()}): {reason}") from None
        if raw:
            return body
        if not body:
            return {}
        try:
            return json.loads(body.decode("utf-8"))
        except ValueError:
            raise EinkError("❌ Unexpected response from the inkhub server.") from None
    raise EinkError("❌ The inkhub server is unreachable.")  # never reached


def _get(path: str):
    return _request("GET", path)


def _post(path: str, body=None):
    return _request("POST", path, json_body=body)


def _multipart(fields: dict, file_field: str, filename: str, mime: str, data: bytes):
    """multipart/form-data; fields go before the file (the server reads fields before the file)."""
    boundary = "----eink" + uuid.uuid4().hex
    parts: list[bytes] = []
    for key, value in fields.items():
        parts += [
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="{key}"\r\n\r\n'.encode(),
            str(value).encode("utf-8"), b"\r\n",
        ]
    safe = re.sub(r'[\r\n"]', "_", filename or "file")
    parts += [
        f"--{boundary}\r\n".encode(),
        f'Content-Disposition: form-data; name="{file_field}"; filename="{safe}"\r\n'.encode(),
        f"Content-Type: {mime}\r\n\r\n".encode(),
        data, b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ]
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def _safe(fn, *args):
    """Calls fn and turns an error into text for the user."""
    try:
        return fn(*args)
    except EinkError as exc:
        return exc.text
    except Exception as exc:  # noqa: BLE001
        logger.exception("eink command failed")
        return f"❌ Error: {exc}"


# ── formatting ──────────────────────────────────────────────────────────────
def _plural(n: int, word: str) -> str:
    return f"{n} {word}" if n == 1 else f"{n} {word}s"


def _tz():
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo(_setting("EINK_TZ", TZ_NAME))
    except Exception:  # noqa: BLE001
        return None


def _parse_iso(value) -> datetime.datetime | None:
    if not value or not isinstance(value, str):
        return None
    try:
        dt = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    tz = _tz()
    return dt.astimezone(tz) if tz else dt.astimezone()


def _fmt_time(value) -> str:
    """ISO time → "21:34" (today) or "9 Nov 21:34" in the configured time zone."""
    dt = _parse_iso(value)
    if dt is None:
        return str(value or "?")
    now = _now().astimezone(dt.tzinfo)
    if dt.date() == now.date():
        return dt.strftime("%H:%M")
    return f"{dt.day} {MONTHS[dt.month - 1]} {dt.strftime('%H:%M')}"


def _is_past(iso: str) -> bool:
    """The ISO time from the server is already behind us (bad format = no)."""
    try:
        dt = datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return False
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt < _now()


def _eta_text(resp) -> str:
    """display_eta.text from the server as a sentence; without it the generic hint."""
    eta = resp.get("display_eta") if isinstance(resp, dict) else None
    text = str((eta or {}).get("text") or "").strip()
    if not text:
        return "It will appear at the next wake-up."
    text = text[0].upper() + text[1:]
    return text if text.endswith((".", "!", "?")) else text + "."


def _eta_opt(resp) -> str:
    """Like _eta_text, but only when the server sent display_eta (board and message actions)."""
    eta = resp.get("display_eta") if isinstance(resp, dict) else None
    return _eta_text(resp) if (eta or {}).get("text") else ""


def _one_line(text, limit: int) -> str:
    return str(text or "").replace("\n", " ").strip()[:limit]


# ── Telegram (Bot API) ──────────────────────────────────────────────────────
def _tg_post(method: str, data: bytes, content_type: str, timeout: float = 20) -> dict | None:
    token = _token()
    if not token:
        logger.warning("eink: TELEGRAM_BOT_TOKEN is missing, not sending %s", method)
        return None
    req = urllib.request.Request(
        f"{TELEGRAM_API}/bot{token}/{method}",
        data=data, headers={"Content-Type": content_type}, method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            out = json.loads(resp.read().decode("utf-8"))
        if out.get("ok"):
            return out
        logger.warning("eink telegram %s: %s", method, out)
    except Exception as exc:  # noqa: BLE001
        logger.warning("eink telegram %s failed: %s", method, exc)
    return None


def _thread_fields(thread_id) -> dict:
    tid = str(thread_id or "")
    return {"message_thread_id": tid} if tid and tid != "1" else {}


def _tg_send_text(chat_id: str, text: str, thread_id=None) -> bool:
    payload = {"chat_id": chat_id, "text": text, **_thread_fields(thread_id)}
    return _tg_post("sendMessage", json.dumps(payload).encode(), "application/json") is not None


def _tg_send_photo(chat_id: str, png: bytes, caption: str, thread_id=None) -> bool:
    fields = {"chat_id": chat_id, "caption": caption[:1024], **_thread_fields(thread_id)}
    body, ctype = _multipart(fields, "photo", "eink.png", "image/png", png)
    return _tg_post("sendPhoto", body, ctype, timeout=30) is not None


def _send_inline_named(chat_id: str, text: str, choices: list[str], clarify_id: str) -> str:
    """Sends a message with named inline buttons; returns the message_id."""
    kb = [[{"text": label, "callback_data": f"cl:{clarify_id}:{idx}"}]
          for idx, label in enumerate(choices)]
    payload = {
        "chat_id": chat_id,
        "text": text,
        "parse_mode": "Markdown",
        "reply_markup": {"inline_keyboard": kb},
    }
    out = _tg_post("sendMessage", json.dumps(payload).encode(), "application/json")
    if out:
        return str(out["result"]["message_id"])
    return ""


# ── gateway hook and inline buttons ─────────────────────────────────────────
def _on_pre_gateway_dispatch(**kwargs):
    gateway = kwargs.get("gateway")
    event = kwargs.get("event")
    if gateway is None or event is None:
        return None
    try:
        from gateway.platforms.base import Platform
        adapter = gateway.adapters.get(Platform.TELEGRAM)
        if adapter is not None:
            _gateway_state["adapter"] = adapter
            _gateway_state["session_key"] = gateway._session_key_for_source(event.source)
            _gateway_state["chat_id"] = str(event.source.chat_id)
    except Exception as exc:
        logger.warning("eink hook capture failed: %s", exc)
    try:
        return _maybe_handle_photo(gateway, event)
    except Exception as exc:  # noqa: BLE001
        logger.warning("eink photo hook failed: %s", exc)
        return None


async def _clarify(question: str, choices: list[str], timeout: float = 120) -> str | None:
    """Shows named inline buttons and waits for a click."""
    adapter = _gateway_state.get("adapter")
    if adapter is None:
        return None
    try:
        from tools import clarify_gateway
        clarify_id = uuid.uuid4().hex[:10]
        session_key = _gateway_state.get("session_key") or "default"
        clarify_gateway.register(
            clarify_id=clarify_id,
            session_key=session_key,
            question=question,
            choices=list(choices),
            multi_select=False,
        )
        # CRITICAL: the gateway cl: callback looks up clarify_id in the adapter's
        # _clarify_state — without this, clicks end up as "already resolved".
        try:
            adapter._clarify_state[clarify_id] = session_key
        except Exception as exc:
            logger.warning("eink adapter state set failed: %s", exc)
        chat_id = _gateway_state.get("chat_id") or "0"

        msg_id = await asyncio.to_thread(_send_inline_named, chat_id, question, choices, clarify_id)
        if not msg_id:
            clarify_gateway.clear_session(session_key)
            return None

        # CRITICAL: wait_for_response blocks (time.sleep polling) — run it
        # in a worker thread, otherwise the event loop freezes and clicks never arrive.
        response = await asyncio.to_thread(
            clarify_gateway.wait_for_response, clarify_id, float(timeout)
        )
        if response is None:
            return None
        return response
    except Exception as exc:
        logger.warning("eink clarify failed: %s", exc)
        return None


# ── photo with the caption /eink ────────────────────────────────────────────
_EINK_CAPTION_RE = re.compile(r"^\s*/eink(?:@\w+)?(?:\s+(.*))?\s*$", re.S | re.I)


def _photo_caption(text) -> str | None:
    """The rest of the caption after `/eink` ("" without a caption), None if it is not /eink."""
    m = _EINK_CAPTION_RE.match(text or "")
    if not m:
        return None
    return (m.group(1) or "").strip()


def _enum_name(value) -> str:
    return str(getattr(value, "value", None) or getattr(value, "name", None) or value or "").lower()


def _event_images(event) -> list[str]:
    """Image paths/URLs in the event. The type comes from media_types, else message_type == PHOTO."""
    urls = list(getattr(event, "media_urls", None) or [])
    types = list(getattr(event, "media_types", None) or [])
    is_photo = _enum_name(getattr(event, "message_type", None)) == "photo" or \
        str(getattr(getattr(event, "message_type", None), "name", "")).upper() == "PHOTO"
    out = []
    for i, url in enumerate(urls):
        mime = (types[i] if i < len(types) else "") or ""
        if mime.lower().startswith("image/") or (not mime and is_photo):
            out.append(url)
    return out


def _authorized(gateway, source) -> bool:
    """The hook runs BEFORE the gateway authorization, so we check the sender ourselves (fail-closed)."""
    for name in ("_is_user_authorized_for_source", "_is_user_authorized"):
        fn = getattr(gateway, name, None)
        if callable(fn):
            try:
                return bool(fn(source))
            except Exception as exc:  # noqa: BLE001
                logger.warning("eink: authorization failed (%s)", exc)
                return False
    return False


def _spawn(fn, *args) -> None:
    threading.Thread(target=fn, args=args, name="eink-photo", daemon=True).start()


def _maybe_handle_photo(gateway, event):
    caption = _photo_caption(getattr(event, "text", ""))
    if caption is None:
        return None
    images = _event_images(event)
    if not images:
        return None
    source = getattr(event, "source", None)
    if source is None or _enum_name(getattr(source, "platform", None)) != "telegram":
        return None
    if not _authorized(gateway, source):
        logger.info("eink: photo from an unauthorized sender, leaving it to the gateway")
        return None
    _spawn(_process_photo, str(source.chat_id), images, caption, getattr(source, "thread_id", None))
    # We took the photo: the gateway must not send it to the LLM or to the /eink handler.
    return {"action": "skip", "reason": "eink: photo handled by the eink plugin"}


def _read_media(src: str) -> tuple[bytes, str, str]:
    if src.startswith(("http://", "https://")):
        with urllib.request.urlopen(src, timeout=30) as resp:
            data = resp.read(MAX_IMAGE_BYTES + 1)
        filename = os.path.basename(urllib.parse.urlparse(src).path) or "photo.jpg"
    else:
        path = src[len("file://"):] if src.startswith("file://") else src
        with open(path, "rb") as fh:
            data = fh.read(MAX_IMAGE_BYTES + 1)
        filename = os.path.basename(path) or "photo.jpg"
    if len(data) > MAX_IMAGE_BYTES:
        raise EinkError("❌ The photo is larger than 20 MB.")
    mime = mimetypes.guess_type(filename)[0] or "image/jpeg"
    return data, filename, mime


def _upload_photo(src: str, caption: str) -> tuple[str, bytes | None]:
    """POST /images (multipart) → text for the chat and a PNG preview (if it can be downloaded)."""
    data, filename, mime = _read_media(src)
    fields = {"caption": caption[:CAPTION_MAX]} if caption else {}
    resp = _request("POST", "/images", multipart=_multipart(fields, "file", filename, mime, data))
    text = (f"🖼 The photo goes to the display for {MESSAGE_MINUTES} min. {_eta_text(resp)}\n"
            "Cancel it: /eink cancel")
    preview = None
    url = resp.get("preview_url") or (resp.get("message") or {}).get("preview_url")
    if url:
        try:
            preview = _request("GET", url, raw=True)
        except EinkError as exc:
            logger.warning("eink: could not download the preview: %s", exc.text)
    return text, preview


def _process_photo(chat_id: str, images: list[str], caption: str, thread_id=None) -> None:
    """Runs in its own thread: upload, then the preview (sendPhoto) or at least text."""
    try:
        text, preview = _upload_photo(images[0], caption)
        if len(images) > 1:
            text += f"\n(Sent only the first of {len(images)} photos.)"
    except EinkError as exc:
        _tg_send_text(chat_id, exc.text, thread_id)
        return
    except Exception as exc:  # noqa: BLE001
        logger.exception("eink photo upload failed")
        _tg_send_text(chat_id, f"❌ Could not send the photo to the display: {exc}", thread_id)
        return
    if preview and _tg_send_photo(chat_id, preview, text, thread_id):
        return
    _tg_send_text(chat_id, text, thread_id)


# ── board ───────────────────────────────────────────────────────────────────
def _board_messages() -> list[dict]:
    cur = _get("/board")
    msgs = cur.get("messages") if isinstance(cur, dict) else None
    return sorted(msgs or [], key=lambda x: x.get("id") or 0)


def _add_note(text: str) -> str:
    if len(text) > MAX_LEN:
        return f"❌ The text has {len(text)} characters, the maximum is {MAX_LEN}."
    resp = _post("/board", {"text": text, "sender": _sender()})
    msg = resp.get("message") if isinstance(resp, dict) else None
    if not isinstance(msg, dict):
        return "❌ Unexpected response from the inkhub server."
    return f"🖥 Sent to the display (#{msg.get('id')}). {_eta_text(resp)}"


def _all_messages_text() -> str:
    """List of all notes on the board (including waiting ones)."""
    msgs = _board_messages()
    if not msgs:
        return "🖥 There are no notes on the display."
    shown_n = sum(1 for m in msgs if m.get("shown_at"))
    out = [f"📋 **Notes on the display** ({len(msgs)}; shown {shown_n}):"]
    for m in msgs:
        mark = "✅" if m.get("shown_at") else "⏳"
        out.append(f"  {mark} #{m.get('id')} {_one_line(m.get('text'), 80)}")
    out.append("\n✅ shown · ⏳ waiting for the display to wake up")
    return "\n".join(out)


def _history_text() -> str:
    h = _get("/board/history?limit=8")
    msgs = h.get("messages") if isinstance(h, dict) else None
    if not msgs:
        return "🖥 The history is empty."
    out = ["🖥 Recent notes on the display:"]
    for m in msgs[:8]:
        shown = "✅" if m.get("shown_at") else "⏳"
        done = " · done" if m.get("archived_at") else ""
        out.append(f"  {shown} #{m.get('id')} {_one_line(m.get('text'), 60)}{done}")
    return "\n".join(out)


def _board_action(mid: int, action: str) -> str:
    """POST /board/{id}/archive or /only."""
    try:
        resp = _post(f"/board/{mid}/{action}")
    except EinkNotFound:
        return f"❌ Note #{mid} does not exist or is already done."
    resp = resp if isinstance(resp, dict) else {}
    eta = _eta_opt(resp)
    if action == "archive":
        done = next((m for m in resp.get("messages") or [] if m.get("id") == mid), None)
        what = f" \"{_one_line(done.get('text'), 60)}\"" if done and done.get("text") else ""
        return f"✅ Note #{mid}{what} — done. {eta}".rstrip()
    n = resp.get("archived", 0)
    return f"✅ Note #{mid} — kept as the only one on the board ({n} marked as done). {eta}".rstrip()


def _clear_board() -> str:
    """Marks all notes on the board as done (archives them) in one call."""
    resp = _post("/board/clear")
    n = resp.get("archived", 0) if isinstance(resp, dict) else 0
    if not n:
        return "🖥 The board is already empty."
    return f"✅ Board cleared — {_plural(n, 'note')} marked as done. {_eta_opt(resp)}".rstrip()


async def _pick_message(action: str, verb: str) -> str:
    """Offers the notes as buttons and runs archive/only on the chosen one."""
    try:
        msgs = await asyncio.to_thread(_board_messages)
    except EinkError as e:
        return e.text
    if not msgs:
        return "🖥 The board is empty — nothing to choose from."

    mark = "✅ Done" if action == "archive" else "🎯 Keep only"
    choices = [f"{mark} #{m.get('id')} {_one_line(m.get('text'), 35)}" for m in msgs]
    choices.append("⬅️ Back")

    out = await _clarify(f"🖥 Which note {verb}?", choices)
    if not out:
        return "🖥 Cancelled."
    if out.startswith("⬅️"):
        return await _handle_eink("")
    found = re.search(r"#(\d+)", out)
    if not found:
        return f"❌ I do not understand the choice: `{out}`"
    return await asyncio.to_thread(_safe, _board_action, int(found.group(1)), action)


async def _confirm_clear() -> str:
    """Clearing the board is destructive, so ask for confirmation first."""
    out = await _clarify(
        "🧹 **Clear the board?** All notes will be marked as done (archived).",
        ["✅ Yes, clear", "⬅️ No, back"],
    )
    if not out:
        return "🖥 Cancelled."
    if out.startswith("✅"):
        return await asyncio.to_thread(_safe, _clear_board)
    return await _handle_eink("")


# ── steps ───────────────────────────────────────────────────────────────────
def _steps_text() -> str:
    """Refreshes the steps (optional EINK_STEPS_SCRIPT, e.g. push_steps.py) and lists what goes to the display."""
    err = ""
    script = _setting("EINK_STEPS_SCRIPT")
    if script:
        try:
            r = subprocess.run([script], capture_output=True, text=True, timeout=170,
                               env=_clean_env())
            err = (r.stdout or "").strip()
        except Exception as e:  # noqa: BLE001
            err = f"could not run the steps script: {e}"

    try:
        cur = _get("/steps")
    except EinkError as e:
        return "❌ Could not load the steps. " + e.text.lstrip("❌ ") + (f"\n{err}" if err else "")
    if not isinstance(cur, dict) or not cur.get("people"):
        return "❌ Could not load the steps." + (f"\n{err}" if err else "")

    lines = [f"🖥 Steps sent to the display (data from {_fmt_time(cur.get('updated_at'))}):"]
    for p in cur["people"]:
        steps = int(p.get("steps") or 0)
        goal = int(p.get("goal") or 0)
        pct = 100 * steps // max(1, goal)
        lines.append(f"  {p.get('name')}: {steps} / {goal} ({pct} %)")
    if err:
        lines.append(f"⚠️ {err[:200]}")
    return "\n".join(lines)


# ── display: status, messages, pages, refresh ───────────────────────────────
_KIND_LABEL = {"board": "board", "message": "message", "page": "page",
               "placeholder": "welcome screen", "text": "text", "image": "image"}
_STATUS_LABEL = {"sent": "scheduled", "waiting": "waiting for the display", "shown": "shown",
                 "acked": "done", "expired": "expired", "canceled": "canceled"}


def _message_line(m: dict) -> str:
    title = _one_line(m.get("title") or _KIND_LABEL.get(m.get("kind"), "message"), 60)
    bits = [_STATUS_LABEL.get(m.get("status"), m.get("status") or "?")]
    if m.get("until_ack"):
        bits.append("until someone marks it as done")
    elif m.get("ends_at"):
        bits.append(f"until {_fmt_time(m['ends_at'])}")
    return f"\"{title}\" ({', '.join(bits)})"


def _status_text() -> str:
    s = _get("/status")
    if not isinstance(s, dict):
        return "❌ Unexpected response from the inkhub server."
    out = ["🖥 **Display status**"]
    devices = s.get("devices") or []
    if not devices:
        out.append("No paired device.")
    for d in devices:
        name = d.get("name") or d.get("id") or "display"
        showing = d.get("showing") or {}
        kind = showing.get("kind")
        what = _KIND_LABEL.get(kind, kind or "nothing")
        if showing.get("title") and kind != "board":
            what = f"{what} \"{_one_line(showing['title'], 60)}\""
        elif showing.get("title"):
            what = _one_line(showing["title"], 60)
        line = f"📺 {name}: {what}"
        pending = d.get("up_to_date") is False  # an older server lacks the field → behave as before
        if d.get("shown_at"):
            label = "last drawn" if pending else "drawn"
            line += f" ({label} {_fmt_time(d['shown_at'])})"
        out.append(line)
        if pending:
            eta = str(((d.get("display_eta") or {}).get("text")) or "").strip()
            out.append("⏳ the change is not on the display yet" + (f" – {eta}" if eta else ""))

        state = "🟢 online" if d.get("online") else "🔴 offline"
        if not d.get("online") and d.get("last_seen_at"):
            state += f", last seen {_fmt_time(d['last_seen_at'])}"
        bat = d.get("battery_pct")
        bat_s = f"battery {bat} %" if bat is not None else "battery ?"
        power = f"🔌 on USB, {bat_s}" if d.get("usb") else f"🔋 {bat_s}"
        out.append(f"{state} · {power}")

        if d.get("usb"):
            out.append("⏰ on USB it stays awake, changes go out right away")
        elif d.get("next_wake_at"):
            if _is_past(d["next_wake_at"]):
                out.append(f"⏰ should have woken up at {_fmt_time(d['next_wake_at'])} and did not check in")
            else:
                out.append(f"⏰ wakes up around {_fmt_time(d['next_wake_at'])}")
        env = []
        if isinstance(d.get("temp_c"), (int, float)):
            env.append(f"🌡 {d['temp_c']:.1f} °C")
        if isinstance(d.get("humidity"), (int, float)):
            env.append(f"💧 {d['humidity']:.0f} %")
        if d.get("firmware"):
            env.append(f"firmware {d['firmware']}")
        if env:
            out.append(" · ".join(env))

    count = (s.get("board") or {}).get("count", 0)
    out.append(f"📋 Notes on the board: {count}")
    msg = s.get("message")
    out.append(f"📣 Active message: {_message_line(msg)}" if msg else "📣 Active message: none")
    return "\n".join(out)


def _show_text(text: str) -> str:
    if len(text) > MAX_LEN:
        return f"❌ The text has {len(text)} characters, the maximum is {MAX_LEN}."
    resp = _post("/show", {"text": text, "duration_min": MESSAGE_MINUTES})
    return (f"📣 Full-screen message for {MESSAGE_MINUTES} min. {_eta_text(resp)}\n"
            "Cancel it: `/eink cancel`")


def _page_names() -> list[dict]:
    r = _get("/pages")
    return [p for p in (r.get("pages") if isinstance(r, dict) else None) or [] if isinstance(p, dict)]


def _show_page(page: str) -> str:
    try:
        resp = _post("/show", {"page": page})
    except EinkNotFound:
        try:
            names = ", ".join(str(p.get("name") or p.get("id")) for p in _page_names())
        except EinkError:
            names = ""
        return f"❌ Page \"{page}\" does not exist." + (f" Published: {names}." if names else "")
    title = ((resp.get("message") or {}).get("title") if isinstance(resp, dict) else None) or page
    return f"📄 Page \"{title}\" on the display for {MESSAGE_MINUTES} min. {_eta_text(resp)}"


async def _pick_page() -> str:
    try:
        pages = await asyncio.to_thread(_page_names)
    except EinkError as e:
        return e.text
    if not pages:
        return "🖥 There are no published pages."
    by_label = {}
    for p in pages:
        label = f"📄 {_one_line(p.get('name') or p.get('id'), 40)}"
        by_label.setdefault(label, str(p.get("id") or p.get("name")))
    choices = list(by_label) + ["⬅️ Back"]
    out = await _clarify("📄 Which page should I show?", choices)
    if not out:
        return "🖥 Cancelled."
    if out.startswith("⬅️"):
        return await _handle_eink("")
    page = by_label.get(out)
    if page is None:
        return f"❌ I do not understand the choice: `{out}`"
    return await asyncio.to_thread(_safe, _show_page, page)


def _refresh() -> str:
    resp = _post("/refresh")
    return f"♻️ The display will refresh (and whiten). {_eta_text(resp)}"


def _cancel_message() -> str:
    """Cancels the active full-screen message (the newest waiting or shown one)."""
    r = _get("/messages?limit=20")
    msgs = (r.get("messages") if isinstance(r, dict) else None) or []
    active = [m for m in msgs if m.get("status") in ("waiting", "shown")]
    if not active:
        return "🖥 There is no active message on the display."
    m = active[0]  # the list starts with the newest
    try:
        resp = _post(f"/messages/{urllib.parse.quote(str(m.get('id')), safe='')}/cancel")
    except EinkNotFound:
        return "🖥 The message no longer exists."
    title = _one_line(m.get("title") or _KIND_LABEL.get(m.get("kind"), "message"), 60)
    rest = f" Other active ones: {len(active) - 1}." if len(active) > 1 else ""
    return f"✅ Message \"{title}\" canceled, the display goes back. {_eta_opt(resp)}".rstrip() + rest


# ── /eink ───────────────────────────────────────────────────────────────────
async def _handle_eink(raw_args: str) -> str:
    text = (raw_args or "").strip()

    if not _eink_token():
        return MISSING_TOKEN

    # empty command → button menu
    if not text:
        out = await _clarify("🖥 **E-ink display** — what do you want to do?", MENU_CHOICES)
        if not out:
            return HELP_TEXT
        return await _handle_eink(out)

    low = text.lower()

    async def run(fn, *args):
        return await asyncio.to_thread(_safe, fn, *args)

    if low.startswith("📊") or low == "steps":
        return await run(_steps_text)
    if low.startswith("📋") or low in ("list", "notes", "board"):
        return await run(_all_messages_text)
    if low.startswith("🕓") or low == "history":
        return await run(_history_text)
    if low.startswith("🖥") or low in ("status", "current", "now"):
        return await run(_status_text)
    if low.startswith("ℹ️") or low in ("help", "options"):
        return HELP_TEXT
    if low.startswith("🔄") or low in ("menu", "main menu"):
        return await _handle_eink("")

    # board management (subcommands)
    m = re.match(r"^(?:done|archive|delete)\s+#?(\d+)$", low)
    if m:
        return await run(_board_action, int(m.group(1)), "archive")
    m = re.match(r"^(?:only|keep)\s+#?(\d+)$", low)
    if m:
        return await run(_board_action, int(m.group(1)), "only")
    if low in ("clear", "empty"):
        return await _confirm_clear()

    # buttons / words for board management
    if low.startswith("✅") or low in ("done", "archive"):
        return await _pick_message("archive", "should I mark as done")
    if low.startswith("🎯") or low in ("only", "keep"):
        return await _pick_message("only", "should I keep as the only one")
    if low.startswith("🧹"):
        return await _confirm_clear()

    # display: full-screen message, page, refresh, cancel
    m = re.match(r"^(?:message|msg)\s+(.+)$", text, re.I | re.S)
    if m:
        return await run(_show_text, m.group(1).strip())
    if low.startswith("📣") or low in ("message", "msg"):
        return SHOW_HINT
    m = re.match(r"^page\s+(.+)$", text, re.I | re.S)
    if m:
        return await run(_show_page, m.group(1).strip())
    if low.startswith("📄") or low in ("page", "pages"):
        return await _pick_page()
    if low.startswith("♻") or low == "refresh":
        return await run(_refresh)
    if low.startswith("❌") or low == "cancel":
        return await run(_cancel_message)
    if low.startswith("🖼") or low in ("photo", "image"):
        return PHOTO_HINT

    # otherwise: send the text to the board
    return await run(_add_note, text)


# ── LLM tools ───────────────────────────────────────────────────────────────
TOOLSET = "eink"


def _tool_ok(data) -> str:
    return json.dumps({"result": data}, ensure_ascii=False)


def _tool_err(msg: str) -> str:
    return json.dumps({"error": msg.lstrip("❌ ").strip()}, ensure_ascii=False)


def _tool_call(fn) -> str:
    try:
        return _tool_ok(fn())
    except EinkError as exc:
        return _tool_err(exc.text)
    except Exception as exc:  # noqa: BLE001
        logger.exception("eink tool failed")
        return _tool_err(f"Error: {exc}")


def _duration_fields(args: dict) -> dict:
    out = {}
    until = args.get("until")
    if until in ("evening", "ack", "manual"):
        out["until"] = until
    elif args.get("duration_min") not in (None, ""):
        out["duration_min"] = max(1, min(1440, int(args["duration_min"])))
    return out


def _eta_value(resp) -> str:
    return ((resp or {}).get("display_eta") or {}).get("text") or ""


def _tool_board_add(args: dict, **_kw) -> str:
    text = str(args.get("text") or "").strip()
    if not text or len(text) > MAX_LEN:
        return _tool_err(f"text must have 1–{MAX_LEN} characters")

    def go():
        body = {"text": text, "sender": "Hermes"}
        if args.get("title"):
            body["title"] = str(args["title"])[:80]
        resp = _post("/board", body)
        return {"id": (resp.get("message") or {}).get("id"), "display_eta": _eta_value(resp)}
    return _tool_call(go)


def _tool_show_text(args: dict, **_kw) -> str:
    text = str(args.get("text") or "").strip()
    if not text or len(text) > MAX_LEN:
        return _tool_err(f"text must have 1–{MAX_LEN} characters")

    def go():
        body = {"text": text, **_duration_fields(args)}
        if args.get("template") in ("plain", "important", "notice", "reminder"):
            body["template"] = args["template"]
        if args.get("beep") is True:
            body["beep"] = True
        resp = _post("/show", body)
        msg = resp.get("message") or {}
        return {"id": msg.get("id"), "ends_at": msg.get("ends_at"), "display_eta": _eta_value(resp)}
    return _tool_call(go)


def _tool_show_image(args: dict, **_kw) -> str:
    url = str(args.get("url") or "").strip()
    if not url.startswith("https://"):
        return _tool_err("url must start with https://")

    def go():
        body = {"url": url, **_duration_fields(args)}
        if args.get("caption"):
            body["caption"] = str(args["caption"])[:CAPTION_MAX]
        if args.get("fit") in ("cover", "contain"):
            body["fit"] = args["fit"]
        resp = _post("/images", body)
        preview = resp.get("preview_url")
        return {"id": resp.get("id"), "preview_url": _api_url(preview) if preview else None,
                "display_eta": _eta_value(resp)}
    return _tool_call(go)


def _tool_status(args: dict, **_kw) -> str:
    def go():
        text = _status_text().replace("**", "")
        board = [{"id": m.get("id"), "text": m.get("text"), "sender": m.get("sender")}
                 for m in _board_messages()]
        return {"text": text, "board": board}
    return _tool_call(go)


def _tool_board_done(args: dict, **_kw) -> str:
    mid = args.get("id")

    def go():
        if mid not in (None, ""):
            try:
                resp = _post(f"/board/{int(mid)}/archive")
            except EinkNotFound:
                raise EinkError(f"note #{mid} does not exist or is already done") from None
        else:
            resp = _post("/board/clear")
        return {"archived": resp.get("archived", 0)}
    return _tool_call(go)


_DURATION_PROPS = {
    "duration_min": {"type": "integer", "description": "Duration in minutes (1–1440). Without it 60 min."},
    "until": {"type": "string", "enum": ["evening", "ack", "manual"],
              "description": "evening = until 21:00, ack = until someone double-presses the green button, "
                             "manual = until someone cancels it. Takes precedence over duration_min."},
}

TOOLS = (
    ({
        "name": "eink_board_add",
        "description": ("Adds a short note to the shared board on the e-ink display at home "
                        "(e.g. 'put on the board that we need to buy milk'). Max ~40 words."),
        "parameters": {"type": "object", "properties": {
            "text": {"type": "string", "description": "Note text (max 600 characters)."},
            "title": {"type": "string", "description": "Optional title."},
        }, "required": ["text"]},
    }, _tool_board_add),
    ({
        "name": "eink_show_text",
        "description": ("Shows text full screen on the e-ink display for a while, then the "
                        "display goes back (e.g. 'put Dinner is ready on the display for half an hour')."),
        "parameters": {"type": "object", "properties": {
            "text": {"type": "string", "description": "Text (max 600 characters, the font adapts)."},
            **_DURATION_PROPS,
            "template": {"type": "string", "enum": ["plain", "important", "notice", "reminder"],
                         "description": "Look: important = red bar, notice = yellow, "
                                        "reminder = with a bell."},
            "beep": {"type": "boolean", "description": "Beep when shown."},
        }, "required": ["text"]},
    }, _tool_show_text),
    ({
        "name": "eink_show_image",
        "description": ("Shows an image from a public https URL full screen on the e-ink display "
                        "(the server downloads it and converts it to 6 colors)."),
        "parameters": {"type": "object", "properties": {
            "url": {"type": "string", "description": "https URL of the image (JPEG, PNG, WebP, GIF)."},
            "caption": {"type": "string", "description": "Optional caption at the bottom (max 120 characters)."},
            "fit": {"type": "string", "enum": ["cover", "contain"],
                    "description": "cover = fill and crop (default), contain = the whole image."},
            **_DURATION_PROPS,
        }, "required": ["url"]},
    }, _tool_show_image),
    ({
        "name": "eink_status",
        "description": ("E-ink display status: what it shows now, battery, USB, when it wakes up, "
                        "notes on the board (with ids) and the active message."),
        "parameters": {"type": "object", "properties": {}, "required": []},
    }, _tool_status),
    ({
        "name": "eink_board_done",
        "description": ("Marks notes on the e-ink display board as done: with an id only one, without "
                        "an id all of them (the board is emptied). Get the ids from eink_status."),
        "parameters": {"type": "object", "properties": {
            "id": {"type": "integer", "description": "Note id; omit to mark all as done."},
        }, "required": []},
    }, _tool_board_done),
)


def _tools_available() -> bool:
    return bool(_eink_token())


def _register_tools(ctx) -> None:
    register_tool = getattr(ctx, "register_tool", None)
    if not callable(register_tool):
        logger.warning("eink: this Hermes version has no register_tool, skipping the tools")
        return
    for schema, handler in TOOLS:
        try:
            register_tool(name=schema["name"], toolset=TOOLSET, schema=schema, handler=handler,
                          check_fn=_tools_available, emoji="🖥")
        except Exception as exc:  # noqa: BLE001
            logger.warning("eink tool %s register failed: %s", schema["name"], exc)


def register(ctx) -> None:
    ctx.register_command(
        "eink",
        handler=_handle_eink,
        description="🖥 E-ink display: board, messages, photos",
        args_hint="",
    )
    try:
        ctx.register_hook("pre_gateway_dispatch", _on_pre_gateway_dispatch)
    except Exception as exc:
        logger.warning("eink hook register failed: %s", exc)
    _register_tools(ctx)
    logger.debug("eink plugin registered /eink + %d tools", len(TOOLS))
