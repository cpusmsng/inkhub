#!/usr/bin/env python3
"""Collects daily steps and sends them to the e-ink display.

Runs on the HERMES side (where the Garmin tokens are), not in the inkhub container.

Two sources:
  * you     — the garth client inside GarminJrClient, the regular Connect API
  * kids    — the family vivokid leaderboard (one request for all of them)

Run it with a venv that has garminconnect/garth and the `garmin_jr` component
(from the Garmin Jr. Home Assistant integration, path in GARMIN_JR_DIR):
    <venv>/bin/python push_steps.py --dry-run

It sends `POST {EINK_BASE}/api/ext/v1/steps` with `Authorization: Bearer <EINK_TOKEN>`
(contract: docs/API-EXT.md in the inkhub repo), payload `{"people": [...]}`.
EINK_BASE and EINK_TOKEN come from the Hermes .env file (like the eink plugin), otherwise
from the environment; the default EINK_BASE is the placeholder https://inkhub.example.com.

Since the inkhub server has its own Garmin connector (Data sources → Connectors), this
script is only needed if you do not use the connector.
"""

from __future__ import annotations

import argparse
import datetime
import json
import time
import os
import sys

# Garmin goes directly, not through a SOCKS tunnel. This must happen before
# requests is imported — otherwise the session reads the proxy from the environment.
for _k in ("ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY",
           "all_proxy", "http_proxy", "https_proxy"):
    os.environ.pop(_k, None)

import requests  # noqa: E402

# Hermes data directory (the Hermes container sets HERMES_HOME)
DATA_DIR = os.environ.get("HERMES_HOME") or os.path.expanduser("~/.hermes")

# garmin_jr component (GarminJrClient) — a directory with garmin_client.py
for _p in (os.environ.get("GARMIN_JR_DIR", ""),):
    if _p and _p not in sys.path:
        sys.path.insert(0, _p)

CREDS = os.environ.get("GARMIN_CREDS", os.path.join(DATA_DIR, "garmin_credentials.json"))
TOKENS = os.environ.get("GARMIN_TOKENS", os.path.join(DATA_DIR, "garmin_tokens.json"))

ENV_FILE = os.environ.get("EINK_ENV_FILE") or os.path.join(DATA_DIR, ".env")


def _env_file_value(name: str) -> str:
    """KEY=VALUE value from ENV_FILE (same rules as the eink plugin)."""
    try:
        with open(ENV_FILE, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("export "):
                    line = line[len("export "):].strip()
                if line.startswith(f"{name}="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def _setting(name: str, default: str = "") -> str:
    # the file wins: the container environment may hold a stale EINK_BASE
    return _env_file_value(name) or (os.environ.get(name) or "").strip() or default


# The inkhub server also goes directly: the proxy variables are already cleared above.
EINK_BASE = _setting("EINK_BASE", "https://inkhub.example.com").rstrip("/")
EINK_TOKEN = _setting("EINK_TOKEN")

ME = os.environ.get("GARMIN_ME", "Alex")
# when Garmin returns no goal; deliberately not 7500, so the default cannot be mistaken
# for a real value from the watch
DEFAULT_GOAL = int(os.environ.get("STEP_GOAL_DEFAULT", "8000"))
# optional goal overrides by name: {"Alex":10000,"Anna":8000}
GOALS = json.loads(os.environ.get("STEP_GOALS", "{}"))
# optional renaming of kids by Garmin id: {"12345678":"Anna"}
RENAME = json.loads(os.environ.get("STEP_NAMES", "{}"))

# "today" in local time, not the container's (it runs in UTC: after midnight it would ask
# for yesterday's steps until 1:00/2:00 and send them as today's)
STEPS_TZ = os.environ.get("STEPS_TZ", "Europe/Berlin")


def _today(tz_name: str = STEPS_TZ) -> str:
    try:
        from zoneinfo import ZoneInfo
        return datetime.datetime.now(ZoneInfo(tz_name)).date().isoformat()
    except Exception:  # noqa: BLE001 — missing tzdata: better the container date than a crash
        return datetime.date.today().isoformat()


TODAY = _today()


def log(msg: str) -> None:
    print(msg, flush=True)


# ── login ───────────────────────────────────────────────────────────────────
def make_client():
    """Returns a logged-in GarminJrClient. Logs in only if the token does not work.

    Garmin answers repeated logins from one IP with 429 and keeps it up for hours,
    so a fresh login is the last resort.
    """
    from garmin_client import GarminJrClient

    token_data = None
    if os.path.exists(TOKENS):
        try:
            token_data = json.load(open(TOKENS))
        except (json.JSONDecodeError, OSError) as err:
            log(f"! cannot read the token ({err}), using the password")

    if token_data:
        client = GarminJrClient(token_data=token_data)
        try:
            if client.validate_session():
                log("token valid, not logging in")
                return client
        except Exception as err:  # noqa: BLE001
            log(f"! validate_session failed: {err}")
        log("token invalid")

    creds = json.load(open(CREDS))
    client = GarminJrClient(email=creds["email"], password=creds["password"])
    client.login_sync()
    log("logged in with the password")
    try:
        with open(TOKENS, "w") as fh:
            json.dump(client.get_token_data(), fh)
        os.chmod(TOKENS, 0o600)
        log(f"token saved to {TOKENS}")
    except OSError as err:
        log(f"! could not save the token: {err}")
    return client


# ── sources ─────────────────────────────────────────────────────────────────
LEADERBOARD_RETRY_S = 8


def _summary_steps(summary: dict) -> int | None:
    """Steps from a kid's daily summary (Garmin does not document the key name)."""
    for key in ("totalSteps", "steps", "stepCount", "dailySteps"):
        value = summary.get(key)
        if isinstance(value, (int, float)):
            return int(value)
    return None


def kids_steps(client) -> list[dict]:
    """Kids' steps from the family daily leaderboard. One request for all kids."""
    from garmin_client import VIVOKID_BASE_URL

    headers = client._get_diauth_headers()

    fam = requests.get(f"{VIVOKID_BASE_URL}/v3/family/info",
                       headers=headers, timeout=15).json()
    kids = fam["families"][0]["kids"]
    if not kids:
        log("! the family has no kids")
        return []
    family_id = kids[0]["familyId"]
    names = {str(k["id"]): k.get("name") or "?" for k in kids}
    log(f"family {family_id}, kids: {', '.join(names.values())}")

    url = f"{VIVOKID_BASE_URL}/v2/leaderboard/daily/{family_id}/{TODAY}"
    rows = None
    # Garmin (Cloudflare) sometimes returns 429 "Just a moment…" – wait once and retry
    for attempt in (1, 2):
        resp = requests.get(url, headers=headers, timeout=15)
        log(f"leaderboard {resp.status_code} {url}")
        if resp.status_code == 200:
            rows = resp.json().get("kidStepsData", [])
            break
        log(f"  body: {resp.text[:120]}")
        if attempt == 1 and resp.status_code in (429, 500, 502, 503, 504):
            time.sleep(LEADERBOARD_RETRY_S)
    if rows is None:
        # fallback: steps from each kid's daily summary (the same request as for the goal);
        # if that fails too, the kid is not sent and the server keeps its last value for today
        log("  leaderboard unavailable, trying the kids' daily summaries")
        rows = [{"id": kid_id, "steps": None} for kid_id in names]

    out = []
    for row in rows:
        kid_id = str(row.get("id"))
        name = RENAME.get(kid_id) or names.get(kid_id) or row.get("displayName") or "?"
        steps = row.get("steps")

        # goal (and in the fallback also the steps) from the daily summary; otherwise the default
        goal = DEFAULT_GOAL
        try:
            s = requests.get(
                f"{VIVOKID_BASE_URL}/v2/activity/summary/kid/{kid_id}/{TODAY}",
                headers=headers, timeout=10)
            if s.status_code == 200:
                summary = s.json()
                found = summary.get("stepsGoal")
                if found:
                    goal = int(found)
                else:
                    # say so — the default could be mistaken for a real value
                    log(f"  summary {name}: stepsGoal missing, using {goal}")
                if steps is None:
                    steps = _summary_steps(summary)
                    if steps is None:
                        log(f"  summary {name}: no steps in it, keys: {sorted(summary)[:20]}")
            else:
                log(f"  summary {name}: HTTP {s.status_code}, using {goal}")
        except requests.RequestException as err:
            log(f"  summary {name} failed ({err}), using {goal}")
        if steps is None:
            log(f"  ! {name}: steps unavailable, not sending (the server keeps the last value for today)")
            continue
        steps = int(steps or 0)

        # a watch that has not synced today reports zero
        if steps == 0:
            log(f"  ! {name} has 0 steps — the watch probably has not synced today")

        out.append({"name": name, "steps": steps, "goal": goal})
    return out


def my_steps(client) -> dict | None:
    """Your own steps via garth, which is already logged in inside the client."""
    g = client.client
    try:
        profile = g.connectapi("/userprofile-service/socialProfile")
        display = profile["displayName"]
        summary = g.connectapi(
            f"/usersummary-service/usersummary/daily/{display}",
            params={"calendarDate": TODAY},
        )
    except Exception as err:  # noqa: BLE001
        log(f"! could not load your own steps: {err}")
        return None

    steps = summary.get("totalSteps")
    if steps is None:
        log(f"! no totalSteps in the summary, keys: {list(summary)[:12]}")
        return None
    return {
        "name": ME,
        "steps": int(steps),
        "goal": int(summary.get("dailyStepGoal") or 10000),
    }


# ── sending ─────────────────────────────────────────────────────────────────
def push(people: list[dict]) -> None:
    resp = requests.post(
        f"{EINK_BASE}/api/ext/v1/steps",
        json={"people": people},
        headers={"Authorization": f"Bearer {EINK_TOKEN}"},
        timeout=15,
    )
    log(f"POST /api/ext/v1/steps -> {resp.status_code} {resp.text[:200]}")
    resp.raise_for_status()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true",
                    help="only print, do not send to the display")
    args = ap.parse_args()

    log(f"date {TODAY} ({STEPS_TZ})")
    client = make_client()

    people: list[dict] = []
    mine = my_steps(client)
    if mine:
        people.append(mine)
    # an error with the kids (Garmin 429, HTML instead of JSON, …) must not drop your own steps;
    # whoever is missing keeps their last value for today on the server
    try:
        people.extend(kids_steps(client))
    except Exception as err:  # noqa: BLE001
        log(f"! kids' steps failed ({type(err).__name__}: {err}), sending without them")

    # goal overrides from the environment win over what Garmin reports
    for p in people:
        if p["name"] in GOALS:
            p["goal"] = int(GOALS[p["name"]])

    if not people:
        log("! no data, sending nothing to the display")
        return 1

    for p in people:
        pct = 100 * p["steps"] // max(1, p["goal"])
        log(f"  {p['name']:<12} {p['steps']:>7} / {p['goal']:<7} {pct:>3} %")

    if args.dry_run:
        log("--dry-run, not sending")
        return 0

    if not EINK_TOKEN:
        log(f"! EINK_TOKEN is not set (neither in the environment nor in {ENV_FILE})")
        return 1
    push(people[:6])
    return 0


if __name__ == "__main__":
    sys.exit(main())
