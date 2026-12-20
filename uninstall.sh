#!/usr/bin/env bash
# PUI uninstaller for native macOS and Linux. Removes only PUI-added integration by default.
# Preserves user projects, sessions, model auth, AGENTS.md, skills, prompts, themes,
# and unrelated Pi configuration. Leaves Pi and Pi Web installed unless --full is given.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${PI_CODING_AGENT_DIR:-}" ]; then
  node "$SCRIPT_DIR/lib/pui-config.js" assert-default-profile || exit 1
fi
LIB="$SCRIPT_DIR/lib/pui-config.js"
STACK="$SCRIPT_DIR/stack.json"
STACK_READER="$SCRIPT_DIR/lib/pui-stack.js"
expand_path() { echo "${1/#\~/$HOME}"; }
jget() { node "$STACK_READER" "$STACK" "$1"; }
FULL=0
for arg in "$@"; do case "$arg" in --full) FULL=1 ;; *) echo "Unknown: $arg"; exit 64 ;; esac; done

# ---- OS detection ----
OS_TYPE="$(uname -s)"
case "$OS_TYPE" in
  Darwin) OS_NAME="macOS" ;;
  Linux)  OS_NAME="Linux" ;;
  *) echo "Unsupported OS: $OS_TYPE"; exit 1 ;;
esac

echo "=== PUI uninstall ($OS_NAME) ==="

MCP_NATIVE="$(expand_path "$(jget configPaths.mcpNative)")"
node "$LIB" assert-safe-mcp-backup "$MCP_NATIVE" >/dev/null || exit 1
if [ -f "$MCP_NATIVE" ]; then
  node "$LIB" validate "$MCP_NATIVE" >/dev/null || { echo "Invalid native MCP config" >&2; exit 1; }
fi

# Full removal invokes pi remove, which rewrites the agent settings.
if [ "$FULL" -eq 1 ]; then
  settings_path="$(jget configPaths.piSettings)"
  effective_stack="$(node "$SCRIPT_DIR/lib/pui-release.js" effective "$SCRIPT_DIR")" || exit 1
  settings_file="$(expand_path "$settings_path")"
  node "$LIB" assert-safe-mcp-backup "$settings_file" >/dev/null || exit 1
  node "$LIB" backup "$settings_file" >/dev/null || { echo "Pi settings backup failed" >&2; exit 1; }
  node -e '
    const r = require(process.argv[1]).readJsonSafe(process.argv[2]);
    if (!r.ok || (r.value.packages !== undefined && !Array.isArray(r.value.packages))) process.exit(1);
  ' "$LIB" "$settings_file" || { echo "Invalid Pi settings or packages list" >&2; exit 1; }
fi

# 1. remove PUI-created autostart — OS-specific. Compare the complete canonical
# shape first: a same-named file with user edits is preserved.
PIWEB_BIN="$(command -v pi-web 2>/dev/null || true)"
PIWEB_PATH="$(dirname "$PIWEB_BIN"):${PATH:-/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
if [ "$OS_NAME" = "macOS" ]; then
  PLIST="$HOME/Library/LaunchAgents/com.pui.piweb.plist"
  if [ -f "$PLIST" ] && [ -n "$PIWEB_BIN" ] && cmp -s "$PLIST" <(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.pui.piweb</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PIWEB_BIN</string>
    <string>--no-open</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PI_WEB_SKIP_VERSION_CHECK</key><string>1</string>
    <key>PATH</key><string>$PIWEB_PATH</string>
  </dict>
</dict>
</plist>
EOF
); then
    echo "  removing canonical LaunchAgent com.pui.piweb..."
    launchctl unload "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
  elif [ -f "$PLIST" ]; then
    echo "  LaunchAgent com.pui.piweb differs from the complete canonical shape; preserving (user-owned)." >&2
  else
    echo "  no com.pui.piweb LaunchAgent found"
  fi
elif [ "$OS_NAME" = "Linux" ]; then
  SERVICE_FILE="$HOME/.config/systemd/user/pui-piweb.service"
  if [ -f "$SERVICE_FILE" ] && [ -n "$PIWEB_BIN" ] && cmp -s "$SERVICE_FILE" <(cat <<EOF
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
); then
    echo "  removing canonical systemd user service pui-piweb..."
    systemctl --user stop pui-piweb 2>/dev/null || true
    systemctl --user disable pui-piweb 2>/dev/null || true
    rm -f "$SERVICE_FILE"
    systemctl --user daemon-reload 2>/dev/null || true
  elif [ -f "$SERVICE_FILE" ]; then
    echo "  systemd user service pui-piweb differs from the complete canonical shape; preserving (user-owned)." >&2
  else
    echo "  no pui-piweb.service found"
  fi
fi

echo "  PWA browser app: remove manually from browser settings if installed."

if [ -f "$MCP_NATIVE" ]; then
  node "$LIB" remove-server "$MCP_NATIVE" "$(jget mcp.serverName)" >/dev/null || {
    [ "$?" -eq 2 ] || { echo "  MCP removal failed" >&2; exit 1; }
    echo "  Playwright edited, preserving."
  }
fi

ASK_GUIDANCE="$(node -e 'const s=require(process.argv[1]);process.stdout.write(JSON.stringify(s.askUserQuestion.guidance))' "$STACK")"
while IFS= read -r ASK_USER_CONFIG; do
  [ -f "$ASK_USER_CONFIG" ] || continue
  set +e
  node "$LIB" remove-owned-fields "$ASK_USER_CONFIG" guidance "$ASK_GUIDANCE" >/dev/null 2>&1
  ASK_REMOVE_EXIT=$?
  set -e
  if [ "$ASK_REMOVE_EXIT" -eq 0 ]; then
    echo "  backed up and removed PUI-managed ask-user-question guidance from $ASK_USER_CONFIG"
  elif [ "$ASK_REMOVE_EXIT" -eq 2 ]; then
    echo "  ask-user-question guidance differs from the PUI-managed shape; preserving (user-owned)."
  else
    echo "  could not inspect ask-user-question guidance; preserving $ASK_USER_CONFIG." >&2
  fi
done < <(node "$LIB" config-candidate-paths "$(jget configPaths.askUserQuestion)" "$(jget askUserQuestion.configRelativePath)")

# Restore original pi-web files (undo PUI branding/icon overrides).
if command -v npm >/dev/null 2>&1; then
  GLOBAL_ROOT="$(npm root -g 2>/dev/null)" || true
  PIWEB_ROOT="${GLOBAL_ROOT}/@agegr/pi-web"
  PI_STANDALONE_ROOT="${GLOBAL_ROOT}/@earendil-works/pi-coding-agent"
  node "$SCRIPT_DIR/lib/pui-session-communication-patch.js" remove "$PIWEB_ROOT" >/dev/null || echo "  session communication broker patch differs from its owned shape; preserving."
  node "$SCRIPT_DIR/lib/pui-reasoning-summary-patch.js" remove "$PIWEB_ROOT" "$PI_STANDALONE_ROOT" "$SCRIPT_DIR" >/dev/null || echo "  reasoning-summary patch differs from its owned shape; preserving."
  if [ -d "$PIWEB_ROOT" ]; then
    node "$SCRIPT_DIR/lib/pui-pi-8782-backport.js" remove "$PIWEB_ROOT" >/dev/null || echo "  Pi virtual compaction steering patch differs from its owned shape; preserving."
    node "$SCRIPT_DIR/lib/pui-web-integration.js" remove "$SCRIPT_DIR" "$PIWEB_ROOT" >/dev/null || echo "  PUI update integration differs from its owned shape; preserving."
    find "$PIWEB_ROOT" -name "*.pui-created" -type f | while read -r marker; do
      created="${marker%.pui-created}"
      rm -f "$created" "$marker"
      echo "  removed PUI-created asset: $(basename "$created")"
    done
    find "$PIWEB_ROOT" -name "*.pui-original" -type f | while read -r bk; do
      orig="${bk%.pui-original}"
      cp "$bk" "$orig"
      rm -f "$bk"
      echo "  restored original: $(basename "$orig")"
    done
  fi
fi
node "$SCRIPT_DIR/lib/pui-goal-patch.js" remove >/dev/null || {
  [ "$?" -eq 2 ] || { echo "  pi-goal restoration failed" >&2; exit 1; }
  echo "  pi-goal patch could not verify ownership, preserving files."
}
if node "$SCRIPT_DIR/lib/pui-background-tasks-patch.js" remove >/dev/null 2>&1; then
  echo "  removed the PUI-owned pi-background-tasks compatibility patch when present"
else
  echo "  pi-background-tasks compatibility patch differs from its PUI-owned shape; preserving."
fi
if node "$SCRIPT_DIR/lib/pui-web-access-patch.js" remove >/dev/null 2>&1; then
  echo "  removed the PUI-owned pi-web-access compatibility patch when present"
else
  [ "$?" -eq 2 ] || { echo "  pi-web-access restoration failed" >&2; exit 1; }
  echo "  pi-web-access compatibility patch differs from its PUI-owned shape; preserving."
fi
if node "$SCRIPT_DIR/lib/pui-subagents-patch.js" remove >/dev/null 2>&1; then
  echo "  removed the PUI-owned pi-subagents policy patch when present"
else
  echo "  pi-subagents policy patch differs from its PUI-owned shape; preserving."
fi
node "$SCRIPT_DIR/lib/pui-update-extension.js" remove "$SCRIPT_DIR" >/dev/null || echo "  PUI update extension differs from its owned shape; preserving."
node "$SCRIPT_DIR/lib/pui-skill-loader-extension.js" remove "$SCRIPT_DIR" >/dev/null || echo "  PUI skill loader extension differs from its owned shape; preserving."
node "$SCRIPT_DIR/lib/pui-reasoning-summary-extension.js" remove "$SCRIPT_DIR" >/dev/null || echo "  PUI reasoning-summary extension differs from its owned shape; preserving."
node "$SCRIPT_DIR/lib/pui-session-title-extension.js" remove "$SCRIPT_DIR" >/dev/null || echo "  PUI session-title extension differs from its owned shape; preserving."
node "$SCRIPT_DIR/lib/pui-session-communication-extension.js" remove "$SCRIPT_DIR" >/dev/null || echo "  PUI session communication extension differs from its owned shape; preserving."
node "$SCRIPT_DIR/lib/pui-model-catalog-extension.js" remove "$SCRIPT_DIR" >/dev/null || echo "  PUI model catalog extension differs from its owned shape; preserving."
node "$SCRIPT_DIR/lib/pui-model-policy-extension.js" remove "$SCRIPT_DIR" >/dev/null || echo "  PUI model policy extension differs from its owned shape; preserving."

if [ "$FULL" -eq 1 ]; then
  echo "  --full: removing PUI-selected Pi packages..."
  configured="$(node -e '
    const s = JSON.parse(process.argv[1]), file = process.argv[2];
    const packages = require("node:fs").existsSync(file) ? require(file).packages || [] : [];
    for (const spec of new Set([...s.piPackages, ...(s.retiredPiPackages || [])])) {
      const name = spec.replace(/@\d+\.\d+\.\d+$/, "");
      // After migration, any adapter registration belongs to the user.
      if (name === "npm:pi-mcp-adapter") continue;
      if (packages.some(p => typeof p === "string" && (p === name || p.startsWith(name + "@")))) console.log(name);
    }' "$effective_stack" "$settings_file")"
  for spec in $configured; do
    echo "    pi remove $spec"
    pi remove "$spec" 2>&1 | sed 's/^/      /'
  done
  echo "  --full: uninstalling pi-web and pi (npm globals)..."
  npm uninstall -g "@agegr/pi-web" >/dev/null
  npm uninstall -g "@earendil-works/pi-coding-agent" >/dev/null
else
  echo "  Pi packages, pi-web, and pi are left installed (use --full to remove them too)."
fi

echo "  Preserved: ~/.pi/agent (sessions, settings, auth, skills, prompts, themes)."
echo "  Preserved: unrelated MCP servers and pi-web-access settings."
echo "  Preserved: pi and pi-web (unless --full)."
echo
echo "PUI uninstall complete."
