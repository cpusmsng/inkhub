"""Tests of the eink plugin against a fake ext API and a fake Telegram Bot API.

Run (from the repo root):
    python -m unittest discover -s integrations/hermes-plugin/eink/tests
"""
from __future__ import annotations

import asyncio
import datetime
import email.parser
import email.policy
import enum
import importlib.util
import json
import logging
import os
import sys
import tempfile
import threading
import types
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent.parent
TOKEN = "t0k-test"
DROP = object()  # response "close the connection without answering" (network error)
# fixed "now" for the tests (fixtures are from 2026-11-08)
NOW = datetime.datetime(2026, 11, 8, 12, 0, tzinfo=datetime.timezone.utc)


# ── stubs of the Hermes modules the plugin imports ──────────────────────────
class Platform(enum.Enum):
    TELEGRAM = "telegram"
    WHATSAPP = "whatsapp"


class MessageType(enum.Enum):
    TEXT = "text"
    PHOTO = "photo"
    DOCUMENT = "document"


class ClarifyStub(types.ModuleType):
    def __init__(self):
        super().__init__("tools.clarify_gateway")
        self.response = None
        self.registered = []
        self.cleared = []

    def register(self, **kw):
        self.registered.append(kw)

    def clear_session(self, key):
        self.cleared.append(key)

    def wait_for_response(self, clarify_id, timeout):
        return self.response


def _install_stubs() -> ClarifyStub:
    gw = types.ModuleType("gateway")
    gw.__path__ = []
    platforms = types.ModuleType("gateway.platforms")
    platforms.__path__ = []
    base = types.ModuleType("gateway.platforms.base")
    base.Platform = Platform
    base.MessageType = MessageType
    tools = types.ModuleType("tools")
    tools.__path__ = []
    clarify = ClarifyStub()
    tools.clarify_gateway = clarify
    sys.modules.update({
        "gateway": gw, "gateway.platforms": platforms, "gateway.platforms.base": base,
        "tools": tools, "tools.clarify_gateway": clarify,
    })
    return clarify


CLARIFY = _install_stubs()
_spec = importlib.util.spec_from_file_location("eink_plugin_under_test", PLUGIN_DIR / "__init__.py")
plugin = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(plugin)
logging.getLogger(plugin.__name__).setLevel(logging.CRITICAL)  # do not print expected warnings


# ── fake server (ext API + Telegram) ────────────────────────────────────────
class FakeServer:
    def __init__(self):
        self.requests: list[dict] = []
        self.routes: dict = {}
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):  # quiet
                pass

            def _handle(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                rec = {"method": self.command, "path": self.path,
                       "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body}
                fake.requests.append(rec)
                resp = fake._next(self.command, self.path)
                if resp is DROP:
                    self.close_connection = True
                    return
                status, payload = resp
                if isinstance(payload, (bytes, bytearray)):
                    data, ctype = bytes(payload), "image/png"
                else:
                    data, ctype = json.dumps(payload).encode(), "application/json"
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = _handle

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05},
                         daemon=True).start()

    def route(self, method, path, *responses):
        self.routes[(method, path)] = list(responses)

    def _next(self, method, path):
        queue = self.routes.get((method, path))
        if queue is None:
            queue = self.routes.get((method, path.split("?")[0]))
        if queue is None:
            if "/bot" in path:
                return 200, {"ok": True, "result": {"message_id": 77}}
            return 404, {"error": f"no route {method} {path}"}
        return queue.pop(0) if len(queue) > 1 else queue[0]

    def calls(self, method=None, path=None):
        return [r for r in self.requests
                if (method is None or r["method"] == method)
                and (path is None or r["path"].split("?")[0] == path)]

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def parse_multipart(rec) -> dict:
    """{name: (filename, bytes)} from a multipart body."""
    raw = (f"Content-Type: {rec['headers']['content-type']}\r\n\r\n").encode() + rec["body"]
    msg = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(raw)
    out = {}
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        out[name] = (part.get_filename(), part.get_payload(decode=True))
    return out


A = "/api/ext/v1"
ETA = {"immediate": False, "at": "2026-11-08T20:34:00.000Z",
       "text": "device is asleep, will show around 21:34"}


def note(mid, text, shown=None, archived=None):
    return {"id": mid, "text": text, "sender": "Alex", "title": None,
            "created_at": "2026-11-08T11:02:03.000Z", "shown_at": shown, "archived_at": archived}


class PluginTestCase(unittest.TestCase):
    ENV_KEYS = ("EINK_BASE", "EINK_TOKEN", "TELEGRAM_BOT_TOKEN", "NO_PROXY", "no_proxy",
                "EINK_TZ", "EINK_STEPS_SCRIPT", "EINK_SENDER")

    def setUp(self):
        self.srv = FakeServer()
        self._env = {k: os.environ.get(k) for k in self.ENV_KEYS}
        for k in ("EINK_TZ", "EINK_STEPS_SCRIPT", "EINK_SENDER"):
            os.environ.pop(k, None)
        os.environ["EINK_BASE"] = self.srv.url
        os.environ["EINK_TOKEN"] = TOKEN
        os.environ["TELEGRAM_BOT_TOKEN"] = "123:tg"
        # Telegram calls go through plain urlopen: keep the local server off the system proxy.
        os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1,localhost"
        self.tmp = tempfile.TemporaryDirectory()
        self._orig = {k: getattr(plugin, k) for k in ("ENV_FILE", "RETRY_DELAY", "TELEGRAM_API", "_spawn", "_now")}
        plugin.ENV_FILE = os.path.join(self.tmp.name, "missing.env")
        plugin.RETRY_DELAY = 0
        plugin.TELEGRAM_API = self.srv.url
        plugin._now = lambda: NOW
        plugin._gateway_state.update(adapter=None, session_key=None, chat_id=None)
        CLARIFY.response = None

    def tearDown(self):
        self.srv.stop()
        self.tmp.cleanup()
        for k, v in self._orig.items():
            setattr(plugin, k, v)
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def eink(self, args: str) -> str:
        return asyncio.run(plugin._handle_eink(args))


class BoardTests(PluginTestCase):
    def test_add_note_sends_bearer_idempotency_and_eta(self):
        self.srv.route("POST", f"{A}/board", (201, {"message": note(22, "Buy milk"), "display_eta": ETA}))
        out = self.eink("Buy milk")
        self.assertIn("#22", out)
        self.assertIn("Device is asleep, will show around 21:34.", out)
        self.assertNotIn("next wake-up", out)
        (req,) = self.srv.calls("POST", f"{A}/board")
        self.assertEqual(req["headers"]["authorization"], f"Bearer {TOKEN}")
        uuid.UUID(req["headers"]["idempotency-key"])  # valid uuid4
        self.assertEqual(json.loads(req["body"]), {"text": "Buy milk", "sender": "Alex"})

    def test_add_note_too_long(self):
        out = self.eink("x" * 601)
        self.assertIn("the maximum is 600", out)
        self.assertEqual(self.srv.requests, [])

    def test_list(self):
        self.srv.route("GET", f"{A}/board", (200, {"count": 2, "messages": [
            note(5, "Second", shown=None), note(3, "First\nline", shown="2026-11-08T11:05:00Z")]}))
        out = self.eink("list")
        self.assertIn("(2; shown 1)", out)
        self.assertLess(out.index("#3 First line"), out.index("#5 Second"))
        self.assertIn("✅ #3", out)
        self.assertIn("⏳ #5", out)
        (req,) = self.srv.calls("GET", f"{A}/board")
        self.assertNotIn("idempotency-key", req["headers"])

    def test_list_empty(self):
        self.srv.route("GET", f"{A}/board", (200, {"count": 0, "messages": []}))
        self.assertEqual(self.eink("list"), "🖥 There are no notes on the display.")

    def test_history(self):
        self.srv.route("GET", f"{A}/board/history", (200, {"messages": [
            note(9, "New"), note(8, "Old", shown="2026-11-08T10:00:00Z", archived="2026-11-08T12:00:00Z")]}))
        out = self.eink("history")
        self.assertIn("#9 New", out)
        self.assertIn("#8 Old · done", out)
        self.assertEqual(self.srv.requests[0]["path"], f"{A}/board/history?limit=8")

    def test_archive_and_404(self):
        self.srv.route("POST", f"{A}/board/12/archive", (200, {"archived": 1, "messages": [note(12, "a")],
                                                               "display_eta": {"text": "on USB, within seconds"}}))
        self.assertEqual(self.eink("done 12"), "✅ Note #12 \"a\" — done. On USB, within seconds.")
        req = self.srv.calls("POST", f"{A}/board/12/archive")[0]
        self.assertIn("idempotency-key", req["headers"])
        # an empty POST goes as JSON {} – otherwise urllib would add x-www-form-urlencoded (server 415)
        self.assertEqual(req["body"], b"{}")
        self.assertEqual(req["headers"].get("content-type"), "application/json")
        self.srv.route("POST", f"{A}/board/13/archive", (404, {"error": "not found"}))
        self.assertEqual(self.eink("archive 13"), "❌ Note #13 does not exist or is already done.")

    def test_only_and_404(self):
        self.srv.route("POST", f"{A}/board/4/only", (200, {"archived": 3, "kept": 4, "messages": []}))
        out = self.eink("only 4")
        self.assertIn("#4 — kept as the only one on the board (3 marked as done)", out)
        self.srv.route("POST", f"{A}/board/5/only", (404, {"error": "not found"}))
        self.assertEqual(self.eink("keep 5"), "❌ Note #5 does not exist or is already done.")

    def test_clear_with_confirmation_buttons(self):
        adapter = types.SimpleNamespace(_clarify_state={})
        plugin._gateway_state.update(adapter=adapter, session_key="s1", chat_id="42")
        CLARIFY.response = "✅ Yes, clear"
        self.srv.route("POST", f"{A}/board/clear", (200, {"archived": 3, "messages": []}))
        out = self.eink("clear")
        self.assertEqual(out, "✅ Board cleared — 3 notes marked as done.")
        clarify_id = CLARIFY.registered[-1]["clarify_id"]
        self.assertEqual(adapter._clarify_state[clarify_id], "s1")
        tg = self.srv.calls("POST", "/bot123:tg/sendMessage")[0]
        kb = json.loads(tg["body"])["reply_markup"]["inline_keyboard"]
        self.assertEqual(kb[0][0]["callback_data"], f"cl:{clarify_id}:0")

    def test_clear_empty_and_cancelled(self):
        self.srv.route("POST", f"{A}/board/clear", (200, {"archived": 0, "messages": []}))
        self.assertEqual(plugin._clear_board(), "🖥 The board is already empty.")
        # without an adapter (no buttons) nothing is cleared
        self.assertEqual(self.eink("clear"), "🖥 Cancelled.")
        self.assertEqual(len(self.srv.calls("POST", f"{A}/board/clear")), 1)

    def test_pick_message_buttons(self):
        adapter = types.SimpleNamespace(_clarify_state={})
        plugin._gateway_state.update(adapter=adapter, session_key="s1", chat_id="42")
        self.srv.route("GET", f"{A}/board", (200, {"count": 1, "messages": [note(7, "Trash")]}))
        self.srv.route("POST", f"{A}/board/7/archive", (200, {"archived": 1, "messages": []}))
        CLARIFY.response = "✅ Done #7 Trash"
        self.assertEqual(self.eink("✅ Mark a note as done"), "✅ Note #7 — done.")

    def test_menu_without_adapter_returns_help(self):
        self.assertEqual(self.eink(""), plugin.HELP_TEXT)

    def test_help_lists_english_commands(self):
        out = self.eink("help")
        for word in ("list", "done 12", "only 12", "clear", "message", "cancel", "page", "refresh",
                     "steps", "history", "status"):
            self.assertIn(f"`/eink {word}", out)


class DisplayTests(PluginTestCase):
    STATUS = {
        "devices": [{"id": "d1", "name": "eink", "online": True, "usb": False, "battery_pct": 92,
                     "battery_mv": 4128, "temp_c": 23.8, "humidity": 40.1,
                     "last_seen_at": "2026-11-08T10:00:00Z", "next_wake_at": "2026-11-08T20:34:00Z",
                     "shown_at": "2026-11-08T10:00:30Z",
                     "showing": {"kind": "board", "title": "Board"}, "display_eta": ETA}],
        "board": {"count": 2},
        "message": {"id": "m_1", "kind": "text", "title": "Dinner is ready", "status": "shown",
                    "until_ack": False, "ends_at": "2026-11-08T20:00:00Z"},
    }

    def test_status(self):
        self.srv.route("GET", f"{A}/status", (200, self.STATUS))
        out = self.eink("status")
        self.assertIn("📺 eink: Board", out)
        self.assertIn("(drawn 11:00)", out)  # Europe/Berlin
        self.assertIn("🟢 online", out)
        self.assertIn("🔋 battery 92 %", out)
        self.assertIn("⏰ wakes up around 21:34", out)
        self.assertNotIn("should have woken up", out)
        self.assertIn("📋 Notes on the board: 2", out)
        self.assertIn("\"Dinner is ready\" (shown, until 21:00)", out)

    def test_status_usb_offline_no_message(self):
        st = json.loads(json.dumps(self.STATUS))
        st["devices"][0].update(usb=True, online=False)
        st["message"] = None
        self.srv.route("GET", f"{A}/status", (200, st))
        out = self.eink("status")
        self.assertIn("🔴 offline, last seen", out)
        self.assertIn("🔌 on USB, battery 92 %", out)
        self.assertIn("📣 Active message: none", out)

    def test_status_pending_change_overdue_wake_and_firmware(self):
        st = json.loads(json.dumps(self.STATUS))
        st["devices"][0].update(online=False, usb=False, up_to_date=False, firmware="0.3.0",
                                next_wake_at="2020-01-01T08:00:00Z",
                                display_eta={"immediate": False, "at": None, "text": "device is offline"})
        self.srv.route("GET", f"{A}/status", (200, st))
        out = self.eink("status")
        self.assertIn("(last drawn", out)
        self.assertIn("⏳ the change is not on the display yet – device is offline", out)
        self.assertIn("⏰ should have woken up at 1 Jan 09:00", out)
        self.assertNotIn("wakes up around", out)
        self.assertIn("firmware 0.3.0", out)

    def test_401_message(self):
        self.srv.route("GET", f"{A}/status", (401, {"error": "invalid token"}))
        out = self.eink("status")
        self.assertEqual(out, "❌ Invalid EINK_TOKEN – it must be in EXT_API_TOKENS on the inkhub server "
                              "(name:token).")

    def test_403_and_503_messages(self):
        self.srv.route("POST", f"{A}/refresh", (403, {"error": "scope"}))
        self.assertIn("scope write", self.eink("refresh"))
        self.srv.route("POST", f"{A}/refresh", (503, {"error": "not configured"}))
        self.assertIn("EXT_API_TOKENS", self.eink("refresh"))
        self.assertEqual(len(self.srv.calls("POST", f"{A}/refresh")), 3)  # 403 once, 503 twice

    def test_network_error_message(self):
        os.environ["EINK_BASE"] = "http://127.0.0.1:9"  # nothing listens there
        out = self.eink("list")
        self.assertTrue(out.startswith("❌ The inkhub server is unreachable (http://127.0.0.1:9)"), out)

    def test_missing_token(self):
        os.environ.pop("EINK_TOKEN")
        self.assertEqual(self.eink("Buy milk"), plugin.MISSING_TOKEN)
        self.assertEqual(self.srv.requests, [])

    def test_retry_5xx_same_idempotency_key(self):
        self.srv.route("POST", f"{A}/board", (502, {"error": "bad gateway"}),
                       (201, {"message": note(30, "a"), "display_eta": ETA}))
        out = self.eink("Retry me")
        self.assertIn("#30", out)
        calls = self.srv.calls("POST", f"{A}/board")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["headers"]["idempotency-key"], calls[1]["headers"]["idempotency-key"])

    def test_retry_network_drop_same_idempotency_key(self):
        self.srv.route("POST", f"{A}/show", DROP, (201, {"message": {"id": "m_2"}, "display_eta": ETA}))
        out = self.eink("message Dinner is ready")
        self.assertIn("for 60 min", out)
        calls = self.srv.calls("POST", f"{A}/show")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["headers"]["idempotency-key"], calls[1]["headers"]["idempotency-key"])
        self.assertEqual(json.loads(calls[1]["body"]), {"text": "Dinner is ready", "duration_min": 60})

    def test_no_second_retry(self):
        self.srv.route("POST", f"{A}/board", (500, {"error": "x"}))
        out = self.eink("hello")
        self.assertEqual(out, "❌ The inkhub server returned HTTP 500: x")
        self.assertEqual(len(self.srv.calls("POST", f"{A}/board")), 2)

    def test_page_ok_and_404(self):
        self.srv.route("POST", f"{A}/show", (201, {"message": {"id": "m_3", "title": "Weather"},
                                                   "display_eta": ETA}))
        out = self.eink("page Weather")
        self.assertIn("📄 Page \"Weather\"", out)
        self.assertEqual(json.loads(self.srv.calls("POST", f"{A}/show")[0]["body"]), {"page": "Weather"})
        self.srv.route("POST", f"{A}/show", (404, {"error": "unknown page"}))
        self.srv.route("GET", f"{A}/pages", (200, {"pages": [{"id": "p1", "name": "Calendar"}]}))
        out = self.eink("Page Nothing")
        self.assertEqual(out, "❌ Page \"Nothing\" does not exist. Published: Calendar.")

    def test_refresh(self):
        self.srv.route("POST", f"{A}/refresh", (200, {"display_eta": {"immediate": True, "text": "on USB, right away"}}))
        self.assertEqual(self.eink("refresh"), "♻️ The display will refresh (and whiten). On USB, right away.")

    def test_cancel_active_message(self):
        self.srv.route("GET", f"{A}/messages", (200, {"messages": [
            {"id": "m_9", "kind": "text", "title": "Old", "status": "expired"},
            {"id": "m_8", "kind": "image", "title": None, "status": "shown"},
        ]}))
        self.srv.route("POST", f"{A}/messages/m_8/cancel", (200, {"message": {"id": "m_8", "status": "canceled"}}))
        out = self.eink("cancel")
        self.assertEqual(out, "✅ Message \"image\" canceled, the display goes back.")
        self.assertEqual(len(self.srv.calls("POST", f"{A}/messages/m_8/cancel")), 1)

    def test_cancel_nothing_active(self):
        self.srv.route("GET", f"{A}/messages", (200, {"messages": [{"id": "m_1", "status": "acked"}]}))
        self.assertEqual(self.eink("Cancel"), "🖥 There is no active message on the display.")

    def test_steps_without_script(self):
        self.srv.route("GET", f"{A}/steps", (200, {"updated_at": "2026-11-07T20:34:00Z", "people": [
            {"name": "Alex", "steps": 5000, "goal": 10000}]}))
        out = self.eink("steps")
        self.assertIn("(data from 7 Nov 21:34)", out)
        self.assertIn("Alex: 5000 / 10000 (50 %)", out)


class ConfigTests(PluginTestCase):
    def test_token_and_base_from_env_file(self):
        os.environ.pop("EINK_TOKEN")
        os.environ.pop("EINK_BASE")
        env_file = os.path.join(self.tmp.name, ".env")
        with open(env_file, "w", encoding="utf-8") as fh:
            fh.write("# comment\nTELEGRAM_BOT_TOKEN=999:file\n"
                     f'EINK_TOKEN="from-file"\nexport EINK_BASE={self.srv.url}/\n')
        plugin.ENV_FILE = env_file
        self.srv.route("GET", f"{A}/board", (200, {"count": 0, "messages": []}))
        self.eink("list")
        (req,) = self.srv.calls("GET", f"{A}/board")
        self.assertEqual(req["headers"]["authorization"], "Bearer from-file")
        self.assertEqual(plugin._token(), "999:file")  # Telegram token: the file wins

    def test_file_wins_over_env(self):
        # the Hermes container may have a stale value in its environment; .env must win
        env_file = os.path.join(self.tmp.name, ".env")
        with open(env_file, "w", encoding="utf-8") as fh:
            fh.write("EINK_TOKEN=from-file\n")
        plugin.ENV_FILE = env_file
        os.environ["EINK_TOKEN"] = "stale-from-env"
        self.assertEqual(plugin._eink_token(), "from-file")
        # what is not in the file comes from the environment
        self.assertEqual(plugin._base(), self.srv.url)

    def test_default_base(self):
        os.environ.pop("EINK_BASE")
        self.assertEqual(plugin._base(), "https://inkhub.example.com")
        self.assertEqual(plugin._api_url("/status"), "https://inkhub.example.com/api/ext/v1/status")
        self.assertEqual(plugin._api_url("/api/ext/v1/messages/m/preview.png"),
                         "https://inkhub.example.com/api/ext/v1/messages/m/preview.png")

    def test_default_env_file_follows_hermes_home(self):
        old = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = "/srv/hermes"
        try:
            self.assertEqual(plugin._default_env_file(), os.path.join("/srv/hermes", ".env"))
        finally:
            if old is None:
                os.environ.pop("HERMES_HOME")
            else:
                os.environ["HERMES_HOME"] = old

    def test_clean_env_kept(self):
        os.environ["PYTHONPATH"] = "/hermes/venv"
        try:
            env = plugin._clean_env()
        finally:
            os.environ.pop("PYTHONPATH")
        self.assertNotIn("PYTHONPATH", env)
        self.assertEqual(env["PYTHONNOUSERSITE"], "1")


class PhotoTests(PluginTestCase):
    PNG = b"\x89PNG\r\n\x1a\nfake-preview"

    def setUp(self):
        super().setUp()
        self.photo = os.path.join(self.tmp.name, "img_abc.jpg")
        with open(self.photo, "wb") as fh:
            fh.write(b"\xff\xd8\xff\xe0fake-jpeg")
        self.spawned = []
        plugin._spawn = lambda fn, *a: (self.spawned.append(a), fn(*a))
        self.srv.route("POST", f"{A}/images", (201, {
            "id": "m_img", "message": {"id": "m_img", "kind": "image"},
            "preview_url": f"{A}/images/m_img/preview.png", "display_eta": ETA}))
        self.srv.route("GET", f"{A}/images/m_img/preview.png", (200, self.PNG))

    def event(self, text, *, mtype=MessageType.PHOTO, media=None, types_=None, platform=Platform.TELEGRAM):
        src = types.SimpleNamespace(platform=platform, chat_id=4242, thread_id=None)
        return types.SimpleNamespace(text=text, message_type=mtype, source=src,
                                     media_urls=[self.photo] if media is None else media,
                                     media_types=types_ if types_ is not None else ["image/jpeg"])

    def gateway(self, allowed=True):
        g = types.SimpleNamespace(adapters={Platform.TELEGRAM: types.SimpleNamespace(_clarify_state={})})
        g._session_key_for_source = lambda source: "sess"
        g._is_user_authorized_for_source = lambda source: allowed
        return g

    def test_photo_upload_multipart_and_preview(self):
        out = plugin._on_pre_gateway_dispatch(event=self.event("/eink From the trip"), gateway=self.gateway())
        self.assertEqual(out["action"], "skip")
        (up,) = self.srv.calls("POST", f"{A}/images")
        self.assertEqual(up["headers"]["authorization"], f"Bearer {TOKEN}")
        self.assertIn("idempotency-key", up["headers"])
        parts = parse_multipart(up)
        self.assertEqual(parts["caption"][1].decode("utf-8"), "From the trip")
        self.assertEqual(parts["file"], ("img_abc.jpg", b"\xff\xd8\xff\xe0fake-jpeg"))
        self.assertEqual(len(self.srv.calls("GET", f"{A}/images/m_img/preview.png")), 1)
        (tg,) = self.srv.calls("POST", "/bot123:tg/sendPhoto")
        tg_parts = parse_multipart(tg)
        self.assertEqual(tg_parts["chat_id"][1], b"4242")
        self.assertEqual(tg_parts["photo"][1], self.PNG)
        self.assertIn("Device is asleep, will show around 21:34.", tg_parts["caption"][1].decode("utf-8"))
        self.assertEqual(plugin._gateway_state["chat_id"], "4242")

    def test_photo_without_caption_text(self):
        out = plugin._on_pre_gateway_dispatch(event=self.event("/eink@HermesBot"), gateway=self.gateway())
        self.assertEqual(out["action"], "skip")
        parts = parse_multipart(self.srv.calls("POST", f"{A}/images")[0])
        self.assertNotIn("caption", parts)
        self.assertIn("file", parts)

    def test_photo_sent_as_document(self):
        ev = self.event("/eink", mtype=MessageType.DOCUMENT, types_=["image/png"])
        self.assertEqual(plugin._on_pre_gateway_dispatch(event=ev, gateway=self.gateway())["action"], "skip")

    def test_preview_fails_falls_back_to_text(self):
        self.srv.route("GET", f"{A}/images/m_img/preview.png", (500, {"error": "x"}))
        plugin._on_pre_gateway_dispatch(event=self.event("/eink"), gateway=self.gateway())
        self.assertEqual(self.srv.calls("POST", "/bot123:tg/sendPhoto"), [])
        (msg,) = self.srv.calls("POST", "/bot123:tg/sendMessage")
        self.assertIn("The photo goes to the display", json.loads(msg["body"])["text"])

    def test_upload_error_is_reported_to_chat(self):
        self.srv.route("POST", f"{A}/images", (401, {"error": "bad"}))
        plugin._on_pre_gateway_dispatch(event=self.event("/eink"), gateway=self.gateway())
        (msg,) = self.srv.calls("POST", "/bot123:tg/sendMessage")
        self.assertIn("Invalid EINK_TOKEN", json.loads(msg["body"])["text"])

    def test_ignored_cases(self):
        g = self.gateway()
        cases = [
            self.event("nice photo"),                        # caption is not /eink
            self.event("/einkx"),                            # another command
            self.event("/eink", media=[], types_=[]),        # no photo
            self.event("/eink", platform=Platform.WHATSAPP),
        ]
        for ev in cases:
            self.assertIsNone(plugin._on_pre_gateway_dispatch(event=ev, gateway=g))
        self.assertIsNone(plugin._on_pre_gateway_dispatch(event=self.event("/eink"),
                                                          gateway=self.gateway(allowed=False)))
        g2 = self.gateway()
        del g2._is_user_authorized_for_source  # no authorization method = fail-closed
        self.assertIsNone(plugin._on_pre_gateway_dispatch(event=self.event("/eink"), gateway=g2))
        self.assertEqual(self.srv.requests, [])
        self.assertEqual(self.spawned, [])


class RegisterAndToolTests(PluginTestCase):
    def test_register(self):
        calls = {"command": [], "hook": [], "tool": []}
        ctx = types.SimpleNamespace(
            register_command=lambda name, **kw: calls["command"].append((name, kw)),
            register_hook=lambda name, cb: calls["hook"].append(name),
            register_tool=lambda **kw: calls["tool"].append(kw),
        )
        plugin.register(ctx)
        (name, kw), = calls["command"]
        self.assertEqual(name, "eink")
        self.assertEqual(kw["args_hint"], "")
        self.assertEqual(calls["hook"], ["pre_gateway_dispatch"])
        self.assertEqual([t["name"] for t in calls["tool"]],
                         ["eink_board_add", "eink_show_text", "eink_show_image", "eink_status",
                          "eink_board_done"])
        for t in calls["tool"]:
            self.assertEqual(t["toolset"], "eink")
            self.assertEqual(t["schema"]["name"], t["name"])
            self.assertTrue(t["check_fn"]())

    def test_tool_board_add(self):
        self.srv.route("POST", f"{A}/board", (201, {"message": note(40, "x"), "display_eta": ETA}))
        out = json.loads(plugin._tool_board_add({"text": "Call grandma"}, task_id="t"))
        self.assertEqual(out["result"]["id"], 40)
        self.assertEqual(json.loads(self.srv.requests[0]["body"])["sender"], "Hermes")

    def test_tool_show_text_duration(self):
        self.srv.route("POST", f"{A}/show", (201, {"message": {"id": "m_5", "ends_at": "x"}, "display_eta": ETA}))
        plugin._tool_show_text({"text": "Hi", "duration_min": 30, "template": "notice"})
        plugin._tool_show_text({"text": "Hi", "until": "evening", "duration_min": 30})
        bodies = [json.loads(r["body"]) for r in self.srv.calls("POST", f"{A}/show")]
        self.assertEqual(bodies[0], {"text": "Hi", "duration_min": 30, "template": "notice"})
        self.assertEqual(bodies[1], {"text": "Hi", "until": "evening"})

    def test_tool_show_image_url(self):
        self.srv.route("POST", f"{A}/images", (201, {"id": "m_6", "preview_url": f"{A}/images/m_6/preview.png",
                                                     "display_eta": ETA}))
        out = json.loads(plugin._tool_show_image({"url": "https://example.com/a.jpg", "caption": "Map"}))
        self.assertEqual(out["result"]["preview_url"], f"{self.srv.url}{A}/images/m_6/preview.png")
        self.assertEqual(json.loads(self.srv.requests[0]["body"]),
                         {"url": "https://example.com/a.jpg", "caption": "Map"})
        self.assertIn("error", json.loads(plugin._tool_show_image({"url": "http://x"})))

    def test_tool_status_and_done(self):
        self.srv.route("GET", f"{A}/status", (200, DisplayTests.STATUS))
        self.srv.route("GET", f"{A}/board", (200, {"count": 1, "messages": [note(3, "Trash")]}))
        out = json.loads(plugin._tool_status({}))["result"]
        self.assertIn("battery 92 %", out["text"])
        self.assertEqual(out["board"], [{"id": 3, "text": "Trash", "sender": "Alex"}])
        self.srv.route("POST", f"{A}/board/clear", (200, {"archived": 1, "messages": []}))
        self.assertEqual(json.loads(plugin._tool_board_done({}))["result"], {"archived": 1})
        self.srv.route("POST", f"{A}/board/9/archive", (404, {"error": "nf"}))
        self.assertIn("#9", json.loads(plugin._tool_board_done({"id": 9}))["error"])

    def test_tool_error_401(self):
        self.srv.route("POST", f"{A}/board", (401, {"error": "bad"}))
        out = json.loads(plugin._tool_board_add({"text": "x"}))
        self.assertTrue(out["error"].startswith("Invalid EINK_TOKEN"))


if __name__ == "__main__":
    unittest.main()
