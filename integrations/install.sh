#!/usr/bin/env bash
# Deploys the Hermes eink plugin and push_steps.py into the Hermes container.
#
# Run as a user in the docker group from a clone of the inkhub repo:
#     integrations/install.sh --base https://inkhub.example.com --dry-run   # only prints what it would do
#     integrations/install.sh --base https://inkhub.example.com             # real run
#
# Steps: checks (running container, EINK_TOKEN, EINK_BASE) → backup and copy of the plugin
# to $HERMES_HOME/plugins/eink/ → backup and copy of $HERMES_HOME/scripts/push_steps.py →
# gateway restart via s6-svc. Without EINK_TOKEN it stops before changing anything.
set -euo pipefail

CONTAINER="${HERMES_CONTAINER:-hermes}"
DRY_RUN=0
EXPECTED_BASE="${EINK_EXPECTED_BASE:-}"
HERMES_DIR="${HERMES_HOME_DIR:-}"
GATEWAY_SERVICE="/run/service/gateway-default"
PLUGIN_FILES=(__init__.py plugin.yaml README.md CHANGELOG.md)

usage() {
  cat <<'EOF'
Usage: integrations/install.sh [--dry-run] [--container NAME] [--base URL] [--hermes-home DIR]

  --dry-run           changes nothing, only prints the steps (the checks run for real)
  --container NAME    Hermes container (default: hermes, or $HERMES_CONTAINER)
  --base URL          expected EINK_BASE, e.g. https://inkhub.example.com (or $EINK_EXPECTED_BASE)
  --hermes-home DIR   Hermes data directory in the container (default: HERMES_HOME of the container)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --container) CONTAINER="${2:?--container needs a name}"; shift ;;
    --base) EXPECTED_BASE="${2:?--base needs a URL}"; shift ;;
    --hermes-home) HERMES_DIR="${2:?--hermes-home needs a directory}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done
EXPECTED_BASE="${EXPECTED_BASE%/}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_SRC="$SCRIPT_DIR/hermes-plugin/eink"
STEPS_SRC="$SCRIPT_DIR/scripts/push_steps.py"
STAMP="$(date +%Y%m%d-%H%M%S)"

say()  { printf '%s\n' "$*"; }
warn() { printf '! %s\n' "$*" >&2; }
die()  { printf '✗ %s\n' "$*" >&2; exit 1; }

# Changes state: in --dry-run it is only printed.
run() {
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    printf '+ %s\n' "$*"
    "$@"
  fi
}

# Read-only: runs in --dry-run too.
in_container() { docker exec "$CONTAINER" sh -c "$1"; }

# ── 0. checks ───────────────────────────────────────────────────────────────
command -v docker >/dev/null || die "docker is not in PATH"
for f in "${PLUGIN_FILES[@]}"; do
  [[ -f "$PLUGIN_SRC/$f" ]] || die "missing $PLUGIN_SRC/$f (are you running it from a clone of the inkhub repo?)"
done
[[ -f "$STEPS_SRC" ]] || die "missing $STEPS_SRC"

running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)"
[[ "$running" == "true" ]] || die "container '$CONTAINER' is not running (docker ps)"
say "✓ container $CONTAINER is running"

if [[ -z "$HERMES_DIR" ]]; then
  HERMES_DIR="$(in_container 'printf %s "${HERMES_HOME:-}"' || true)"
fi
[[ -n "$HERMES_DIR" ]] || die "the container has no HERMES_HOME; pass --hermes-home DIR"
HERMES_DIR="${HERMES_DIR%/}"
REMOTE_ENV="$HERMES_DIR/.env"
REMOTE_PLUGIN="$HERMES_DIR/plugins/eink"
REMOTE_STEPS="$HERMES_DIR/scripts/push_steps.py"
say "✓ Hermes data directory: $HERMES_DIR"

# EINK_TOKEN: in the container environment or in $REMOTE_ENV (the plugin reads both).
if in_container "[ -n \"\${EINK_TOKEN:-}\" ] || grep -Eq '^(export +)?EINK_TOKEN=.+' $REMOTE_ENV"; then
  say "✓ EINK_TOKEN is set"
else
  cat >&2 <<EOF
✗ EINK_TOKEN is missing in $REMOTE_ENV. Nothing was changed or restarted.

  1. Generate a token (openssl rand -hex 32) and add it to EXT_API_TOKENS on the inkhub server (hermes:<token>).
  2. Add it to the .env in the container (one line, no spaces around =):

       docker exec -it $CONTAINER sh -c 'printf "\\nEINK_TOKEN=%s\\n" "<token>" >> $REMOTE_ENV'

     or by hand in an editor: EINK_TOKEN=<token>
  3. Run again: integrations/install.sh
EOF
  exit 1
fi

# EINK_BASE: the plugin and push_steps.py read $REMOTE_ENV first, the environment second.
# If the container environment holds a stale value, $REMOTE_ENV must have the right one.
env_base="$(in_container 'printf %s "${EINK_BASE:-}"' || true)"
file_base="$(in_container "grep -E '^(export +)?EINK_BASE=' $REMOTE_ENV 2>/dev/null | tail -n1 | cut -d= -f2-" || true)"
file_base="${file_base//\"/}"; file_base="${file_base//\'/}"
if [[ -n "$EXPECTED_BASE" ]]; then
  if [[ -n "$file_base" && "${file_base%/}" != "$EXPECTED_BASE" ]]; then
    die "$REMOTE_ENV has EINK_BASE=$file_base. Set it to $EXPECTED_BASE."
  fi
  if [[ -z "$file_base" && -n "$env_base" && "${env_base%/}" != "$EXPECTED_BASE" ]]; then
    die "the container environment has EINK_BASE=$env_base and $REMOTE_ENV has none.
  Add the line EINK_BASE=$EXPECTED_BASE to $REMOTE_ENV (the file wins over the environment)."
  fi
  if [[ -n "$env_base" && "${env_base%/}" != "$EXPECTED_BASE" ]]; then
    warn "the container environment has EINK_BASE=$env_base – ignored, $REMOTE_ENV wins."
  fi
elif [[ -z "$file_base" && -z "$env_base" ]]; then
  die "EINK_BASE is set neither in $REMOTE_ENV nor in the container environment.
  Add EINK_BASE=<your inkhub server> to $REMOTE_ENV (or pass --base URL)."
fi
say "✓ EINK_BASE: ${file_base:-${env_base:-$EXPECTED_BASE}}"

# Optional steps script for /eink steps (EINK_STEPS_SCRIPT, not in the repo).
steps_script="$(in_container "grep -E '^(export +)?EINK_STEPS_SCRIPT=' $REMOTE_ENV 2>/dev/null | tail -n1 | cut -d= -f2-" || true)"
steps_script="${steps_script//\"/}"; steps_script="${steps_script//\'/}"
[[ -n "$steps_script" ]] || steps_script="$(in_container 'printf %s "${EINK_STEPS_SCRIPT:-}"' || true)"
if [[ -n "$steps_script" ]] && ! in_container "[ -x '$steps_script' ]"; then
  warn "EINK_STEPS_SCRIPT=$steps_script does not exist or is not executable — /eink steps runs it before GET /steps"
fi

# File owner the same as the target directory (docker cp writes as root).
owner="$(in_container "stat -c %u:%g $HERMES_DIR/plugins 2>/dev/null || stat -c %u:%g $HERMES_DIR 2>/dev/null || echo 0:0")"

# ── 1. plugin ───────────────────────────────────────────────────────────────
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
for f in "${PLUGIN_FILES[@]}"; do cp "$PLUGIN_SRC/$f" "$stage/"; done

if in_container "[ -d $REMOTE_PLUGIN ]"; then
  backup="$REMOTE_PLUGIN.bak-$STAMP"
  run docker exec "$CONTAINER" cp -a "$REMOTE_PLUGIN" "$backup"
  # The backup has the same plugin name in plugin.yaml; so that Hermes does not load it
  # instead of the new version, rename the manifest in the backup (rollback restores it, see README).
  run docker exec "$CONTAINER" mv "$backup/plugin.yaml" "$backup/plugin.yaml.off"
  run docker exec "$CONTAINER" rm -rf "$REMOTE_PLUGIN"
  say "  plugin backup: $backup"
else
  say "  plugin is not installed yet, no backup"
fi
run docker exec "$CONTAINER" mkdir -p "$REMOTE_PLUGIN"
run docker cp "$stage/." "$CONTAINER:$REMOTE_PLUGIN/"
run docker exec "$CONTAINER" chown -R "$owner" "$REMOTE_PLUGIN"
run docker exec "$CONTAINER" chmod -R u=rwX,go=rX "$REMOTE_PLUGIN"

# ── 2. push_steps.py ────────────────────────────────────────────────────────
if in_container "[ -f $REMOTE_STEPS ]"; then
  run docker exec "$CONTAINER" cp -a "$REMOTE_STEPS" "$REMOTE_STEPS.bak-$STAMP"
  say "  script backup: $REMOTE_STEPS.bak-$STAMP"
fi
run docker exec "$CONTAINER" mkdir -p "$(dirname "$REMOTE_STEPS")"
run docker cp "$STEPS_SRC" "$CONTAINER:$REMOTE_STEPS"
run docker exec "$CONTAINER" chown "$owner" "$REMOTE_STEPS"
run docker exec "$CONTAINER" chmod 755 "$REMOTE_STEPS"

# ── 3. gateway restart (plugins are loaded at start) ────────────────────────
run docker exec "$CONTAINER" sh -c \
  "S=\$(command -v s6-svc || ls /package/admin/s6-*/command/s6-svc 2>/dev/null | head -n1); \
   [ -n \"\$S\" ] || { echo 's6-svc not found' >&2; exit 1; }; \"\$S\" -r $GATEWAY_SERVICE"

done_note=""
[[ $DRY_RUN -eq 1 ]] && done_note=" (dry-run, nothing changed)"
cat <<EOF

Done${done_note}.

Check:
  1. docker logs --since 2m $CONTAINER 2>&1 | grep -i eink     # no errors while loading
  2. In Telegram: /eink status     → display status, battery, when it wakes up
  3. In Telegram: /eink            → menu with buttons
  4. Steps dry run (optional): docker exec $CONTAINER <venv>/bin/python $REMOTE_STEPS --dry-run

Rollback: integrations/README.md, section "Rollback".
EOF
