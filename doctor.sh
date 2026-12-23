#!/usr/bin/env bash
# PUI diagnostics for native macOS and Linux. Reports facts; does not mutate by default.
set -uo pipefail
if [ "$#" -gt 0 ]; then echo "Unknown argument: $1" >&2; exit 64; fi
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${PI_CODING_AGENT_DIR:-}" ]; then
  node "$SCRIPT_DIR/lib/pui-config.js" assert-default-profile || exit 1
fi
LIB="$SCRIPT_DIR/lib/pui-config.js"
STACK="$SCRIPT_DIR/stack.json"
STACK_READER="$SCRIPT_DIR/lib/pui-stack.js"
expand_path() { echo "${1/#\~/$HOME}"; }
jget() { node "$STACK_READER" "$STACK" "$1"; }
has_cmd() { command -v "$1" >/dev/null 2>&1; }
status_line() { printf "  %-30s %-22s %s\n" "$1" "$2" "$3"; [ "$2" = "FAIL" ] && FAILS=$((FAILS+1)); return 0; }
# Exit 0 when node version string $1 >= semver $2.
node_version_ok() {
  node -e 'const a=process.argv[1].replace(/^v/,"").split(".").map(Number);const b=process.argv[2].split(".").map(Number);for(let i=0;i<3;i++){if((a[i]||0)!==(b[i]||0))process.exit((a[i]||0)>(b[i]||0)?0:1)}process.exit(0)' "$1" "$2"
}

FAILS=0
MIN_NODE="$(jget minimumNode)"
PIWEB_URL="$(jget piWeb.url)"
PIWEB_ROOT="$(npm root -g 2>/dev/null)/@agegr/pi-web"

# ---- OS detection ----
OS_TYPE="$(uname -s)"
case "$OS_TYPE" in
  Darwin) OS_NAME="macOS"; OS_PRETTY="$(sw_vers -productName) $(sw_vers -productVersion 2>/dev/null || echo Darwin)" ;;
  Linux)  OS_NAME="Linux";  OS_PRETTY="Linux $(cut -d= -f2 /etc/os-release 2>/dev/null | head -1 || echo unknown)" ;;
  *) OS_NAME="unknown"; OS_PRETTY="$OS_TYPE" ;;
esac

echo "=== PUI doctor ($OS_NAME) ==="
status_line "OS" "PASS" "$OS_PRETTY"

if has_cmd node; then
  if node_version_ok "$(node --version)" "$MIN_NODE"; then status_line "Node" "PASS" "$(node --version)"
  else status_line "Node" "FAIL" "$(node --version) (min $MIN_NODE)"; fi
else
  status_line "Node" "FAIL" "not found"
fi
has_cmd npm && status_line "npm" "PASS" "$(npm --version)" || status_line "npm" "FAIL" "absent"
has_cmd git && status_line "Git" "PASS" "$(git --version)" || status_line "Git" "FAIL" "absent"

has_cmd pi && status_line "Pi version" "PASS" "$(pi --version 2>/dev/null)" || status_line "Pi version" "FAIL" "pi not on PATH"
if has_cmd pi-web; then
  GLOBAL_ROOT="$(npm root -g)"
  PIWEB_PKG="$GLOBAL_ROOT/@agegr/pi-web/package.json"
  PIWEB_VERSION="$(node -e 'console.log(require(process.argv[1]).version)' "$PIWEB_PKG" 2>/dev/null || true)"
  [ "$PIWEB_VERSION" = "$(jget upstream.gui.version)" ] && status_line "Pi Web version" "PASS" "$PIWEB_VERSION" || status_line "Pi Web version" "FAIL" "$PIWEB_VERSION expected $(jget upstream.gui.version)"
  PW_CA_PKG="$GLOBAL_ROOT/@agegr/pi-web/node_modules/@earendil-works/pi-coding-agent/package.json"
  PW_CA="$(node -e 'process.stdout.write(String(require(process.argv[1]).version||""))' "$PW_CA_PKG" 2>/dev/null || true)"
  [ -n "$PW_CA" ] && [ "$PW_CA" = "$(jget upstream.agentRuntime.version)" ] && status_line "Pi Web-resolved Pi" "PASS" "$PW_CA" || status_line "Pi Web-resolved Pi" "FAIL" "${PW_CA:-missing} expected $(jget upstream.agentRuntime.version)"
  PI_VER="$(pi --version 2>/dev/null | sed 's/[^0-9.]//g')"
  [ "$PI_VER" = "$(jget upstream.agentRuntime.version)" ] && [ "$PW_CA" = "$(jget upstream.agentRuntime.version)" ] && status_line "runtime parity" "PASS" "$PI_VER" || status_line "runtime parity" "FAIL" "pi=$PI_VER piweb=${PW_CA:-missing} expected=$(jget upstream.agentRuntime.version)"
else
  status_line "Pi Web version" "FAIL" "not on PATH"
fi
# Temporary Pi virtual compaction steering patch used by Pi Web.
if node "$SCRIPT_DIR/lib/pui-pi-8782-backport.js" verify "$SCRIPT_DIR" "$PIWEB_ROOT" >/dev/null 2>&1; then
  status_line "Pi virtual compaction steering patch" "PASS" "Pi Web runtime $(jget upstream.agentRuntime.version) patched"
else
  status_line "Pi virtual compaction steering patch" "FAIL" "missing or drifted"
fi
# Display-only Responses reasoning-summary compatibility patch.
PI_STANDALONE_ROOT="$(npm root -g 2>/dev/null)/@earendil-works/pi-coding-agent"
if node "$SCRIPT_DIR/lib/pui-reasoning-summary-patch.js" verify "$SCRIPT_DIR" "$PIWEB_ROOT" "$PI_STANDALONE_ROOT" >/dev/null 2>&1; then
  status_line "reasoning-summary display patch" "PASS" "Pi Web and standalone Pi"
else
  status_line "reasoning-summary display patch" "FAIL" "missing or drifted"
fi
if node "$SCRIPT_DIR/lib/pui-session-communication-patch.js" verify "$SCRIPT_DIR" "$PIWEB_ROOT" >/dev/null 2>&1; then
  status_line "session communication broker" "PASS" "Pi Web-only broker v1"
else
  status_line "session communication broker" "FAIL" "missing or drifted"
fi

PI_AGENT_DIR="$(expand_path "$(jget configPaths.piAgentDir)")"
PUI_SUBAGENTS_CONFIG="$(expand_path "$(jget configPaths.puiSubagents)")"
PUI_REASONING_SUMMARIES="$(expand_path "$(jget configPaths.puiReasoningSummaries)")"
PUI_SESSION_TITLES="$(expand_path "$(jget configPaths.puiSessionTitles)")"
PUI_MODEL_POLICY_CONFIG="$(expand_path "$(jget configPaths.puiModelPolicy)")"
PI_SETTINGS="$(expand_path "$(jget configPaths.piSettings)")"
PI_WEB_ACCESS="$(node "$LIB" resolve-web-config-path "$(jget configPaths.piWebAccess)" "$(jget configPaths.piAgentDir)")" || { echo "  web config path resolution failed" >&2; exit 1; }
MCP_NATIVE="$(expand_path "$(jget configPaths.mcpNative)")"
MCP_SHARED="$(expand_path "$(jget configPaths.mcpShared)")"

pi list 2>&1 | grep -q pi-subagents && status_line "package: pi-subagents" "PASS" "" || status_line "package: pi-subagents" "FAIL" ""
pi list 2>&1 | grep -q pi-web-access && status_line "package: pi-web-access" "PASS" "" || status_line "package: pi-web-access" "FAIL" ""
pi list 2>&1 | grep -q pi-goal && status_line "package: pi-goal" "PASS" "" || status_line "package: pi-goal" "FAIL" ""
pi list 2>&1 | grep -q pi-accounts && status_line "package: pi-accounts" "PASS" "" || status_line "package: pi-accounts" "FAIL" ""
pi list 2>&1 | grep -q pi-usage && status_line "package: pi-usage" "PASS" "" || status_line "package: pi-usage" "FAIL" ""
pi list 2>&1 | grep -q rpiv-ask-user-question && status_line "package: rpiv-ask-user-question" "PASS" "" || status_line "package: rpiv-ask-user-question" "FAIL" ""
pi list 2>&1 | grep -q pi-background-tasks && status_line "package: pi-background-tasks" "PASS" "" || status_line "package: pi-background-tasks" "FAIL" ""

ASK_USER_CONFIG="$(node "$LIB" resolve-config-path "$(jget configPaths.askUserQuestion)" "$(jget askUserQuestion.configRelativePath)")"
ASK_GUIDANCE="$(node -e 'const s=require(process.argv[1]);process.stdout.write(JSON.stringify(s.askUserQuestion.guidance))' "$STACK")"
if node "$LIB" verify-owned-fields "$ASK_USER_CONFIG" guidance "$ASK_GUIDANCE" >/dev/null 2>&1; then
  status_line "ask-user-question guidance" "PASS" "$ASK_USER_CONFIG"
else
  status_line "ask-user-question guidance" "FAIL" "missing or mismatched: $ASK_USER_CONFIG"
fi


# pi-goal continuation limits and completion review
PI_GOAL="$(expand_path "$(jget configPaths.piGoal)")"
if node "$LIB" verify-owned-fields "$PI_GOAL" continuationLimits "$(jget goal.continuationLimits)" >/dev/null 2>&1; then
  status_line "pi-goal continuation limits" "PASS" "matches stack.json"
else
  status_line "pi-goal continuation limits" "FAIL" "automaticTurns or noProgressTurns missing or incorrect"
fi
if ! node "$SCRIPT_DIR/lib/pui-goal-patch.js" verify-review >/dev/null 2>&1; then
  status_line "pi-goal completion review" "FAIL" "review patch missing or modified"
elif review_policy="$(node "$SCRIPT_DIR/lib/pui-goal-patch.js" review-policy "$PI_GOAL" 2>/dev/null)"; then
  status_line "pi-goal completion review" "PASS" "$review_policy for new goals"
else
  status_line "pi-goal completion review" "FAIL" "invalid review settings"
fi

[ -f "$PI_SETTINGS" ] && node -e 'const s=require(process.argv[1]);const r=["read","bash","edit","write","grep","find","ls"];for(const t of r)if(!Array.isArray(s.defaultTools)||s.defaultTools.indexOf(t)<0)process.exit(1)' "$PI_SETTINGS" && status_line "default tool set" "PASS" "" || status_line "default tool set" "WARN" "missing"
managed_packages="$(node "$SCRIPT_DIR/lib/pui-release.js" effective "$SCRIPT_DIR" piPackages)" || exit 1
for spec in $managed_packages; do
  node -e 'const s=require(process.argv[1]);process.exit(Array.isArray(s.packages)&&s.packages.includes(process.argv[2])?0:1)' "$PI_SETTINGS" "$spec" 2>/dev/null && status_line "managed pin: $spec" "PASS" "" || status_line "managed pin: $spec" "FAIL" ""
done
[ -f "$PI_WEB_ACCESS" ] && node -e 'const w=require(process.argv[1]);if(w.searchRouting.providers.indexOf("duckduckgo")<0||w.fetchRouting.allowRemoteHostedProviders!==false)process.exit(1)' "$PI_WEB_ACCESS" && status_line "web routing" "PASS" "duckduckgo+http" || status_line "web routing" "WARN" "missing"
if MCP_ERR="$(node "$LIB" verify-mcp "$MCP_NATIVE" "$MCP_SHARED" "$PI_SETTINGS" 2>&1)"; then
  status_line "Playwright MCP" "PASS" "native; 6 direct tools; others deferred"
else
  MCP_REASON="$(printf '%s' "$MCP_ERR" | tr '\r\n' '  ' | sed 's/^[[:space:]]*MCP:[[:space:]]*//; s/[[:space:]][[:space:]]*/ /g; s/^ //; s/ $//')"
  status_line "Playwright MCP" "FAIL" "${MCP_REASON:-missing or mismatched native configuration, or adapter conflict}"
fi

# pi-background-tasks guidance, runtime isolation, idle activity, PTY guard, and native binding
if node "$SCRIPT_DIR/lib/pui-background-tasks-patch.js" verify >/dev/null 2>&1; then
  status_line "pi-background-tasks patch" "PASS" "compact guidance; isolated state; idle activity; PTY kill guard"
else
  status_line "pi-background-tasks patch" "FAIL" "missing or drifted"
fi
if node "$SCRIPT_DIR/lib/pui-web-access-patch.js" verify >/dev/null 2>&1; then
  status_line "pi-web-access patch" "PASS" "provider search limits"
else
  status_line "pi-web-access patch" "FAIL" "missing or drifted"
fi
if node "$SCRIPT_DIR/lib/pui-native-check.js" verify "$PI_AGENT_DIR/npm" >/dev/null 2>&1; then
  status_line "pi-background-tasks native" "PASS" "node-pty loads"
else
  status_line "pi-background-tasks native" "FAIL" "node-pty binding missing"
fi
# pi-subagents taxonomy, capabilities, mapped model, and reasoning policy
if node "$LIB" validate-model-mappings "$PUI_SUBAGENTS_CONFIG" >/dev/null 2>&1; then
  status_line "subagent model mappings" "PASS" "$PUI_SUBAGENTS_CONFIG"
else
  status_line "subagent model mappings" "FAIL" "missing or invalid: $PUI_SUBAGENTS_CONFIG"
fi
if node "$SCRIPT_DIR/lib/pui-subagents-patch.js" verify >/dev/null 2>&1; then
  status_line "subagent policy" "PASS" "taxonomy, capabilities, model, and reasoning"
else
  status_line "subagent policy" "FAIL" "missing or drifted"
fi
node "$SCRIPT_DIR/lib/pui-update-extension.js" verify "$SCRIPT_DIR" >/dev/null 2>&1 && status_line "PUI installed identity" "PASS" "extension manifest" || status_line "PUI installed identity" "FAIL" "missing or mismatched"
node "$SCRIPT_DIR/lib/pui-skill-loader-extension.js" verify "$SCRIPT_DIR" >/dev/null 2>&1 && status_line "PUI skill loader" "PASS" "load_skill extension" || status_line "PUI skill loader" "FAIL" "missing or mismatched"
node "$SCRIPT_DIR/lib/pui-reasoning-summary-extension.js" verify "$SCRIPT_DIR" >/dev/null 2>&1 && status_line "PUI reasoning summaries" "PASS" "request policy extension" || status_line "PUI reasoning summaries" "FAIL" "extension missing or mismatched"
if node "$LIB" validate-reasoning-summary-modes "$PUI_REASONING_SUMMARIES" >/dev/null 2>&1; then
  status_line "reasoning-summary modes" "PASS" "$PUI_REASONING_SUMMARIES"
else
  status_line "reasoning-summary modes" "FAIL" "missing or invalid: $PUI_REASONING_SUMMARIES"
fi
node "$SCRIPT_DIR/lib/pui-session-title-extension.js" verify "$SCRIPT_DIR" >/dev/null 2>&1 && status_line "PUI session titles" "PASS" "automatic title extension" || status_line "PUI session titles" "FAIL" "extension missing or mismatched"
node "$SCRIPT_DIR/lib/pui-session-communication-extension.js" verify "$SCRIPT_DIR" >/dev/null 2>&1 && status_line "PUI session communication" "PASS" "five Pi Web peer-session tools" || status_line "PUI session communication" "FAIL" "extension missing or mismatched"
node "$SCRIPT_DIR/lib/pui-model-catalog-extension.js" verify "$SCRIPT_DIR" >/dev/null 2>&1 && status_line "PUI model catalog" "PASS" "model_list tool" || status_line "PUI model catalog" "FAIL" "extension missing or mismatched"
node "$SCRIPT_DIR/lib/pui-model-policy-extension.js" verify "$SCRIPT_DIR" >/dev/null 2>&1 && status_line "PUI model policy" "PASS" "model policy extension" || status_line "PUI model policy" "FAIL" "extension missing or mismatched"
if node "$LIB" validate-model-policy "$PUI_MODEL_POLICY_CONFIG" >/dev/null 2>&1; then
  if [ -f "$PUI_MODEL_POLICY_CONFIG" ]; then
    status_line "model-policy configuration" "PASS" "$PUI_MODEL_POLICY_CONFIG"
  else
    status_line "model-policy configuration" "PASS" "not configured (unrestricted)"
  fi
else
  status_line "model-policy configuration" "FAIL" "invalid: $PUI_MODEL_POLICY_CONFIG"
fi
if node "$LIB" validate-session-titles "$PUI_SESSION_TITLES" >/dev/null 2>&1; then
  status_line "session-title models" "PASS" "$PUI_SESSION_TITLES"
else
  status_line "session-title models" "FAIL" "missing or invalid: $PUI_SESSION_TITLES"
fi
node "$SCRIPT_DIR/lib/pui-web-integration.js" verify "$SCRIPT_DIR" "$PIWEB_ROOT" >/dev/null 2>&1 && status_line "PUI update bridge" "PASS" "Pi Web $(jget upstream.gui.version)" || status_line "PUI update bridge" "FAIL" "missing or mismatched"

APP_MODE=Web
AUTOSTART_REGISTERED=0
if [ "$OS_NAME" = "macOS" ]; then
  if APP_MODE="$(node "$SCRIPT_DIR/lib/pui-mac-app-mode.js" verify)"; then
    status_line "app mode" "PASS" "$APP_MODE"
  else
    status_line "app mode" "FAIL" "check PUI app files, revision and LaunchAgent"
  fi
  PLIST_LABEL="com.pui.piweb"
  MAC_RUNTIME="$(node "$SCRIPT_DIR/lib/pui-updater.js" inspect-mac)" || MAC_RUNTIME=failed
  if LAUNCH_INFO="$(launchctl print "gui/$(id -u)/$PLIST_LABEL" 2>/dev/null)"; then
    AUTOSTART_REGISTERED=1
    if [ "$MAC_RUNTIME" = loaded ]; then
      status_line "autostart registration" "PASS" "$PLIST_LABEL loaded"
    else
      status_line "autostart registration" "FAIL" "could not verify $PLIST_LABEL and its listener"
    fi
    if [ "$MAC_RUNTIME" = loaded ] && printf '%s\n' "$LAUNCH_INFO" | grep -q "state = running"; then
      status_line "autostart runtime" "PASS" "state=running"
    else
      LAUNCH_STATE="$(printf '%s\n' "$LAUNCH_INFO" | sed -n 's/^[[:space:]]*state = //p' | head -1)"
      LAST_EXIT="$(printf '%s\n' "$LAUNCH_INFO" | sed -n 's/^[[:space:]]*last exit code = //p' | head -1)"
      status_line "autostart runtime" "FAIL" "state=${LAUNCH_STATE:-not running}; last-exit=${LAST_EXIT:-unknown}"
    fi
  else
    status_line "autostart registration" "WARN" "no $PLIST_LABEL"
    status_line "autostart runtime" "NOT CHECKED" "not registered"
  fi
elif [ "$OS_NAME" = "Linux" ]; then
  SERVICE_NAME="pui-piweb"
  if systemctl --user is-enabled "$SERVICE_NAME" >/dev/null 2>&1; then
    AUTOSTART_REGISTERED=1
    status_line "autostart registration" "PASS" "$SERVICE_NAME.service enabled"
    if systemctl --user is-active --quiet "$SERVICE_NAME"; then
      status_line "autostart runtime" "PASS" "active"
    else
      ACTIVE_STATE="$(systemctl --user is-active "$SERVICE_NAME" 2>/dev/null || true)"
      status_line "autostart runtime" "FAIL" "${ACTIVE_STATE:-inactive}"
    fi
  else
    status_line "autostart registration" "WARN" "no $SERVICE_NAME.service"
    status_line "autostart runtime" "NOT CHECKED" "not registered"
  fi
else
  status_line "autostart registration" "NOT CHECKED" ""
  status_line "autostart runtime" "NOT CHECKED" ""
fi

if [ "$OS_NAME" = "macOS" ]; then
  case "$MAC_RUNTIME" in
    loaded|detached) status_line "Pi Web health" "PASS" "verified listener and bridge" ;;
    stopped) status_line "Pi Web health" "WARN" "not running on $PIWEB_URL" ;;
    *) status_line "Pi Web health" "FAIL" "check LaunchAgent, listener and bridge on $PIWEB_URL" ;;
  esac
elif curl -sf --max-time 5 "$PIWEB_URL" >/dev/null 2>&1; then
  status_line "Pi Web health" "PASS" "HTTP 200"
elif [ "$AUTOSTART_REGISTERED" -eq 1 ]; then
  status_line "Pi Web health" "FAIL" "managed service did not answer on $PIWEB_URL"
else
  status_line "Pi Web health" "WARN" "not running on $PIWEB_URL"
fi

if [ "$APP_MODE" = Web ] || [ "$APP_MODE" = Legacy ]; then
  status_line "PWA status" "USER ACTION REQUIRED" "verify browser install manually"
fi
if [ "$FAILS" -gt 0 ]; then exit 1; fi
exit 0
