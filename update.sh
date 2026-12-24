#!/usr/bin/env bash
# PUI updater for native macOS and Linux. Preserves architecture; runs smoke suite after.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${PI_CODING_AGENT_DIR:-}" ]; then
  node "$SCRIPT_DIR/lib/pui-config.js" assert-default-profile || exit 1
fi
if [ "${1:-}" != "--apply-staged" ] && [ "${PUI_APPLY_STAGED:-}" != "1" ]; then
  exec node "$SCRIPT_DIR/lib/pui-updater.js" manual "$SCRIPT_DIR"
fi
if [ "${1:-}" = "--apply-staged" ]; then shift; fi
unset PUI_REQUIRE_INSTALLED_IDENTITY
MAC_LOCK=""
MAC_APP_ID=""
MAC_APP="$SCRIPT_DIR/lib/pui-mac-app-mode.js"
release_mac_lock() {
  if [ -n "$MAC_LOCK" ]; then
    node "$MAC_APP" unlock "$MAC_LOCK" "$$"
    MAC_LOCK=""
  fi
}
reject_preflight() {
  if [ -n "$MAC_LOCK" ]; then release_mac_lock; fi
  if [ "${PUI_CAN_DEFER_IDLE:-}" = 1 ]; then
    echo "PUI update aborted before mutation" >&2
    exit 76
  fi
  exit 1
}
trap reject_preflight EXIT
LIB="$SCRIPT_DIR/lib/pui-config.js"
managed_packages="$(node "$SCRIPT_DIR/lib/pui-release.js" effective "$SCRIPT_DIR" piPackages)" || exit 1
STACK="$SCRIPT_DIR/stack.json"
STACK_READER="$SCRIPT_DIR/lib/pui-stack.js"
expand_path() { echo "${1/#\~/$HOME}"; }
jget() { node "$STACK_READER" "$STACK" "$1"; }
pui_fail() { [ "${PUI_FAIL_AT:-}" = "$1" ] && { echo "Injected update failure at $1" >&2; exit 97; }; return 0; }

# npm's bulk-advisory audit POST stalls indefinitely on pi's large package tree;
# every npm child (including the one inside `pi install`) inherits this setting.
export npm_config_audit=false
export npm_config_fund=false

PI_TIMEOUT_SECONDS=120
# Run a network-facing `pi` command with a hard watchdog. `pi` spawns npm
# children that can stall indefinitely on the registry or on file locks; the
# watchdog kills the whole pi process group on timeout so no orphan survives.
run_pi_bounded() {
  local tmp pid watchdog code=0 quiet_success=0
  if [ "${1:-}" = "--quiet-success" ]; then quiet_success=1; shift; fi
  tmp="$(mktemp)"
  set -m
  pi "$@" >"$tmp" 2>&1 &
  pid=$!
  set +m
  (
    for _ in $(seq 1 "$PI_TIMEOUT_SECONDS"); do
      sleep 1
      kill -0 "$pid" 2>/dev/null || exit 0
    done
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
    sleep 15
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null
  ) &
  watchdog=$!
  if wait "$pid"; then code=0; else code=$?; fi
  kill "$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
  if [ "$code" -ne 0 ] || [ "$quiet_success" -eq 0 ]; then
    sed 's/^/    /' "$tmp"
  fi
  rm -f -- "$tmp"
  if [ "$code" -eq 143 ] || [ "$code" -eq 137 ]; then
    echo "  pi $* timed out after ${PI_TIMEOUT_SECONDS}s" >&2
  fi
  return "$code"
}

# ---- OS detection ----
OS_TYPE="$(uname -s)"
case "$OS_TYPE" in
  Darwin) OS_NAME="macOS" ;;
  Linux)  OS_NAME="Linux" ;;
  *) echo "Unsupported OS: $OS_TYPE"; exit 1 ;;
esac

if [ "$OS_NAME" = "macOS" ]; then
  MIN_NODE="$(jget minimumNode)"
  node -e 'process.exit(require(process.argv[1]).compareVersions(process.versions.node, process.argv[2]) < 0 ? 1 : 0)' \
    "$SCRIPT_DIR/lib/pui-release.js" "$MIN_NODE" || { echo "Node >= $MIN_NODE required" >&2; exit 1; }
  for tool in npm git; do
    "$tool" --version >/dev/null || { echo "Update prerequisite failed: $tool" >&2; exit 1; }
  done
  MAC_LOCK="$(node "$MAC_APP" lock update "$$" "$PPID")"
fi
PLIST_LABEL="com.pui.piweb"
PLIST="$HOME/Library/LaunchAgents/${PLIST_LABEL}.plist"
SERVICE_NAME="pui-piweb"

piweb_autostart_running() {
  if [ "$OS_NAME" = "macOS" ]; then
    launchctl print "gui/$(id -u)/$PLIST_LABEL" 2>/dev/null | grep -q "state = running"
  else
    systemctl --user is-active --quiet "$SERVICE_NAME"
  fi
}

echo "=== PUI update ($OS_NAME) ==="

BACKUP_FILES=()

PI_AGENT_DIR="$(expand_path "$(jget configPaths.piAgentDir)")"
MCP_NATIVE="$(expand_path "$(jget configPaths.mcpNative)")"
MCP_SHARED="$(expand_path "$(jget configPaths.mcpShared)")"
PI_SETTINGS="$(expand_path "$(jget configPaths.piSettings)")"
PI_GOAL="$(expand_path "$(jget configPaths.piGoal)")"
PUI_SUBAGENTS_CONFIG="$(expand_path "$(jget configPaths.puiSubagents)")"
PUI_REASONING_SUMMARIES="$(expand_path "$(jget configPaths.puiReasoningSummaries)")"
PUI_SESSION_TITLES="$(expand_path "$(jget configPaths.puiSessionTitles)")"
PUI_MODEL_POLICY_CONFIG="$(expand_path "$(jget configPaths.puiModelPolicy)")"
PIWEB_URL="$(jget piWeb.url)"

node "$LIB" assert-safe-mcp-backup "$MCP_NATIVE" "$MCP_SHARED" "$PI_SETTINGS" >/dev/null || exit 1
# Pi Web's npm shim runs as ".../bin/pi-web" and Next.js retitles its child
# process, so a package-path-only pattern misses the agent entirely. pgrep -f
# cannot see a launchd-spawned Pi Web at all (verified on macOS 26), so read the
# process snapshot instead and match the installed package path or the shim.
PIWEB_PS_PATTERN='[/]node_modules[/]@agegr[/]pi-web[/]|[/]bin[/]pi-web([.]js)?([[:space:]]|$)'
piweb_pids() {
  local snapshot
  snapshot="$(ps -eo pid=,args= 2>/dev/null || true)"
  [ -n "$snapshot" ] || return 0
  printf '%s\n' "$snapshot" | grep -E "$PIWEB_PS_PATTERN" | awk '{ print $1 }'
}
piweb_running() { [ -n "$(piweb_pids)" ]; }
# Next.js retitles the server process, so its command line no longer names the
# package; also stop whatever still listens on the Pi Web port.
stop_piweb_processes() {
  local pid port="${PIWEB_URL##*:}"
  port="${port%%/*}"
  for pid in $(piweb_pids); do kill -KILL "$pid" 2>/dev/null || true; done
  if command -v lsof >/dev/null 2>&1; then
    for pid in $(lsof -ti "tcp:${port}" -sTCP:LISTEN 2>/dev/null || true); do
      kill -KILL "$pid" 2>/dev/null || true
    done
  fi
}

# Whether this run stopped Pi Web and whether it is healthy again. The EXIT trap
# uses both to restore Pi Web when the update aborts in the middle.
AUTOSTART_CONFIGURED=0
PIWEB_STOPPED=0
PIWEB_HEALTHY=0
PIWEB_RECOVERY_ATTEMPTED=0

# The installed transaction worker may predate this patch. Keep a target-script
# snapshot so an introducing update can still restore these non-JSON artifacts.
BACKGROUND_PATCH="$SCRIPT_DIR/lib/pui-background-tasks-patch.js"
BACKGROUND_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-background-task.XXXXXX")"
BACKGROUND_PATCH_COMMITTED=0
SUBAGENTS_PATCH="$SCRIPT_DIR/lib/pui-subagents-patch.js"
SUBAGENTS_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-subagents.XXXXXX")"
SUBAGENTS_PATCH_COMMITTED=0
GLOBAL_ROOT="$(npm root -g)"
REASONING_PATCH="$SCRIPT_DIR/lib/pui-reasoning-summary-patch.js"
REASONING_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-reasoning-summary.XXXXXX")"
REASONING_PATCH_COMMITTED=0
SKILL_LOADER_EXTENSION="$SCRIPT_DIR/lib/pui-skill-loader-extension.js"
SKILL_LOADER_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-skill-loader.XXXXXX")"
SKILL_LOADER_SNAPSHOT_COMMITTED=0
SESSION_TITLE_EXTENSION="$SCRIPT_DIR/lib/pui-session-title-extension.js"
SESSION_TITLE_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-session-title.XXXXXX")"
SESSION_TITLE_SNAPSHOT_COMMITTED=0
SESSION_COMMUNICATION_EXTENSION="$SCRIPT_DIR/lib/pui-session-communication-extension.js"
SESSION_COMMUNICATION_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-session-communication.XXXXXX")"
SESSION_COMMUNICATION_SNAPSHOT_COMMITTED=0
MODEL_CATALOG_EXTENSION="$SCRIPT_DIR/lib/pui-model-catalog-extension.js"
MODEL_CATALOG_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-model-catalog.XXXXXX")"
MODEL_CATALOG_SNAPSHOT_COMMITTED=0
MODEL_POLICY_EXTENSION="$SCRIPT_DIR/lib/pui-model-policy-extension.js"
MODEL_POLICY_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-model-policy.XXXXXX")"
MODEL_POLICY_SNAPSHOT_COMMITTED=0
REASONING_PIWEB_ROOT="${GLOBAL_ROOT}/@agegr/pi-web"
SESSION_COMMUNICATION_PATCH="$SCRIPT_DIR/lib/pui-session-communication-patch.js"
SESSION_COMMUNICATION_PATCH_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-session-broker.XXXXXX")"
SESSION_COMMUNICATION_PATCH_COMMITTED=0
REASONING_STANDALONE_ROOT="${GLOBAL_ROOT}/@earendil-works/pi-coding-agent"
if ! node "$SKILL_LOADER_EXTENSION" snapshot "$SKILL_LOADER_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT"
  echo "  could not snapshot PUI skill-loader extension; update aborted" >&2
  exit 1
fi
if ! node "$SESSION_TITLE_EXTENSION" snapshot "$SESSION_TITLE_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT"
  echo "  could not snapshot PUI session-title extension; update aborted" >&2
  exit 1
fi
if ! node "$SESSION_COMMUNICATION_EXTENSION" snapshot "$SESSION_COMMUNICATION_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT"
  echo "  could not snapshot PUI session communication extension; update aborted" >&2
  exit 1
fi
if ! node "$MODEL_CATALOG_EXTENSION" snapshot "$MODEL_CATALOG_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT"
  echo "  could not snapshot PUI model catalog extension; update aborted" >&2
  exit 1
fi
if ! node "$MODEL_POLICY_EXTENSION" snapshot "$MODEL_POLICY_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT"
  echo "  could not snapshot PUI model policy extension; update aborted" >&2
  exit 1
fi
if ! node "$BACKGROUND_PATCH" snapshot "$BACKGROUND_SNAPSHOT" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT"
  echo "  could not snapshot pi-background-tasks compatibility artifacts; update aborted" >&2
  exit 1
fi
if ! node "$SUBAGENTS_PATCH" snapshot "$SUBAGENTS_SNAPSHOT" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT"
  echo "  could not snapshot pi-subagents prompt artifacts; update aborted" >&2
  exit 1
fi
if ! node "$SESSION_COMMUNICATION_PATCH" snapshot "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$REASONING_PIWEB_ROOT" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT"
  echo "  could not snapshot Pi Web session communication artifacts; update aborted" >&2
  exit 1
fi
if ! node "$REASONING_PATCH" snapshot "$REASONING_SNAPSHOT" "$SCRIPT_DIR" "$REASONING_PIWEB_ROOT" "$REASONING_STANDALONE_ROOT" >/dev/null 2>&1; then
  rm -rf -- "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT"
  echo "  could not snapshot Responses reasoning-summary artifacts; update aborted" >&2
  exit 1
fi
WEB_ACCESS_PATCH="$SCRIPT_DIR/lib/pui-web-access-patch.js"
WEB_ACCESS_SNAPSHOT="$(mktemp -d "${TMPDIR:-/tmp}/pui-web-access.XXXXXX")"
WEB_ACCESS_PATCH_COMMITTED=0
if ! node "$WEB_ACCESS_PATCH" snapshot "$WEB_ACCESS_SNAPSHOT" >/dev/null 2>&1; then
  rm -rf -- "$WEB_ACCESS_SNAPSHOT" "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT"
  echo "  could not snapshot pi-web-access compatibility artifacts; update aborted" >&2
  exit 1
fi
restore_background_patch_on_exit() {
  local status="$2"
  trap - EXIT
  snapshot_resolved=0
  if [ "$BACKGROUND_PATCH_COMMITTED" -eq 0 ]; then
    if node "$BACKGROUND_PATCH" restore-snapshot "$BACKGROUND_SNAPSHOT" >/dev/null 2>&1; then
      snapshot_resolved=1
    else
      echo "  FAILED to restore pi-background-tasks compatibility artifacts; recovery snapshot retained at $BACKGROUND_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$snapshot_resolved" -eq 1 ]; then rm -rf -- "$BACKGROUND_SNAPSHOT"; fi
  snapshot_resolved=0
  if [ "$WEB_ACCESS_PATCH_COMMITTED" -eq 0 ]; then
    if node "$WEB_ACCESS_PATCH" restore-snapshot "$WEB_ACCESS_SNAPSHOT" >/dev/null 2>&1; then
      snapshot_resolved=1
    else
      echo "  FAILED to restore pi-web-access compatibility artifacts; recovery snapshot retained at $WEB_ACCESS_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$snapshot_resolved" -eq 1 ]; then rm -rf -- "$WEB_ACCESS_SNAPSHOT"; fi
  subagents_resolved=0
  if [ "$SUBAGENTS_PATCH_COMMITTED" -eq 0 ]; then
    if node "$SUBAGENTS_PATCH" restore-snapshot "$SUBAGENTS_SNAPSHOT" >/dev/null 2>&1; then
      subagents_resolved=1
    else
      echo "  FAILED to restore pi-subagents prompt artifacts; recovery snapshot retained at $SUBAGENTS_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$subagents_resolved" -eq 1 ]; then rm -rf -- "$SUBAGENTS_SNAPSHOT"; fi
  session_patch_resolved=0
  if [ "$SESSION_COMMUNICATION_PATCH_COMMITTED" -eq 0 ]; then
    if node "$SESSION_COMMUNICATION_PATCH" restore-snapshot "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$REASONING_PIWEB_ROOT" >/dev/null 2>&1; then
      session_patch_resolved=1
    else
      echo "  FAILED to restore Pi Web session communication artifacts; recovery snapshot retained at $SESSION_COMMUNICATION_PATCH_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$session_patch_resolved" -eq 1 ]; then rm -rf -- "$SESSION_COMMUNICATION_PATCH_SNAPSHOT"; fi
  reasoning_resolved=0
  if [ "$REASONING_PATCH_COMMITTED" -eq 0 ]; then
    if node "$REASONING_PATCH" restore-snapshot "$REASONING_SNAPSHOT" "$SCRIPT_DIR" "$REASONING_PIWEB_ROOT" "$REASONING_STANDALONE_ROOT" >/dev/null 2>&1; then
      reasoning_resolved=1
    else
      echo "  FAILED to restore Responses reasoning-summary artifacts; recovery snapshot retained at $REASONING_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$reasoning_resolved" -eq 1 ]; then rm -rf -- "$REASONING_SNAPSHOT"; fi
  skill_loader_resolved=0
  if [ "$SKILL_LOADER_SNAPSHOT_COMMITTED" -eq 0 ]; then
    if node "$SKILL_LOADER_EXTENSION" restore-snapshot "$SKILL_LOADER_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
      skill_loader_resolved=1
    else
      echo "  FAILED to restore PUI skill-loader extension; recovery snapshot retained at $SKILL_LOADER_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$skill_loader_resolved" -eq 1 ]; then rm -rf -- "$SKILL_LOADER_SNAPSHOT"; fi
  session_communication_resolved=0
  if [ "$SESSION_COMMUNICATION_SNAPSHOT_COMMITTED" -eq 0 ]; then
    if node "$SESSION_COMMUNICATION_EXTENSION" restore-snapshot "$SESSION_COMMUNICATION_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
      session_communication_resolved=1
    else
      echo "  FAILED to restore PUI session communication extension; recovery snapshot retained at $SESSION_COMMUNICATION_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$session_communication_resolved" -eq 1 ]; then rm -rf -- "$SESSION_COMMUNICATION_SNAPSHOT"; fi
  model_catalog_resolved=0
  if [ "$MODEL_CATALOG_SNAPSHOT_COMMITTED" -eq 0 ]; then
    if node "$MODEL_CATALOG_EXTENSION" restore-snapshot "$MODEL_CATALOG_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
      model_catalog_resolved=1
    else
      echo "  FAILED to restore PUI model catalog extension; recovery snapshot retained at $MODEL_CATALOG_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$model_catalog_resolved" -eq 1 ]; then rm -rf -- "$MODEL_CATALOG_SNAPSHOT"; fi
  model_policy_resolved=0
  if [ "$MODEL_POLICY_SNAPSHOT_COMMITTED" -eq 0 ]; then
    if node "$MODEL_POLICY_EXTENSION" restore-snapshot "$MODEL_POLICY_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
      model_policy_resolved=1
    else
      echo "  FAILED to restore PUI model policy extension; recovery snapshot retained at $MODEL_POLICY_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$model_policy_resolved" -eq 1 ]; then rm -rf -- "$MODEL_POLICY_SNAPSHOT"; fi
  session_title_resolved=0
  if [ "$SESSION_TITLE_SNAPSHOT_COMMITTED" -eq 0 ]; then
    if node "$SESSION_TITLE_EXTENSION" restore-snapshot "$SESSION_TITLE_SNAPSHOT" "$SCRIPT_DIR" >/dev/null 2>&1; then
      session_title_resolved=1
    else
      echo "  FAILED to restore PUI session-title extension; recovery snapshot retained at $SESSION_TITLE_SNAPSHOT" >&2
      status=1
    fi
  fi
  if [ "$session_title_resolved" -eq 1 ]; then rm -rf -- "$SESSION_TITLE_SNAPSHOT"; fi
  # Only a direct Mac apply owns the restart. A borrowed worker still has to
  # restore the certified composition after this script hands control back.
  if [ "$OS_NAME" = macOS ] && [ "$MAC_LOCK" != borrowed ] && [ "$1" -ne 0 ] && [ "$status" -eq 0 ]; then
    recover_piweb_service || status=1
  elif [ "$OS_NAME" != macOS ] && [ "$1" -ne 0 ] && [ "$status" -eq 0 ]; then
    recover_piweb_service || status=1
  fi
  release_mac_lock
  if [ "$status" -eq 0 ]; then exit "$1"; fi
  exit "$status"
}
# Any abort between stopping Pi Web and the restart below would otherwise leave
# the LaunchAgent booted out (or the systemd unit stopped) and Pi Web down with
# no way back: launchctl kickstart cannot revive a booted-out job.
recover_piweb_service() {
  [ "$PIWEB_STOPPED" -eq 1 ] || return 0
  [ "$PIWEB_HEALTHY" -eq 1 ] && return 0
  [ "$PIWEB_RECOVERY_ATTEMPTED" -eq 0 ] || return 0
  PIWEB_RECOVERY_ATTEMPTED=1
  if [ "$OS_NAME" = "macOS" ]; then
    node "$SCRIPT_DIR/lib/pui-updater.js" recover-mac || return 1
  elif curl -sf --max-time 5 "$PIWEB_URL" >/dev/null 2>&1; then
    PIWEB_HEALTHY=1
    return 0
  elif [ "$AUTOSTART_CONFIGURED" -eq 1 ]; then
    systemctl --user start "$SERVICE_NAME" >/dev/null 2>&1 || { echo "  could not start $SERVICE_NAME" >&2; return 1; }
  else
    PIWEB_RECOVERY_BIN="$(command -v pi-web 2>/dev/null || true)"
    if [ -z "$PIWEB_RECOVERY_BIN" ]; then
      echo "  pi-web is not on PATH; start Pi Web manually" >&2
      return 1
    fi
    nohup "$PIWEB_RECOVERY_BIN" --no-open >/dev/null 2>&1 &
  fi
  for _ in $(seq 1 30); do
    if curl -sf --max-time 5 "$PIWEB_URL" >/dev/null 2>&1; then
      PIWEB_HEALTHY=1
      echo "  Pi Web is healthy again at $PIWEB_URL" >&2
      return 0
    fi
    sleep 2
  done
  echo "  Pi Web did not answer at $PIWEB_URL within 60s; start it manually" >&2
  return 1
}

finish_update_on_exit() {
  exit_status=$?
  local restore_status=0
  trap - EXIT
  if [ -n "$MAC_APP_ID" ]; then
    if [ "$MAC_STARTED" = 1 ]; then
      # A session can start during validation. Returning now would also let
      # the outer worker restore packages underneath the active server.
      if ! node "$SCRIPT_DIR/lib/pui-updater.js" stop-mac --idle; then
        echo "  waiting for verified idle Pi Web shutdown before rollback; finish active work or resolve the reported service conflict" >&2
        # The synchronous parent cannot relay stderr until we exit. Report
        # persistent trouble once, without ending the transaction or letting
        # the parent replay snapshots under a potentially active server.
        local retries=0
        while :; do
          sleep 2
          if node "$SCRIPT_DIR/lib/pui-updater.js" stop-mac --idle 2>/dev/null; then break; fi
          retries=$((retries+1))
          if [ "$retries" -eq 2 ] && [ "${MAC_LOCK:-}" = borrowed ]; then
            node -e '
              const fs = require("node:fs");
              const updater = require(process.argv[1]);
              const lock = JSON.parse(fs.readFileSync(updater.LOCK_FILE, "utf8"));
              const status = JSON.parse(fs.readFileSync(updater.STATUS_FILE, "utf8"));
              if (lock.pid !== Number(process.argv[2]) || !lock.id || lock.id !== status.id ||
                  status.result || !["installing", "restoring"].includes(status.phase)) process.exit(1);
              const error = "Rollback paused until Pi Web stops safely. Finish active work. If this persists, run ./doctor.sh and resolve any Pi Web or LaunchAgent conflict. PUI will retry automatically.";
              updater.writeStatus({ ...status, error });
              fs.appendFileSync(updater.UPDATE_LOG_FILE, error + "\n");
            ' "$SCRIPT_DIR/lib/pui-updater.js" "$PPID" || echo "  could not publish rollback wait status" >&2
          fi
        done
      fi
      PIWEB_HEALTHY=0
      PIWEB_RECOVERY_ATTEMPTED=0
    fi
    node "$MAC_APP" undo "$MAC_APP_ID" || restore_status=1
  fi
  if [ "$PACKAGES_MUTATED" -eq 0 ]; then
    # No package mutation yet. Replaying snapshots could interrupt live sessions.
    for snapshot in "$WEB_ACCESS_SNAPSHOT" "$PACKAGE_SNAPSHOT" "$BACKGROUND_SNAPSHOT" "$SUBAGENTS_SNAPSHOT" "$REASONING_SNAPSHOT" "$SKILL_LOADER_SNAPSHOT" "$SESSION_TITLE_SNAPSHOT" "$SESSION_COMMUNICATION_SNAPSHOT" "$MODEL_CATALOG_SNAPSHOT" "$MODEL_POLICY_SNAPSHOT" "$SESSION_COMMUNICATION_PATCH_SNAPSHOT"; do
      if [ -n "$snapshot" ]; then rm -rf -- "$snapshot"; fi
    done
    if [ "$DEFERRED_IDLE" -eq 1 ]; then
      if [ -n "$MAC_LOCK" ]; then release_mac_lock; fi
      exit 75
    fi
    if [ "$STOP_PHASE" -eq 0 ]; then reject_preflight; fi
    if [ "$restore_status" -ne 0 ]; then release_mac_lock; exit 1; fi
    # A deferrable preflight exits without parent rollback. Other borrowed
    # checkpoints must leave the server stopped for the parent to restore.
    if [ "$MAC_LOCK" != borrowed ] || [ "${PUI_CAN_DEFER_IDLE:-}" = 1 ]; then
      recover_piweb_service || { release_mac_lock; exit 1; }
    fi
    release_mac_lock
    if [ "${PUI_CAN_DEFER_IDLE:-}" = 1 ]; then reject_preflight; fi
    exit "$exit_status"
  fi
  local linux_restore_blocked=0
  if [ "$OS_NAME" != macOS ] && [ "$exit_status" -ne 0 ] && [ "$PIWEB_HEALTHY" -eq 1 ]; then
    if [ "$AUTOSTART_CONFIGURED" -eq 1 ]; then
      systemctl --user stop "$SERVICE_NAME" 2>/dev/null || linux_restore_blocked=1
    fi
    if piweb_running; then
      stop_piweb_processes
    fi
    for _ in $(seq 1 15); do
      piweb_running || break
      sleep 1
    done
    if piweb_running; then
      echo "  FAILED to stop rejected Pi Web before rollback; recovery snapshots retained" >&2
      linux_restore_blocked=1
      restore_status=1
    else
      PIWEB_HEALTHY=0
      PIWEB_RECOVERY_ATTEMPTED=0
    fi
  fi
  if [ "$linux_restore_blocked" -eq 1 ]; then
    exit 1
  fi
  if [ -n "$PACKAGE_SNAPSHOT" ]; then
    if [ "$exit_status" -eq 0 ] || node "$SCRIPT_DIR/lib/pui-updater.js" restore-packages "$PACKAGE_SNAPSHOT"; then
      rm -rf -- "$PACKAGE_SNAPSHOT"
    else
      echo "  FAILED to restore package artifacts. Recovery snapshot retained at $PACKAGE_SNAPSHOT" >&2
      restore_status=1
    fi
  fi
  restore_background_patch_on_exit "$exit_status" "$restore_status"
}
PACKAGE_SNAPSHOT=""
DEFERRED_IDLE=0
STOP_PHASE=0
PACKAGES_MUTATED=0
trap finish_update_on_exit EXIT
package_dir="$(mktemp -d "${TMPDIR:-/tmp}/pui-packages.XXXXXX")"
PACKAGE_SNAPSHOT="$package_dir"
MAC_STARTED=0
if [ "$OS_NAME" = "macOS" ]; then MAC_APP_ID="$(node "$MAC_APP" prepare update auto)"; fi

back_up_config() {
  local f="$1" BK
  if [ -f "$f" ]; then
    BK="$(node "$LIB" backup "$f" | tail -1)" || { echo "  backup failed: $f" >&2; exit 1; }
    echo "  backed up: $BK"
    BACKUP_FILES+=("$BK")
  fi
}
for f in "$MCP_NATIVE" "$MCP_SHARED" "$PI_SETTINGS" "$PI_GOAL" "$PUI_SUBAGENTS_CONFIG" "$PUI_REASONING_SUMMARIES" "$PUI_SESSION_TITLES" "$PUI_MODEL_POLICY_CONFIG"; do
  back_up_config "$f"
done
node "$LIB" preflight-mcp "$MCP_NATIVE" "$MCP_SHARED" "$PI_SETTINGS" >/dev/null || exit 1
if [ -f "$PUI_REASONING_SUMMARIES" ] && ! node "$LIB" validate-reasoning-summary-modes "$PUI_REASONING_SUMMARIES" >/dev/null 2>&1; then
  echo "  invalid reasoning-summary configuration backed up and left unchanged: $PUI_REASONING_SUMMARIES" >&2
  exit 1
fi
if [ -f "$PUI_SESSION_TITLES" ] && ! node "$LIB" validate-session-titles "$PUI_SESSION_TITLES" >/dev/null 2>&1; then
  echo "  invalid session-title configuration backed up and left unchanged: $PUI_SESSION_TITLES" >&2
  exit 1
fi
if [ -f "$PUI_MODEL_POLICY_CONFIG" ] && ! node "$LIB" validate-model-policy "$PUI_MODEL_POLICY_CONFIG" >/dev/null 2>&1; then
  echo "  invalid model-policy configuration backed up and left unchanged: $PUI_MODEL_POLICY_CONFIG" >&2
  exit 1
fi

# Final fail-safe idle check must happen while the server can still report its
# active sessions. If a running Pi Web cannot report activity, fail closed.
wait_for_update_idle() {
  while :; do
    STANDALONE_EXIT=0
    env -u PUI_REQUIRE_INSTALLED_IDENTITY node "$SCRIPT_DIR/lib/pui-updater.js" standalone-busy || STANDALONE_EXIT=$?
    if [ "$STANDALONE_EXIT" -eq 75 ]; then
      if [ "$STOP_PHASE" -eq 0 ] && [ "${PUI_CAN_DEFER_IDLE:-}" = 1 ]; then
        DEFERRED_IDLE=1
        echo "  standalone Pi became active; update deferred without stopping it" >&2
        exit 75
      fi
      sleep 2
      continue
    fi
    if [ "$STANDALONE_EXIT" -ne 0 ]; then echo "  could not verify standalone Pi idle state" >&2; exit 1; fi
    piweb_running || break
    RUNNING_JSON="$(curl -sf --max-time 3 "$PIWEB_URL/api/agent/running" 2>/dev/null)" || { echo "  could not verify Pi Web idle state; update aborted" >&2; exit 1; }
    set +e
    node -e 'const s=JSON.parse(process.argv[1]),a=s.subagentsActiveSessionIds;if(!Array.isArray(s.runningSessionIds)||(!Array.isArray(a)&&!(a===undefined&&require(process.argv[2]).version==="0.8.11")))process.exit(2);process.exit(s.runningSessionIds.length||a?.length?75:0)' "$RUNNING_JSON" "$GLOBAL_ROOT/@agegr/pi-web/package.json"
    RUNNING_EXIT=$?
    set -e
    if [ "$RUNNING_EXIT" -eq 0 ]; then break; fi
    if [ "$RUNNING_EXIT" -ne 75 ]; then echo "  Pi Web returned an invalid activity response; update aborted" >&2; exit 1; fi
    if [ "$STOP_PHASE" -eq 0 ] && [ "${PUI_CAN_DEFER_IDLE:-}" = 1 ]; then
      DEFERRED_IDLE=1
      echo "  active Pi Web sessions appeared; update deferred without stopping them" >&2
      exit 75
    fi
    # Legacy transaction workers interpret every failed script as a rollback.
    sleep 2
  done
}
wait_for_update_idle

STOP_PHASE=1
# Stop the configured service manager before killing any leftover process so
# restart-on-failure cannot race the global package update.
while :; do
  if [ "$OS_NAME" = "macOS" ]; then
    MAC_DISABLED="$(node "$SCRIPT_DIR/lib/pui-updater.js" mac-disabled)"
    if [ -f "$PLIST" ] && [ "$MAC_DISABLED" = no ]; then AUTOSTART_CONFIGURED=1; fi
    WAS_RUNNING=0
    if [ "$AUTOSTART_CONFIGURED" = 1 ] || piweb_running; then WAS_RUNNING=1; fi
    node "$SCRIPT_DIR/lib/pui-updater.js" stop-mac --idle
    if [ "$WAS_RUNNING" = 1 ]; then PIWEB_STOPPED=1; fi
  elif [ "$OS_NAME" = "Linux" ] && systemctl --user is-enabled "$SERVICE_NAME" >/dev/null 2>&1; then
    AUTOSTART_CONFIGURED=1
    PIWEB_STOPPED=1
    systemctl --user stop "$SERVICE_NAME" 2>/dev/null || { echo "  failed to stop $SERVICE_NAME" >&2; exit 1; }
  fi
  if [ "$OS_NAME" = "Linux" ] && piweb_running; then
    PIWEB_STOPPED=1
    stop_piweb_processes
  fi
  # Wait until the pi-web process is actually gone before npm install (parity with Windows).
  for _ in $(seq 1 15); do
    piweb_running || break
    sleep 1
  done
  # Fail fast if pi-web is still running: proceeding would make npm hit EBUSY (parity with Windows).
  if piweb_running; then
    echo "  could not stop Pi Web (PID $(piweb_pids | tr '\n' ' ')); close Pi Web and rerun the update; update aborted" >&2
    exit 1
  fi
  # The identity requirement belongs to the detached worker running the installed
  # extension; a staged release tree has no certified lib/manifest.json beside it.
  # After shutdown an exit would trigger rollback against the active session.
  while :; do
    STANDALONE_EXIT=0
    env -u PUI_REQUIRE_INSTALLED_IDENTITY node "$SCRIPT_DIR/lib/pui-updater.js" standalone-busy || STANDALONE_EXIT=$?
    if [ "$STANDALONE_EXIT" -eq 0 ]; then break; fi
    if [ "$STANDALONE_EXIT" -ne 75 ]; then echo "  could not verify standalone Pi idle state" >&2; exit 1; fi
    sleep 2
  done
  # Web could have restarted while a standalone session was running.
  piweb_running || break
  wait_for_update_idle
done

# Settings may have changed during either idle wait, including post-stop retries.
node "$LIB" preflight-mcp "$MCP_NATIVE" "$MCP_SHARED" "$PI_SETTINGS" >/dev/null || exit 1
PI_WEB_ACCESS="$(node "$LIB" resolve-web-config-path "$(jget configPaths.piWebAccess)" "$(jget configPaths.piAgentDir)")" || { echo "  web config path resolution failed" >&2; exit 1; }
ASK_USER_CONFIG="$(node "$LIB" resolve-config-path "$(jget configPaths.askUserQuestion)" "$(jget askUserQuestion.configRelativePath)")" || { echo "  ask-user-question config path resolution failed" >&2; exit 1; }
back_up_config "$PI_WEB_ACCESS"
back_up_config "$ASK_USER_CONFIG"
node "$LIB" validate "$PI_WEB_ACCESS" >/dev/null 2>&1 || { echo "  invalid web configuration left unchanged: $PI_WEB_ACCESS" >&2; exit 1; }
node "$LIB" validate "$ASK_USER_CONFIG" >/dev/null 2>&1 || { echo "  invalid ask-user-question configuration left unchanged: $ASK_USER_CONFIG" >&2; exit 1; }
PUI_SNAPSHOT_WEB_PATH="$PI_WEB_ACCESS" PUI_SNAPSHOT_ASK_PATH="$ASK_USER_CONFIG" \
  node "$SCRIPT_DIR/lib/pui-updater.js" snapshot-packages "$package_dir" || { echo "  Could not snapshot package artifacts" >&2; exit 1; }
unset PUI_CONFIG_SNAPSHOT
PACKAGES_MUTATED=1
echo "  updating @agegr/pi-web..."
PIWEB_SPEC="$(jget upstream.gui.npm)@$(jget upstream.gui.version)"
NPM_EXIT=1
ATTEMPT=0
while [ "$NPM_EXIT" -ne 0 ] && [ "$ATTEMPT" -lt 5 ]; do
  ATTEMPT=$((ATTEMPT + 1))
  if [ "$ATTEMPT" -gt 1 ]; then echo "  retrying pi-web install (attempt $ATTEMPT)..."; sleep 2; fi
  NPM_EXIT=0
  npm install -g --ignore-scripts "$PIWEB_SPEC" >/dev/null 2>&1 || NPM_EXIT=$?
done
if [ "$NPM_EXIT" -ne 0 ]; then echo "  pi-web update failed" >&2; exit 1; fi

GLOBAL_ROOT="$(npm root -g)"
PIWEB_CA_VER="$(jget upstream.agentRuntime.version)"
if [ -n "$PIWEB_CA_VER" ]; then
  echo "  pi-web uses pi-coding-agent $PIWEB_CA_VER"
else
  echo "  could not resolve pi-web coding-agent version; standalone pi left unchanged"
fi

# Install standalone pi at matching version (only when misaligned).
PI_CUR=""
if command -v pi >/dev/null 2>&1; then
  PI_CUR="$(pi --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
fi
if [ -n "$PIWEB_CA_VER" ] && [ "$PI_CUR" != "$PIWEB_CA_VER" ]; then
  echo "  aligning standalone pi to $PIWEB_CA_VER..."
  npm install -g --ignore-scripts "$(jget upstream.agentRuntime.npm)@$PIWEB_CA_VER" >/dev/null 2>&1 || { echo "  pi update failed" >&2; exit 1; }
elif [ -z "$PIWEB_CA_VER" ]; then
  :
else
  echo "  standalone pi already at $PIWEB_CA_VER"
fi

# Apply the temporary exact-version Pi virtual compaction steering patch before any
# restart. This is fatal: an unpatched PUI Pi Web is unsupported.
PIWEB_PKG_ROOT="$(npm root -g 2>/dev/null)/@agegr/pi-web"
if ! node "$SCRIPT_DIR/lib/pui-pi-8782-backport.js" apply "$SCRIPT_DIR" "$PIWEB_PKG_ROOT" >/dev/null; then
  echo "  Pi virtual compaction steering patch could not be applied; update aborted" >&2
  exit 1
fi
pui_fail pi-8782-backport
echo "  Pi virtual compaction steering patch applied to Pi Web runtime"

PI_STANDALONE_ROOT="${GLOBAL_ROOT}/@earendil-works/pi-coding-agent"
if ! node "$SCRIPT_DIR/lib/pui-reasoning-summary-patch.js" migrate-legacy "$SCRIPT_DIR" "$PIWEB_PKG_ROOT" "$PI_STANDALONE_ROOT" >/dev/null; then
  echo "  previous reasoning-summary ownership could not be migrated; update aborted" >&2
  exit 1
fi

# Re-apply PUI icon override (npm update overwrites the package files).
PUI_ICONS_DIR="$SCRIPT_DIR/assets/icons"
if [ -d "$PUI_ICONS_DIR" ]; then
  PIWEB_ICONS_DIR="$PIWEB_PKG_ROOT/public/icons"
  if [ -d "$PIWEB_ICONS_DIR" ]; then
    echo "  re-applying complete PUI icon set..."
    if ! node "$SCRIPT_DIR/lib/pui-icons.js" apply "$PUI_ICONS_DIR" "$PIWEB_PKG_ROOT"; then
      echo "  PUI icon override failed" >&2
      exit 1
    fi
    # Apply only top-level text branding. The shared helper handles each
    # Next.js serialization shape and leaves Pi Web component references intact.
    if ! node "$SCRIPT_DIR/lib/pui-branding.js" apply "$PIWEB_PKG_ROOT"; then
      echo "  PUI text branding override failed" >&2
      exit 1
    fi
    node "$SCRIPT_DIR/lib/pui-web-integration.js" apply "$SCRIPT_DIR" "$PIWEB_PKG_ROOT" || { echo "  Pi Web update integration failed" >&2; exit 1; }
    pui_fail pi-web-integration
  else
    echo "  Pi Web icon directory missing: $PIWEB_ICONS_DIR" >&2
    exit 1
  fi
else
  echo "  PUI icon directory missing: $PUI_ICONS_DIR" >&2
  exit 1
fi

# Apply after branding because both transforms own Pi Web page bundles.
if ! node "$SCRIPT_DIR/lib/pui-reasoning-summary-patch.js" apply "$SCRIPT_DIR" "$PIWEB_PKG_ROOT" "$PI_STANDALONE_ROOT" >/dev/null; then
  echo "  reasoning-summary compatibility patch could not be applied; update aborted" >&2
  exit 1
fi
pui_fail reasoning-summary-patch
echo "  Responses reasoning-summary display patch applied to Pi Web and standalone Pi"
if ! node "$SCRIPT_DIR/lib/pui-session-communication-patch.js" apply "$SCRIPT_DIR" "$PIWEB_PKG_ROOT" >/dev/null; then
  echo "  Pi Web session communication broker patch could not be applied; update aborted" >&2
  exit 1
fi
pui_fail session-communication-patch
echo "  Pi Web session communication broker patch applied"
if ! node "$SCRIPT_DIR/lib/pui-web-integration.js" finalize "$SCRIPT_DIR" "$PIWEB_PKG_ROOT" >/dev/null; then
  echo "  Pi Web update integration finalization failed; update aborted" >&2
  exit 1
fi

# Reconcile packages PUI added or retired before updating existing extensions.
package_installed() {
  node -e 'const fs=require("fs");const f=process.argv[1],spec=process.argv[2];if(!fs.existsSync(f))process.exit(1);const s=JSON.parse(fs.readFileSync(f,"utf8"));const p=Array.isArray(s.packages)?s.packages:[];process.exit(p.some(x=>typeof x==="string"&&(x===spec||x.startsWith(spec+"@")))?0:1)' "$PI_SETTINGS" "$1"
}
retired_packages="$(node -e 'const s=require(process.argv[1]);for(const p of s.retiredPiPackages||[])console.log(p)' "$STACK")" || exit 1
for spec in $retired_packages; do
  if package_installed "$spec"; then
    echo "  retiring $spec..."
    if ! run_pi_bounded remove "$spec"; then echo "  failed to retire $spec" >&2; exit 1; fi
  fi
done
for spec in $managed_packages; do
  echo "  reconciling managed extension $spec..."
  if ! run_pi_bounded --quiet-success install "$spec"; then echo "  failed to install $spec" >&2; exit 1; fi
  echo "    reconciled managed extension $spec"
  node "$SCRIPT_DIR/lib/pui-config.js" set-package "$PI_SETTINGS" "$spec" >/dev/null || { echo "  failed to set exact managed pin for $spec" >&2; exit 1; }
done
pui_fail package-reconciliation

ASK_GUIDANCE="$(node -e 'const s=require(process.argv[1]);process.stdout.write(JSON.stringify(s.askUserQuestion.guidance))' "$STACK")"
node "$LIB" set-owned-fields "$ASK_USER_CONFIG" guidance "$ASK_GUIDANCE" >/dev/null || { echo "  ask-user-question guidance reconciliation failed" >&2; exit 1; }
echo "  ask-user-question guidance reconciled"

REASONING_SUMMARY_DEFAULTS="$(node -e 'const s=require(process.argv[1]);process.stdout.write(JSON.stringify(s.reasoningSummaries.modelModes))' "$STACK")"
node "$LIB" ensure-reasoning-summary-modes "$PUI_REASONING_SUMMARIES" "$REASONING_SUMMARY_DEFAULTS" >/dev/null || { echo "  reasoning-summary configuration is invalid and was not overwritten" >&2; exit 1; }
echo "  reasoning-summary modes ready: $PUI_REASONING_SUMMARIES"

SESSION_TITLE_DEFAULTS="$(node -e 'const s=require(process.argv[1]);process.stdout.write(JSON.stringify(s.sessionTitles.models))' "$STACK")"
node "$LIB" ensure-session-titles "$PUI_SESSION_TITLES" "$SESSION_TITLE_DEFAULTS" >/dev/null || { echo "  session-title configuration is invalid and was not overwritten" >&2; exit 1; }
echo "  session-title models ready: $PUI_SESSION_TITLES"

SUBAGENT_DEFAULT_MAPPINGS="$(node -e 'const s=require(process.argv[1]);process.stdout.write(JSON.stringify(s.subagents.modelMappings))' "$STACK")"
node "$LIB" reconcile-model-mappings "$PUI_SUBAGENTS_CONFIG" "$SUBAGENT_DEFAULT_MAPPINGS" >/dev/null || { echo "  subagent model mapping reconciliation failed" >&2; exit 1; }
echo "  subagent fuzzy model mappings reconciled: $PUI_SUBAGENTS_CONFIG"

# Apply stack-owned continuation limits and migrate verified legacy ownership to goal review.
GOAL_CFG="$(jget goal)"
node "$LIB" merge-object "$PI_GOAL" "$GOAL_CFG" >/dev/null || { echo "  pi-goal settings reconciliation failed" >&2; exit 1; }
node "$SCRIPT_DIR/lib/pui-goal-patch.js" apply-review >/dev/null || { echo "  pi-goal review installation failed" >&2; exit 1; }
node "$SCRIPT_DIR/lib/pui-goal-patch.js" verify-review >/dev/null || { echo "  pi-goal verification failed" >&2; exit 1; }
pui_fail goal-patch

# Verify the node-pty native binding for @99percentpeople/pi-background-tasks.
if ! node "$SCRIPT_DIR/lib/pui-native-check.js" ensure "$PI_AGENT_DIR/npm" >/dev/null 2>&1; then
  echo "  pi-background-tasks native (node-pty) binding could not be verified or rebuilt; update aborted. Install the required compiler toolchain and rerun update.sh." >&2
  exit 1
fi
if ! node "$BACKGROUND_PATCH" apply >/dev/null 2>&1; then
  echo "  pi-background-tasks compatibility patch could not be applied (version or bundle drift); update aborted." >&2
  exit 1
fi
pui_fail background-tasks-patch
echo "  pi-background-tasks guidance, runtime isolation, idle activity, and PTY kill guard applied"
if ! node "$WEB_ACCESS_PATCH" apply >/dev/null 2>&1; then
  echo "  pi-web-access compatibility patch could not be applied (version or bundle drift); update aborted." >&2
  exit 1
fi
pui_fail web-access-patch
echo "  pi-web-access provider search limits applied"
if ! node "$SUBAGENTS_PATCH" apply >/dev/null 2>&1; then
  echo "  pi-subagents policy patch could not be applied (version or metadata drift); update aborted." >&2
  exit 1
fi
pui_fail subagents-patch
echo "  pi-subagents policy applied"

echo "  reconciling managed Playwright MCP..."
node "$LIB" apply-mcp "$MCP_NATIVE" "$MCP_SHARED" "$PI_SETTINGS" >/dev/null || exit 1
node "$LIB" verify-mcp "$MCP_NATIVE" "$MCP_SHARED" "$PI_SETTINGS" >/dev/null || exit 1
pui_fail config-migration
if ! node "$LIB" validate-model-policy "$PUI_MODEL_POLICY_CONFIG" >/dev/null; then
  echo "  model-policy configuration is invalid and was not overwritten" >&2
  exit 1
fi
if [ -f "$PUI_MODEL_POLICY_CONFIG" ]; then
  echo "  model-policy configuration valid: $PUI_MODEL_POLICY_CONFIG"
else
  echo "  model-policy configuration not configured (unrestricted)"
fi
node "$SCRIPT_DIR/lib/pui-update-extension.js" install "$SCRIPT_DIR" >/dev/null || { echo "  PUI update extension replacement failed" >&2; exit 1; }
node "$SCRIPT_DIR/lib/pui-skill-loader-extension.js" install "$SCRIPT_DIR" >/dev/null || { echo "  PUI skill loader extension replacement failed" >&2; exit 1; }
node "$SCRIPT_DIR/lib/pui-reasoning-summary-extension.js" install "$SCRIPT_DIR" >/dev/null || { echo "  PUI reasoning-summary extension replacement failed" >&2; exit 1; }
node "$SCRIPT_DIR/lib/pui-session-title-extension.js" install "$SCRIPT_DIR" >/dev/null || { echo "  PUI session-title extension replacement failed" >&2; exit 1; }
node "$SCRIPT_DIR/lib/pui-session-communication-extension.js" install "$SCRIPT_DIR" >/dev/null || { echo "  PUI session communication extension replacement failed" >&2; exit 1; }
node "$SCRIPT_DIR/lib/pui-model-catalog-extension.js" install "$SCRIPT_DIR" >/dev/null || { echo "  PUI model catalog extension replacement failed" >&2; exit 1; }
node "$MODEL_POLICY_EXTENSION" install "$SCRIPT_DIR" >/dev/null || { echo "  PUI model policy extension replacement failed" >&2; exit 1; }
pui_fail extension-replacement
echo "  refreshing model catalogs..."
if ! run_pi_bounded update --models; then echo "  model catalog refresh failed" >&2; exit 1; fi

# Refresh managed login definitions with the active Node/Pi Web bin directory.
PIWEB_BIN="$(command -v pi-web 2>/dev/null || true)"
if { [ "$OS_NAME" = "macOS" ] || [ "$AUTOSTART_CONFIGURED" -eq 1 ]; } && [ -z "$PIWEB_BIN" ]; then
  echo "  pi-web not found after update" >&2
  exit 1
fi

if [ "$OS_NAME" = "macOS" ]; then
  APP_MODE="$(node "$MAC_APP" apply "$MAC_APP_ID" "$PIWEB_BIN")"
  echo "  App mode: $APP_MODE"
  # Even a legacy outer worker needs a healthy bridge at handoff. It cannot
  # distinguish a disabled LaunchAgent from an enabled one by plist alone.
  if [ "$AUTOSTART_CONFIGURED" -eq 1 ]; then echo "  restarting LaunchAgent $PLIST_LABEL..."; fi
  MAC_STARTED=1
  node "$SCRIPT_DIR/lib/pui-updater.js" start-mac
  PIWEB_HEALTHY=1
fi

if [ "$AUTOSTART_CONFIGURED" -eq 1 ]; then
  if [ "$OS_NAME" = "Linux" ]; then
    PIWEB_PATH="$(dirname "$PIWEB_BIN"):${PATH:-/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
    SERVICE_DIR="$HOME/.config/systemd/user"
    SERVICE_FILE="$SERVICE_DIR/${SERVICE_NAME}.service"
    echo "  restarting systemd user service $SERVICE_NAME..."
    cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=PUI Pi Web (loopback backend for PWA)
After=network-online.target

[Service]
Type=simple
Environment=PI_WEB_SKIP_VERSION_CHECK=1
Environment="PATH=$PIWEB_PATH"
ExecStart="$PIWEB_BIN" --no-open
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload 2>/dev/null || { echo "  failed to reload systemd user units" >&2; exit 1; }
    systemctl --user restart "$SERVICE_NAME" 2>/dev/null || { echo "  failed to restart $SERVICE_NAME" >&2; exit 1; }
  fi

  HEALTHY=0
  for ((i=0; i<30; i++)); do
    if piweb_autostart_running && curl -sf --max-time 5 "$PIWEB_URL" >/dev/null 2>&1; then
      HEALTHY=1
      break
    fi
    sleep 2
  done
  if [ "$HEALTHY" -ne 1 ]; then
    echo "  managed pi-web service did not reach running state with HTTP 200 within 60s" >&2
    if [ "$OS_NAME" = "macOS" ]; then
      launchctl print "gui/$(id -u)/$PLIST_LABEL" >&2 || true
    else
      systemctl --user status "$SERVICE_NAME" --no-pager >&2 || true
    fi
    exit 1
  fi
  PIWEB_HEALTHY=1
  echo "  managed pi-web service is running and healthy at $PIWEB_URL"
elif [ "$OS_NAME" = "Linux" ]; then
  if [ "$PIWEB_STOPPED" -eq 1 ]; then
    # Pi Web ran without a PUI service manager; put it back the same way.
    if ! recover_piweb_service; then
      echo "  Pi Web could not be restarted after the update; start it manually" >&2
      exit 1
    fi
  else
    echo "  no PUI autostart found; skipping pi-web restart"
  fi
fi

echo
echo "=== running smoke suite ==="
if [ "$OS_NAME" = "macOS" ]; then
  node "$SCRIPT_DIR/lib/pui-updater.js" mac-health
fi
pui_fail restart-health
set +e
bash "$SCRIPT_DIR/doctor.sh"
DOCTOR_EXIT=$?
set -e

if [ "$DOCTOR_EXIT" -ne 0 ]; then
  echo
  echo "=== UPDATE FAILED VALIDATION ===" >&2
  echo "  Installed versions:" >&2
  command -v pi >/dev/null 2>&1 && echo "    pi: $(pi --version 2>/dev/null)" >&2
  echo "  Backups preserved (restore by copying over the live file):" >&2
  for b in "${BACKUP_FILES[@]}"; do echo "    $b" >&2; done
  echo "  The transaction worker will restore and validate the previous certified PUI release." >&2
  echo "  Update NOT declared successful." >&2
  exit 1
fi
pui_fail target-validation
PUI_VERSION="$(node -p 'require(process.argv[1]).version' "$SCRIPT_DIR/package.json")"
DEFERRED_SNAPSHOT_REMOVALS=()
set +e
node "$BACKGROUND_PATCH" spawn-guard "$BACKGROUND_SNAPSHOT" "$PUI_VERSION" >/dev/null
BACKGROUND_GUARD_EXIT=$?
set -e
if [ "$BACKGROUND_GUARD_EXIT" -eq 75 ]; then
  # A direct staged apply has no outer validation; keep snapshots until app-mode commit succeeds.
  DEFERRED_SNAPSHOT_REMOVALS+=("$BACKGROUND_SNAPSHOT")
elif [ "$BACKGROUND_GUARD_EXIT" -eq 76 ]; then
  # A checkpoint route already has one transaction-level guard retaining the original snapshot.
  BACKGROUND_PATCH_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$BACKGROUND_SNAPSHOT")
elif [ "$BACKGROUND_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction background prompt rollback guard" >&2
  exit 1
else
  BACKGROUND_GUARD_READY="$BACKGROUND_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$BACKGROUND_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$BACKGROUND_GUARD_READY" ] || { echo "  background prompt rollback guard did not become ready" >&2; exit 1; }
  BACKGROUND_PATCH_COMMITTED=1
fi
set +e
node "$WEB_ACCESS_PATCH" spawn-guard "$WEB_ACCESS_SNAPSHOT" "$PUI_VERSION" >/dev/null
WEB_ACCESS_GUARD_EXIT=$?
set -e
if [ "$WEB_ACCESS_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$WEB_ACCESS_SNAPSHOT")
elif [ "$WEB_ACCESS_GUARD_EXIT" -eq 76 ]; then
  WEB_ACCESS_PATCH_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$WEB_ACCESS_SNAPSHOT")
elif [ "$WEB_ACCESS_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction web search rollback guard" >&2
  exit 1
else
  WEB_ACCESS_GUARD_READY="$WEB_ACCESS_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$WEB_ACCESS_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$WEB_ACCESS_GUARD_READY" ] || { echo "  web search rollback guard did not become ready" >&2; exit 1; }
  WEB_ACCESS_PATCH_COMMITTED=1
fi
set +e
node "$SUBAGENTS_PATCH" spawn-guard "$SUBAGENTS_SNAPSHOT" "$PUI_VERSION" >/dev/null
SUBAGENTS_GUARD_EXIT=$?
set -e
if [ "$SUBAGENTS_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$SUBAGENTS_SNAPSHOT")
elif [ "$SUBAGENTS_GUARD_EXIT" -eq 76 ]; then
  SUBAGENTS_PATCH_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$SUBAGENTS_SNAPSHOT")
elif [ "$SUBAGENTS_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction subagents prompt rollback guard" >&2
  exit 1
else
  SUBAGENTS_GUARD_READY="$SUBAGENTS_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$SUBAGENTS_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$SUBAGENTS_GUARD_READY" ] || { echo "  subagents prompt rollback guard did not become ready" >&2; exit 1; }
  SUBAGENTS_PATCH_COMMITTED=1
fi
set +e
node "$SKILL_LOADER_EXTENSION" spawn-guard "$SKILL_LOADER_SNAPSHOT" "$PUI_VERSION" "$SCRIPT_DIR" >/dev/null
SKILL_LOADER_GUARD_EXIT=$?
set -e
if [ "$SKILL_LOADER_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$SKILL_LOADER_SNAPSHOT")
elif [ "$SKILL_LOADER_GUARD_EXIT" -eq 76 ]; then
  SKILL_LOADER_SNAPSHOT_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$SKILL_LOADER_SNAPSHOT")
elif [ "$SKILL_LOADER_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction skill-loader rollback guard" >&2
  exit 1
else
  SKILL_LOADER_GUARD_READY="$SKILL_LOADER_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$SKILL_LOADER_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$SKILL_LOADER_GUARD_READY" ] || { echo "  skill-loader rollback guard did not become ready" >&2; exit 1; }
  SKILL_LOADER_SNAPSHOT_COMMITTED=1
fi
set +e
node "$SESSION_COMMUNICATION_EXTENSION" spawn-guard "$SESSION_COMMUNICATION_SNAPSHOT" "$PUI_VERSION" "$SCRIPT_DIR" >/dev/null
SESSION_COMMUNICATION_GUARD_EXIT=$?
set -e
if [ "$SESSION_COMMUNICATION_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$SESSION_COMMUNICATION_SNAPSHOT")
elif [ "$SESSION_COMMUNICATION_GUARD_EXIT" -eq 76 ]; then
  SESSION_COMMUNICATION_SNAPSHOT_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$SESSION_COMMUNICATION_SNAPSHOT")
elif [ "$SESSION_COMMUNICATION_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction session communication rollback guard" >&2
  exit 1
else
  SESSION_COMMUNICATION_GUARD_READY="$SESSION_COMMUNICATION_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$SESSION_COMMUNICATION_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$SESSION_COMMUNICATION_GUARD_READY" ] || { echo "  session communication rollback guard did not become ready" >&2; exit 1; }
  SESSION_COMMUNICATION_SNAPSHOT_COMMITTED=1
fi
set +e
node "$MODEL_CATALOG_EXTENSION" spawn-guard "$MODEL_CATALOG_SNAPSHOT" "$PUI_VERSION" "$SCRIPT_DIR" >/dev/null
MODEL_CATALOG_GUARD_EXIT=$?
set -e
if [ "$MODEL_CATALOG_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$MODEL_CATALOG_SNAPSHOT")
elif [ "$MODEL_CATALOG_GUARD_EXIT" -eq 76 ]; then
  MODEL_CATALOG_SNAPSHOT_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$MODEL_CATALOG_SNAPSHOT")
elif [ "$MODEL_CATALOG_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction model catalog rollback guard" >&2
  exit 1
else
  for _ in $(seq 1 50); do [ -f "$MODEL_CATALOG_SNAPSHOT/guard-ready" ] && break; sleep 0.1; done
  if [ ! -f "$MODEL_CATALOG_SNAPSHOT/guard-ready" ]; then echo "  model catalog rollback guard did not become ready" >&2; exit 1; fi
  MODEL_CATALOG_SNAPSHOT_COMMITTED=1
fi
set +e
node "$MODEL_POLICY_EXTENSION" spawn-guard "$MODEL_POLICY_SNAPSHOT" "$PUI_VERSION" "$SCRIPT_DIR" >/dev/null
MODEL_POLICY_GUARD_EXIT=$?
set -e
if [ "$MODEL_POLICY_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$MODEL_POLICY_SNAPSHOT")
elif [ "$MODEL_POLICY_GUARD_EXIT" -eq 76 ]; then
  MODEL_POLICY_SNAPSHOT_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$MODEL_POLICY_SNAPSHOT")
elif [ "$MODEL_POLICY_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction model policy rollback guard" >&2
  exit 1
else
  MODEL_POLICY_GUARD_READY="$MODEL_POLICY_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do [ -f "$MODEL_POLICY_GUARD_READY" ] && break; sleep 0.1; done
  [ -f "$MODEL_POLICY_GUARD_READY" ] || { echo "  model policy rollback guard did not become ready" >&2; exit 1; }
  MODEL_POLICY_SNAPSHOT_COMMITTED=1
fi
set +e
node "$SESSION_TITLE_EXTENSION" spawn-guard "$SESSION_TITLE_SNAPSHOT" "$PUI_VERSION" "$SCRIPT_DIR" >/dev/null
SESSION_TITLE_GUARD_EXIT=$?
set -e
if [ "$SESSION_TITLE_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$SESSION_TITLE_SNAPSHOT")
elif [ "$SESSION_TITLE_GUARD_EXIT" -eq 76 ]; then
  SESSION_TITLE_SNAPSHOT_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$SESSION_TITLE_SNAPSHOT")
elif [ "$SESSION_TITLE_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction session-title rollback guard" >&2
  exit 1
else
  SESSION_TITLE_GUARD_READY="$SESSION_TITLE_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$SESSION_TITLE_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$SESSION_TITLE_GUARD_READY" ] || { echo "  session-title rollback guard did not become ready" >&2; exit 1; }
  SESSION_TITLE_SNAPSHOT_COMMITTED=1
fi
set +e
node "$REASONING_PATCH" spawn-guard "$REASONING_SNAPSHOT" "$PUI_VERSION" "$SCRIPT_DIR" "$REASONING_PIWEB_ROOT" "$REASONING_STANDALONE_ROOT" >/dev/null
REASONING_GUARD_EXIT=$?
set -e
if [ "$REASONING_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$REASONING_SNAPSHOT")
elif [ "$REASONING_GUARD_EXIT" -eq 76 ]; then
  REASONING_PATCH_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$REASONING_SNAPSHOT")
elif [ "$REASONING_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction reasoning-summary rollback guard" >&2
  exit 1
else
  REASONING_GUARD_READY="$REASONING_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$REASONING_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$REASONING_GUARD_READY" ] || { echo "  reasoning-summary rollback guard did not become ready" >&2; exit 1; }
  REASONING_PATCH_COMMITTED=1
fi

set +e
node "$SESSION_COMMUNICATION_PATCH" spawn-guard "$SESSION_COMMUNICATION_PATCH_SNAPSHOT" "$PUI_VERSION" "$REASONING_PIWEB_ROOT" >/dev/null
SESSION_COMMUNICATION_PATCH_GUARD_EXIT=$?
set -e
if [ "$SESSION_COMMUNICATION_PATCH_GUARD_EXIT" -eq 75 ]; then
  DEFERRED_SNAPSHOT_REMOVALS+=("$SESSION_COMMUNICATION_PATCH_SNAPSHOT")
elif [ "$SESSION_COMMUNICATION_PATCH_GUARD_EXIT" -eq 76 ]; then
  SESSION_COMMUNICATION_PATCH_COMMITTED=1
  DEFERRED_SNAPSHOT_REMOVALS+=("$SESSION_COMMUNICATION_PATCH_SNAPSHOT")
elif [ "$SESSION_COMMUNICATION_PATCH_GUARD_EXIT" -ne 0 ]; then
  echo "  could not start the outer-transaction Pi Web session communication rollback guard" >&2
  exit 1
else
  SESSION_COMMUNICATION_PATCH_GUARD_READY="$SESSION_COMMUNICATION_PATCH_SNAPSHOT/guard-ready"
  for _ in $(seq 1 50); do
    [ -f "$SESSION_COMMUNICATION_PATCH_GUARD_READY" ] && break
    sleep 0.1
  done
  [ -f "$SESSION_COMMUNICATION_PATCH_GUARD_READY" ] || { echo "  Pi Web session communication rollback guard did not become ready" >&2; exit 1; }
  SESSION_COMMUNICATION_PATCH_COMMITTED=1
fi
if [ -n "$MAC_APP_ID" ]; then
  node "$MAC_APP" commit "$MAC_APP_ID"
  MAC_APP_ID=""
fi
if [ "${#DEFERRED_SNAPSHOT_REMOVALS[@]}" -gt 0 ]; then
  for snapshot in "${DEFERRED_SNAPSHOT_REMOVALS[@]}"; do
    if [ -n "$snapshot" ]; then rm -rf -- "$snapshot"; fi
  done
fi
BACKGROUND_PATCH_COMMITTED=1
WEB_ACCESS_PATCH_COMMITTED=1
SUBAGENTS_PATCH_COMMITTED=1
SKILL_LOADER_SNAPSHOT_COMMITTED=1
SESSION_COMMUNICATION_SNAPSHOT_COMMITTED=1
MODEL_CATALOG_SNAPSHOT_COMMITTED=1
MODEL_POLICY_SNAPSHOT_COMMITTED=1
SESSION_TITLE_SNAPSHOT_COMMITTED=1
REASONING_PATCH_COMMITTED=1
SESSION_COMMUNICATION_PATCH_COMMITTED=1
echo
echo "Update complete: all doctor checks passed."
