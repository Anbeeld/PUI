(() => {
  "use strict";
  const SKIP_KEY = "pui.skippedVersion";
  const mac = document.currentScript?.dataset.puiMac === "true";
  const macVersion = mac && document.currentScript.src ? new URL(document.currentScript.src).searchParams.get("pui") : null;
  const windows = document.currentScript?.dataset.puiWindows === "true";
  const supportsQuit = mac || windows;
  const POLL_INTERVAL_MS = 1000;
  // A reachable Pi Web without a transaction status is not proof of progress:
  // the bridge discards a stale status and answers with plain discovery.
  const STATUS_GAP_LIMIT = 15;
  const UNREACHABLE_LIMIT_MS = 15 * 60 * 1000;
  // Every unanswered poll costs POLL_INTERVAL_MS, so the limit above is reached
  // after this many consecutive unreachable responses.
  const UNREACHABLE_POLLS = Math.ceil(UNREACHABLE_LIMIT_MS / POLL_INTERVAL_MS);
  const TERMINAL_RESULTS = ["success", "rolled-back", "recovery-required", "aborted"];
  const phaseText = {
    waiting: "Waiting for active Pi sessions…",
    preparing: "Preparing update…",
    installing: "Installing…",
    restarting: "Restarting Pi Web…",
    verifying: "Verifying…",
    restoring: "Restoring previous version…",
  };
  let card;
  let dismissed = false;
  let restartButton;
  let quitButton;
  let discoveryGeneration = 0;
  let quitCheck;

  function installStyles() {
    const style = document.createElement("style");
    style.textContent = `
      .pui-update-card {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 2147483647;
        box-sizing: border-box;
        width: min(360px, calc(100vw - 36px));
        min-height: 112px;
        padding: 18px;
        border: 1px solid var(--border, #e0e0e0);
        border-radius: 12px;
        background: var(--bg-panel, #f5f5f5);
        color: var(--text, #1a1a1a);
        box-shadow: 0 12px 32px rgba(0, 0, 0, .18);
        font: 14px/1.45 var(--font-sans, ui-sans-serif, system-ui, sans-serif);
      }
      .pui-update-message { min-height: 20px; overflow-wrap: anywhere; }
      .pui-update-message-with-close { padding-right: 34px; }
      .pui-update-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 14px;
      }
      .pui-update-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        height: 40px;
        padding: 0 14px;
        border: 1px solid var(--border, #e0e0e0);
        border-radius: 8px;
        background: var(--bg, #fff);
        color: var(--text, #1a1a1a);
        font: inherit;
        line-height: 1;
        cursor: pointer;
      }
      .pui-update-button:hover { background: var(--bg-hover, #eee); }
      .pui-update-button:focus-visible {
        outline: 2px solid var(--accent, #2563eb);
        outline-offset: 2px;
      }
      .pui-update-primary {
        border-color: var(--accent, #2563eb);
        background: var(--accent, #2563eb);
        color: var(--bg, #fff);
      }
      .pui-update-primary:hover { background: var(--accent-hover, #1d4ed8); }
      .pui-update-close {
        position: absolute;
        top: 12px;
        right: 12px;
        width: 32px;
        height: 32px;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--text-muted, #6b7280);
      }
      .pui-update-close::before,
      .pui-update-close::after {
        content: "";
        position: absolute;
        top: 50%;
        left: 50%;
        width: 14px;
        height: 2px;
        border-radius: 1px;
        background: currentColor;
      }
      .pui-update-close::before { transform: translate(-50%, -50%) rotate(45deg); }
      .pui-update-close::after { transform: translate(-50%, -50%) rotate(-45deg); }
      .pui-update-close:hover {
        background: var(--bg-hover, #eee);
        color: var(--text, #1a1a1a);
      }
      .pui-quit-button,
      .pui-restart-button {
        position: fixed;
        right: 4px;
        bottom: 4px;
        z-index: 2147483646;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: none;
        border-radius: 7px;
        background: transparent;
        color: rgb(128, 136, 150);
        transition: background 0.3s, color 0.3s;
      }
      .pui-restart-button--left { right: 36px; }
      .pui-quit-button:hover:not(:disabled),
      .pui-restart-button:hover:not(:disabled) {
        background: var(--bg-hover, #eee);
        color: rgb(96, 106, 122);
        border: none;
      }
      .pui-quit-button:disabled,
      .pui-restart-button:disabled {
        opacity: .6;
        cursor: default;
      }
    `;
    (document.head || document.body).appendChild(style);
  }

  function ensureCard() {
    if (card) return card;
    card = document.createElement("section");
    card.className = "pui-update-card";
    card.dataset.puiUpdate = "bottom-right";
    card.setAttribute("role", "status");
    document.body.appendChild(card);
    return card;
  }

  function dismiss() {
    if (card) { card.remove(); card = null; }
    dismissed = true;
  }

  function button(label, action, variant = "") {
    const element = document.createElement("button");
    element.className = `pui-update-button${variant ? ` pui-update-${variant}` : ""}`;
    element.textContent = label;
    element.addEventListener("click", action);
    return element;
  }

  function closeButton(action = dismiss) {
    const close = button("", action);
    close.className += " pui-update-close";
    close.setAttribute("aria-label", "Close update notification");
    return close;
  }

  function message(primary, secondary = "", reserveClose = false) {
    const element = document.createElement("div");
    element.className = `pui-update-message${reserveClose ? " pui-update-message-with-close" : ""}`;
    element.append(primary);
    if (secondary) element.append(document.createElement("br"), secondary);
    return element;
  }

  function actionRow() {
    const element = document.createElement("div");
    element.className = "pui-update-actions";
    return element;
  }

  function showAvailable(info) {
    const node = ensureCard();
    node.replaceChildren();
    node.append(message(`PUI v${info.latestVersion} is available`, "", true), closeButton());
    const actions = actionRow();
    actions.append(button("Install", () => updatePUI(() => install(info.latestVersion)), "primary"));
    actions.append(button("Skip version", () => {
      localStorage.setItem(SKIP_KEY, info.latestVersion);
      dismiss();
    }));
    node.append(actions);
  }

  function showProgress(target, phase) {
    const node = ensureCard();
    node.replaceChildren(message(`Updating PUI to v${target}`, phaseText[phase] || phase, true), closeButton());
  }

  function acknowledgeUpdate(status) {
    const headers = supportsQuit ? { "X-PUI-Update-Status": JSON.stringify([status.id, status.target, status.phase, status.result]) } : undefined;
    return fetch("/api/app-update", { method: "DELETE", headers }).catch(() => {});
  }

  function showTerminal(status) {
    const node = ensureCard();
    if (status.result === "aborted") {
      node.replaceChildren(message(`Update was not applied. PUI v${status.currentVersion || "current"} remains installed.`, "", true), closeButton());
      acknowledgeUpdate(status);
      return;
    }
    const summary = status.result === "success"
      ? `PUI v${status.target} installed`
      : status.result === "rolled-back"
        ? `Update failed. PUI v${status.restored} was restored.`
        : `Update failed and needs manual recovery: ${status.error || "unknown error"}`;
    // A rolled-back update keeps the restored-version sentence and adds the
    // recorded reason, otherwise the failure stays undiagnosable from the UI.
    const reason = status.result === "rolled-back" && status.error ? `Reason: ${status.error}` : "";
    node.replaceChildren(message(summary, reason, true), closeButton());
    if (status.result !== "recovery-required") {
      const actions = actionRow();
      actions.append(button("Reload PUI", async () => {
        await acknowledgeUpdate(status);
        location.reload();
      }, "primary"));
      node.append(actions);
    }
  }

  // Replaces unbounded waiting with an explicit user decision. Resolves when the
  // user chooses to keep waiting, so polling continues from where it paused.
  function pausePolling(title, body) {
    return new Promise((resolve) => {
      const node = ensureCard();
      node.replaceChildren(message(title, body));
      const actions = actionRow();
      actions.append(button("Reload PUI", () => location.reload(), "primary"));
      actions.append(button("Keep waiting", () => {
        if (quitCheck) return;
        // Keeping waiting means watching progress again: clear the dismissed
        // flag so the next poll repaints the card, then drop the paused card.
        dismissed = false;
        if (card) { card.remove(); card = null; }
        resolve();
      }));
      node.append(actions);
    });
  }

  function isLifecycleFailure(status) {
    return !status.target && status.phase === "failed" && status.result === "failed";
  }

  async function poll(target, transactionId) {
    // Polling stays inside one transaction for as long as that transaction
    // reports a phase. It only ends on a terminal result, or by handing control
    // back to the user when Pi Web stops reporting progress or stops answering.
    let statusGap = 0;
    let unrelatedPhase = false;
    let unreachablePolls = 0;
    for (;;) {
      let phase = null;
      let progressError;
      let reachable = false;
      try {
        const response = await fetch("/api/app-update", { cache: "no-store" });
        if (response.ok) {
          const status = await response.json();
          reachable = true;
          // A terminal result always (re)appears so the user can act (e.g. reload after success).
          if (TERMINAL_RESULTS.includes(status.result)) {
            dismissed = false;
            return showTerminal(status);
          }
          if (supportsQuit && isLifecycleFailure(status)) return lifecycleFailed("PUI action", status.error, status);
          // Another tab may have acknowledged success, or verification
          // may have been interrupted. Discovery only confirms the version.
          if ((windows || macVersion) && status.currentVersion === target
              && typeof status.updateAvailable === "boolean" && !status.error
              && !status.id && !status.phase && !status.result && !status.target) {
            dismissed = false;
            const actions = actionRow();
            actions.append(button("Reload PUI", () => location.reload(), "primary"));
            ensureCard().replaceChildren(message(`Pi Web reports PUI v${target}`, "Update outcome unavailable.", true), closeButton(), actions);
            return;
          }
          if (status.phase) {
            // A different worker can replace the update status between polls.
            if (supportsQuit && (status.target !== target || (transactionId && status.id !== transactionId)
              || !Object.hasOwn(phaseText, status.phase))) {
              unrelatedPhase = true;
            } else {
              transactionId ??= status.id;
              phase = status.phase;
              if (mac && typeof status.error === "string") progressError = status.error;
            }
          }
        }
      } catch {
        // Pi Web is restarting or unreachable; counted as unreachability below.
      }
      if (phase) {
        // waiting/installing/verifying/restoring may legitimately last minutes,
        // so a reported phase is never timed out.
        statusGap = 0;
        unrelatedPhase = false;
        unreachablePolls = 0;
        // While dismissed, hide progress updates until a terminal result brings the card back.
        if (!dismissed) showProgress(target, progressError || phase);
      } else if (reachable) {
        unreachablePolls = 0;
        statusGap += 1;
        // Neither discovery nor another worker's status proves update progress.
        if (statusGap >= STATUS_GAP_LIMIT) {
          statusGap = 0;
          const waiting = pausePolling("PUI stopped reporting update progress", "Reload PUI to see the installed version.");
          if (unrelatedPhase) {
            // End this update's hold on Restart and Quit until polling resumes.
            waiting.then(() => updatePUI(() => poll(target, transactionId)));
            return;
          }
          await waiting;
        }
      } else {
        statusGap = 0;
        unreachablePolls += 1;
        if (unreachablePolls >= UNREACHABLE_POLLS) {
          unreachablePolls = 0;
          await pausePolling("Pi Web has not responded for 15 minutes", "The update may still be running. Reload PUI to check the result.");
        } else if (!dismissed) {
          showProgress(target, "restarting");
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }

  async function updatePUI(action) {
    if (!supportsQuit) return action();
    if (restartButton.disabled) return;
    setLifecycleBusy(true);
    try { await action(); }
    finally { setLifecycleBusy(false); }
  }

  async function install(target) {
    dismissed = false;
    showProgress(target, "preparing");
    let response;
    try {
      response = await fetch("/api/app-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target }),
      });
    } catch {
      // An unreachable Pi Web rejects here; without this the card would stay on
      // "Preparing update…" forever.
      const node = ensureCard();
      node.replaceChildren(message("Could not reach Pi Web", "The update was not started. Reload PUI and then try again."));
      const actions = actionRow();
      actions.append(button("Reload PUI", () => location.reload(), "primary"));
      node.append(actions);
      return;
    }
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      ensureCard().replaceChildren(message(error.error || "Update could not be started", "", true), closeButton());
      return;
    }
    await poll(target);
  }

  async function checkOnce(afterRestart = false, afterSuccess = false) {
    const generation = ++discoveryGeneration;
    try {
      const response = await fetch("/api/app-update", { cache: "no-store" });
      if (!response.ok) return;
      const info = await response.json();
      if (quitCheck) await quitCheck;
      if (supportsQuit && (restartButton.disabled || generation !== discoveryGeneration)) return;
      // Older Mac tabs reload without sending the transaction identity. Only
      // the page already serving the installed target can finish that cleanup.
      if (!afterSuccess && macVersion && info.target === macVersion && info.currentVersion === macVersion
          && info.id && info.phase === "complete" && info.result === "success") {
        const reply = await acknowledgeUpdate(info);
        if (quitCheck) await quitCheck;
        if (restartButton.disabled || generation !== discoveryGeneration) return;
        // A different transaction may have replaced this one during DELETE.
        if (reply?.ok) return checkOnce(afterRestart, true);
      }
      if (TERMINAL_RESULTS.includes(info.result)) return showTerminal(info);
      if (info.result === "restarted" && !afterRestart) {
        // The desktop-enabled bridge already consumed this restart on GET.
        if (!supportsQuit) await acknowledgeUpdate(info);
        return checkOnce(true, afterSuccess);
      }
      if (isLifecycleFailure(info)) return lifecycleFailed(supportsQuit ? "PUI action" : "Pi Web restart", info.error, info);
      if (info.phase && info.target) return updatePUI(() => poll(info.target, info.id));
      if (info.updateAvailable && localStorage.getItem(SKIP_KEY) !== info.latestVersion) showAvailable(info);
    } catch {
      // Update discovery is optional and must never prevent PUI from launching.
    }
  }

  function lifecycleButton(label, action, className, glyph) {
    const control = button("", action);
    control.className = `pui-update-button ${className}`;
    control.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${glyph}</svg>`;
    control.setAttribute("aria-label", label);
    control.title = label;
    document.body.appendChild(control);
    return control;
  }

  function setLifecycleBusy(busy, { checkingQuit = false } = {}) {
    // A slow discovery response can arrive after the controls have been re-enabled.
    if (supportsQuit && busy && !checkingQuit) discoveryGeneration++;
    restartButton.disabled = busy;
    if (quitButton) quitButton.disabled = busy;
  }

  function showRestartProgress() {
    ensureCard().replaceChildren(message("Restarting Pi Web…", "The page will reload once Pi Web is healthy again.", true), closeButton());
  }

  async function dismissFailure(id) {
    dismiss();
    // An activity check can reject Quit before a worker records a failure.
    if (!id) return checkOnce();
    const generation = ++discoveryGeneration;
    try {
      const response = await fetch("/api/app-update", { method: "DELETE", headers: { "X-PUI-Failure-Id": id } });
      if (!response.ok) throw new Error();
      const { acknowledged } = await response.json();
      if (quitCheck) await quitCheck;
      if (acknowledged && generation === discoveryGeneration) await checkOnce();
    } catch {
      console.warn("Pi Web could not acknowledge the failed PUI action. It may appear again on reload.");
    }
  }

  function lifecycleFailed(action, reason, status) {
    setLifecycleBusy(false);
    const failureId = status?.failureId || (status && isLifecycleFailure(status) && status.id);
    ensureCard().replaceChildren(message(`${action} did not complete${reason ? `: ${reason}` : ""}`, "", true),
      closeButton(supportsQuit && (failureId || !status?.phase) ? () => dismissFailure(failureId) : dismiss));
  }

  function restartFailed(reason, status) {
    lifecycleFailed("Pi Web restart", reason, status);
  }

  async function quitPUI() {
    if (quitButton.disabled) return;
    // Keep the current discovery valid until the user decides whether to quit.
    setLifecycleBusy(true, { checkingQuit: true });
    let finishCheck;
    quitCheck = new Promise(resolve => { finishCheck = resolve; });
    let cancelled = false;
    try {
      for (const confirmed of [false, true]) {
        const response = await fetch("/api/app-update", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmed }),
        });
        const result = await response.json();
        if (response.ok && result.accepted === true) {
          ensureCard().replaceChildren(message("Quitting PUI…", "", true), closeButton());
          return pollQuit();
        }
        if (!response.ok || confirmed || !result.requiresConfirmation) return lifecycleFailed("Quit PUI", result.error || "Quit could not be started", result);
        if (!confirm("Quit PUI? This will interrupt active work and disconnect all clients.")) {
          cancelled = true;
          setLifecycleBusy(false);
          return;
        }
      }
    } catch (error) {
      lifecycleFailed("Quit PUI", error.message);
    } finally {
      if (!cancelled) discoveryGeneration++;
      quitCheck = null;
      finishCheck();
    }
  }

  // Only observe errors while the original backend is still reachable. A
  // disconnect ends the operation in the browser, with no recovery or reload.
  async function pollQuit() {
    for (let attempt = 0; attempt < 90; attempt += 1) {
      let response;
      try { response = await fetch("/api/app-update", { cache: "no-store" }); }
      catch {
        ensureCard().replaceChildren(message("Pi Web disconnected", `To start PUI again, open the desktop app or run ${mac ? "bash ./restart.sh" : "./restart.ps1"}.`, true), closeButton());
        return;
      }
      const status = await response.json().catch(() => ({}));
      if (!response.ok || status.phase !== "quitting") return lifecycleFailed("Quit PUI", status.error, status);
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    lifecycleFailed("Quit PUI", "Pi Web is still running");
  }

  async function restartPUI() {
    if (restartButton.disabled) return;
    if (typeof confirm === "function" && !confirm("Restart PUI? This restarts Pi Web and disconnects your current session.")) return;
    setLifecycleBusy(true);
    showRestartProgress();
    let started = false;
    try {
      const response = await fetch("/api/app-update", { method: "PUT" });
      if (response.ok) started = true;
      else {
        const error = await response.json().catch(() => ({}));
        restartFailed(error.error || "Restart could not be started", error);
      }
    } catch {
      restartFailed("Restart request did not reach Pi Web");
    }
    if (started) pollRestart();
  }

  // Status-driven: show progress while the restart runs, reload on completion
  // (restoring a fresh, active button), re-enable the button on failure.
  async function pollRestart() {
    let seenDown = false;
    let seenRestarting = false;
    for (let attempt = 0; attempt < 90; attempt += 1) {
      try {
        const response = await fetch("/api/app-update", { cache: "no-store" });
        if (response.ok) {
          if (seenDown) { location.reload(); return; }
          const status = await response.json().catch(() => ({}));
          if (status.phase === "restarting") {
            seenRestarting = true;
            showRestartProgress();
          } else if (status.result === "restarted") { location.reload(); return; }
          else if (status.result === "failed" && !status.target) { restartFailed(status.error, status); return; }
          // Completed restart status is intentionally one-shot and another tab
          // can consume it first. Once this tab observed restart progress, an
          // ordinary healthy response means the replacement server is back.
          else if (seenRestarting) { location.reload(); return; }
        }
      } catch {
        seenDown = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    restartFailed("Pi Web did not come back within 90 seconds");
  }

  installStyles();
  function start() {
    restartButton = lifecycleButton("Restart PUI", restartPUI, `pui-restart-button${supportsQuit ? " pui-restart-button--left" : ""}`,
      '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>');
    if (supportsQuit) quitButton = lifecycleButton("Quit PUI", quitPUI, "pui-quit-button", '<path d="M6 6l12 12M18 6L6 18"/>');
    checkOnce();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
