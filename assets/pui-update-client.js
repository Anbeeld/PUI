(() => {
  "use strict";
  const SKIP_KEY = "pui.skippedVersion";
  const mac = document.currentScript?.dataset.puiMac === "true";
  const macVersion = mac && document.currentScript.src ? new URL(document.currentScript.src).searchParams.get("pui") : null;
  const windows = document.currentScript?.dataset.puiWindows === "true";
  const supportsQuit = mac || windows;
  const POLL_INTERVAL_MS = 1000;
  const CHECK_INTERVAL_MS = 60 * 60 * 1000;
  const UP_TO_DATE_MS = 2500;
  // A reachable Pi Web without a transaction status is not proof of progress:
  // the bridge discards a stale status and answers with plain discovery.
  const STATUS_GAP_LIMIT = 15;
  const UNREACHABLE_LIMIT_MS = 15 * 60 * 1000;
  // Every unanswered poll costs POLL_INTERVAL_MS, so the limit above is reached
  // after this many consecutive unreachable responses.
  const UNREACHABLE_POLLS = Math.ceil(UNREACHABLE_LIMIT_MS / POLL_INTERVAL_MS);
  const TERMINAL_RESULTS = ["success", "rolled-back", "recovery-required", "aborted"];

  const ICON_DOWNLOAD = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v7.75"/><path d="M4.75 7.25L8 10.5l3.25-3.25"/><path d="M2.5 13.5h11"/></svg>';
  const ICON_SPINNER = '<svg class="pui-spin" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke-opacity="0.22"/><path d="M8 2.5A5.5 5.5 0 0 1 13.5 8"/></svg>';
  const ICON_CHECK_CIRCLE = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M5.6 8.2l1.6 1.6 3.3-3.5"/></svg>';
  const ICON_RESTART = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 8a5.5 5.5 0 1 0 5.5-5.5 5.9 5.9 0 0 0-4.1 1.7L2.5 5.6"/><path d="M2.5 2.5v3.1h3.1"/></svg>';
  const ICON_QUIT = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.25 3.25l9.5 9.5M12.75 3.25l-9.5 9.5"/></svg>';
  const ICON_TOOLTIP_CLOSE = '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg>';
  const ICON_MODAL_CLOSE = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>';
  const ICON_STAGE_DONE = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.5l2.2 2.2 4.8-5"/></svg>';
  const ICON_STAGE_SPIN = '<svg class="pui-spin" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke-opacity="0.22"/><path d="M8 2.5A5.5 5.5 0 0 1 13.5 8"/></svg>';
  const ICON_SUCCESS = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
  const ICON_WARN = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.5"/><path d="M8 11h.01"/></svg>';

  const STAGES = [
    { key: "preparing", label: "Preparing update", pct: 20 },
    { key: "waiting", label: "Waiting for active sessions", pct: 40 },
    { key: "installing", label: "Installing update", pct: 75 },
    { key: "verifying", label: "Verifying update", pct: 95 },
  ];
  const phaseSubtitle = {
    preparing: "Preparing update…",
    waiting: "Waiting for active sessions…",
    installing: "Installing update. Keep PUI open until it finishes.",
    verifying: "Verifying update…",
    restoring: "Restoring previous version…",
  };

  let card;
  let modalBackdrop;
  let modalDialog;
  let downloadButton;
  let downloadHoverTip;
  let downloadStatusTip;
  let downloadPersistentTip;
  let downloadPersistentText;
  let restartButton;
  let quitButton;

  let downloadState = "passive"; // "passive" | "checking" | "up-to-date" | "available"
  let availableInfo = null;
  let currentVersion = null;
  let tooltipDismissed = false;
  let upToDateTimer = null;

  let activeTarget = null;
  let activePhase = null;
  let activeProgressError = null;
  let activeSubtitle = null;
  let activeCancellable = true;
  let cancelRequested = false;
  let cancelling = false;
  let cancelLocked = false;

  let discoveryGeneration = 0;
  let quitCheck;

  function installStyles() {
    const style = document.createElement("style");
    style.textContent = `
      @keyframes pui-spin {
        to { transform: rotate(360deg); }
      }
      .pui-spin {
        animation: pui-spin 0.85s linear infinite;
      }

      /* Lifecycle status/failure card (Restart & Quit only) */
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

      /* Bottom-right 3-button cluster */
      .pui-corner-slot {
        position: fixed;
        right: 4px;
        bottom: 4px;
        z-index: 2147483646;
        display: inline-flex;
        align-items: center;
      }
      .pui-corner-slot--mid { right: 36px; }
      .pui-corner-slot--left { right: 68px; }

      .pui-download-button,
      .pui-quit-button,
      .pui-restart-button {
        position: relative;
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
        cursor: pointer;
        transition: background 0.2s, color 0.2s;
      }
      .pui-download-button:hover:not(:disabled),
      .pui-quit-button:hover:not(:disabled),
      .pui-restart-button:hover:not(:disabled) {
        background: var(--bg-hover, #eee);
        color: rgb(96, 106, 122);
        border: none;
      }
      .pui-download-button:focus-visible,
      .pui-quit-button:focus-visible,
      .pui-restart-button:focus-visible {
        outline: 2px solid var(--accent, #2563eb);
        outline-offset: 2px;
      }
      .pui-download-button:disabled,
      .pui-quit-button:disabled,
      .pui-restart-button:disabled {
        opacity: .6;
        cursor: default;
      }
      .pui-download-button.is-available {
        color: var(--accent, #2563eb);
        background: rgba(37, 99, 235, 0.11);
      }
      .pui-download-button.is-available:hover:not(:disabled) {
        color: var(--accent-hover, #1d4ed8);
        background: rgba(37, 99, 235, 0.18);
      }
      .pui-download-button.is-checking {
        color: rgb(96, 106, 122);
        cursor: progress;
      }

      /* Slim tooltips */
      .pui-slim-tooltip {
        position: absolute;
        bottom: calc(100% + 8px);
        right: 0;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 5px 10px;
        border-radius: 7px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: #18181b;
        color: #fafafa;
        font: 500 12px/1.25 var(--font-sans, ui-sans-serif, system-ui, sans-serif);
        white-space: nowrap;
        box-shadow: 0 8px 20px rgba(0, 0, 0, 0.18);
        z-index: 2147483646;
      }
      .pui-slim-tooltip.has-close {
        padding: 4px 6px 4px 10px;
        gap: 6px;
      }
      .pui-slim-tooltip::after {
        content: "";
        position: absolute;
        top: 100%;
        right: 9px;
        border: 5px solid transparent;
        border-top-color: #18181b;
      }
      .pui-slim-tooltip-trigger {
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        line-height: inherit;
        cursor: pointer;
      }
      .pui-slim-tooltip-trigger:hover {
        text-decoration: underline;
      }
      .pui-slim-tooltip-close {
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: rgba(255, 255, 255, 0.72);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        cursor: pointer;
        transition: background 0.15s, color 0.15s;
      }
      .pui-slim-tooltip-close:hover {
        background: rgba(255, 255, 255, 0.16);
        color: #ffffff;
      }
      .pui-hover-tip {
        opacity: 0;
        pointer-events: none;
        transform: translateY(3px);
        transition: opacity 0.15s ease, transform 0.15s ease;
      }
      .pui-download-button:hover:not(:disabled) + .pui-hover-tip,
      .pui-download-button:focus-visible + .pui-hover-tip,
      .pui-restart-button:hover:not(:disabled) + .pui-hover-tip,
      .pui-restart-button:focus-visible + .pui-hover-tip,
      .pui-quit-button:hover:not(:disabled) + .pui-hover-tip,
      .pui-quit-button:focus-visible + .pui-hover-tip {
        opacity: 1;
        transform: translateY(0);
      }

      /* Centered update modal + non-interactive backdrop */
      .pui-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483647;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 20px;
        background: rgba(15, 23, 42, 0.52);
        backdrop-filter: blur(2px);
        font: 14px/1.45 var(--font-sans, ui-sans-serif, system-ui, sans-serif);
      }
      .pui-modal {
        box-sizing: border-box;
        width: min(420px, 100%);
        padding: 24px;
        border-radius: 14px;
        border: 1px solid var(--border, #e0e0e0);
        background: var(--bg-panel, #f5f5f5);
        color: var(--text, #1a1a1a);
        box-shadow: 0 24px 60px rgba(15, 23, 42, 0.28), 0 4px 16px rgba(15, 23, 42, 0.12);
        font-family: var(--font-sans, ui-sans-serif, system-ui, sans-serif);
        display: flex;
        flex-direction: column;
        gap: 16px;
      }
      .pui-modal-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
      }
      .pui-modal-title-group {
        display: flex;
        align-items: center;
        gap: 12px;
        min-width: 0;
      }
      .pui-modal-icon {
        width: 36px;
        height: 36px;
        border-radius: 10px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        background: rgba(37, 99, 235, 0.11);
        color: var(--accent, #2563eb);
      }
      .pui-modal-icon--success {
        background: rgba(22, 163, 74, 0.14);
        color: #16a34a;
      }
      .pui-modal-icon--muted {
        background: var(--bg-hover, #eee);
        color: var(--text-muted, #6b7280);
      }
      .pui-modal-icon--danger {
        background: rgba(220, 38, 38, 0.12);
        color: #dc2626;
      }
      .pui-modal-title {
        margin: 0;
        font-size: 15px;
        font-weight: 600;
        line-height: 1.3;
        color: var(--text, #1a1a1a);
        overflow-wrap: anywhere;
      }
      .pui-modal-subtitle {
        margin: 2px 0 0;
        font-size: 13px;
        line-height: 1.35;
        color: var(--text-muted, #6b7280);
        overflow-wrap: anywhere;
      }
      .pui-modal-body {
        margin: 0;
        font-size: 13px;
        line-height: 1.5;
        color: var(--text-muted, #6b7280);
        overflow-wrap: anywhere;
      }
      .pui-modal-close {
        width: 28px;
        height: 28px;
        padding: 0;
        border: 0;
        border-radius: 7px;
        background: transparent;
        color: var(--text-muted, #6b7280);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        cursor: pointer;
        transition: background 0.15s, color 0.15s;
      }
      .pui-modal-close:hover {
        background: var(--bg-hover, #eee);
        color: var(--text, #1a1a1a);
      }
      .pui-modal-progress-wrap {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .pui-modal-progress-track {
        height: 6px;
        width: 100%;
        border-radius: 9999px;
        overflow: hidden;
        background: var(--bg-hover, #eee);
      }
      .pui-modal-progress-bar {
        height: 100%;
        border-radius: 9999px;
        background: var(--accent, #2563eb);
        transition: width 0.35s ease;
      }
      .pui-modal-progress-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 12px;
        color: var(--text-muted, #6b7280);
      }
      .pui-modal-stages {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .pui-modal-stage {
        display: flex;
        align-items: center;
        gap: 10px;
        font-size: 13px;
        line-height: 1.35;
        color: var(--text-muted, #6b7280);
      }
      .pui-modal-stage--active {
        font-weight: 500;
        color: var(--text, #1a1a1a);
      }
      .pui-modal-stage--done {
        color: var(--text, #1a1a1a);
      }
      .pui-modal-stage--pending {
        opacity: 0.65;
      }
      .pui-stage-indicator {
        width: 16px;
        height: 16px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .pui-stage-indicator--done {
        border-radius: 9999px;
        background: #16a34a;
        color: #ffffff;
      }
      .pui-stage-indicator--active {
        color: var(--accent, #2563eb);
      }
      .pui-stage-dot {
        width: 7px;
        height: 7px;
        border-radius: 9999px;
        background: var(--border, #e0e0e0);
      }
      .pui-modal-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding-top: 16px;
        border-top: 1px solid var(--border, #e0e0e0);
      }
      .pui-modal-footer--end {
        justify-content: flex-end;
      }
      .pui-modal-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      .pui-modal-note {
        font-size: 12px;
        line-height: 1.35;
        color: var(--text-muted, #6b7280);
      }
      .pui-modal-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        height: 36px;
        padding: 0 14px;
        border-radius: 8px;
        font: 500 13px/1 var(--font-sans, ui-sans-serif, system-ui, sans-serif);
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s, opacity 0.15s;
      }
      .pui-modal-btn:focus-visible {
        outline: 2px solid var(--accent, #2563eb);
        outline-offset: 2px;
      }
      .pui-modal-btn--secondary {
        border: 1px solid var(--border, #e0e0e0);
        background: var(--bg, #fff);
        color: var(--text, #1a1a1a);
      }
      .pui-modal-btn--secondary:hover:not(:disabled) {
        background: var(--bg-hover, #eee);
      }
      .pui-modal-btn--secondary:disabled {
        background: var(--bg-hover, #eee);
        color: var(--text-muted, #6b7280);
        opacity: 0.5;
        cursor: not-allowed;
      }
      .pui-modal-btn--primary {
        border: 1px solid var(--accent, #2563eb);
        background: var(--accent, #2563eb);
        color: var(--bg, #fff);
      }
      .pui-modal-btn--primary:hover:not(:disabled) {
        background: var(--accent-hover, #1d4ed8);
        border-color: var(--accent-hover, #1d4ed8);
      }
      .pui-modal-btn--ghost {
        border: 0;
        background: transparent;
        color: var(--text-muted, #6b7280);
        padding: 0 8px;
      }
      .pui-modal-btn--ghost:hover:not(:disabled) {
        background: var(--bg-hover, #eee);
        color: var(--text, #1a1a1a);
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

  function clearUpToDateTimer() {
    if (upToDateTimer !== null) {
      if (typeof clearTimeout === "function") clearTimeout(upToDateTimer);
      upToDateTimer = null;
    }
  }

  function renderDownloadControl() {
    if (!downloadButton) return;
    const isChecking = downloadState === "checking";
    const isUpToDate = downloadState === "up-to-date";
    const isAvailable = downloadState === "available" && Boolean(availableInfo?.latestVersion);
    const modalOpen = Boolean(modalBackdrop);
    const showPersistent = isAvailable && !tooltipDismissed && !modalOpen;
    const showStatus = (isChecking || isUpToDate) && !modalOpen;

    downloadButton.className = `pui-download-button${isAvailable ? " is-available" : ""}${isChecking ? " is-checking" : ""}`;
    downloadButton.innerHTML = isChecking ? ICON_SPINNER : isUpToDate ? ICON_CHECK_CIRCLE : ICON_DOWNLOAD;

    const label = isChecking
      ? "Checking updates…"
      : isUpToDate
        ? "Up to date"
        : isAvailable
          ? `Update to v${availableInfo.latestVersion}`
          : "Check updates";
    downloadButton.setAttribute("aria-label", label);

    downloadPersistentTip.style.display = showPersistent ? "" : "none";
    if (isAvailable) downloadPersistentText.textContent = `Update to v${availableInfo.latestVersion}`;

    downloadStatusTip.style.display = showStatus ? "" : "none";
    if (isChecking) downloadStatusTip.textContent = "Checking updates…";
    else if (isUpToDate) downloadStatusTip.textContent = "Up to date";

    // Strict mutual exclusivity: hide hover tooltip whenever persistent or transient tooltip is visible.
    downloadHoverTip.style.display = (showPersistent || showStatus || modalOpen) ? "none" : "";
    downloadHoverTip.textContent = label;
  }

  function ensureModal() {
    if (modalBackdrop) return modalDialog;
    modalBackdrop = document.createElement("div");
    modalBackdrop.className = "pui-modal-backdrop";
    modalBackdrop.dataset.puiUpdateModal = "backdrop";
    modalDialog = document.createElement("div");
    modalDialog.className = "pui-modal";
    modalDialog.setAttribute("role", "dialog");
    modalDialog.setAttribute("aria-modal", "true");
    modalBackdrop.appendChild(modalDialog);
    document.body.appendChild(modalBackdrop);
    renderDownloadControl();
    return modalDialog;
  }

  function closeModal() {
    if (modalBackdrop) {
      modalBackdrop.remove();
      modalBackdrop = null;
      modalDialog = null;
    }
    renderDownloadControl();
  }

  function modalBtn(label, action, variant = "secondary", disabled = false) {
    const el = document.createElement("button");
    el.className = `pui-modal-btn pui-modal-btn--${variant}`;
    el.textContent = label;
    el.disabled = disabled;
    if (action) el.addEventListener("click", action);
    return el;
  }

  function modalHeader({ iconSvg, iconVariant = "", title, subtitle = "", onClose = null }) {
    const header = document.createElement("div");
    header.className = "pui-modal-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "pui-modal-title-group";

    const iconWrap = document.createElement("div");
    iconWrap.className = `pui-modal-icon${iconVariant ? ` pui-modal-icon--${iconVariant}` : ""}`;
    iconWrap.innerHTML = iconSvg;

    const textWrap = document.createElement("div");
    const h2 = document.createElement("h2");
    h2.className = "pui-modal-title";
    h2.textContent = title;
    textWrap.appendChild(h2);

    if (subtitle) {
      const sub = document.createElement("p");
      sub.className = "pui-modal-subtitle";
      sub.textContent = subtitle;
      textWrap.appendChild(sub);
    }

    titleGroup.append(iconWrap, textWrap);
    header.appendChild(titleGroup);

    if (onClose) {
      const close = document.createElement("button");
      close.className = "pui-modal-close";
      close.setAttribute("aria-label", "Close");
      close.innerHTML = ICON_MODAL_CLOSE;
      close.addEventListener("click", onClose);
      header.appendChild(close);
    }

    return header;
  }

  function showAvailable(info) {
    clearUpToDateTimer();
    if (info.currentVersion) currentVersion = info.currentVersion;
    const sameVersion = Boolean(availableInfo?.latestVersion && availableInfo.latestVersion === info.latestVersion);
    availableInfo = info;
    downloadState = "available";
    if (!sameVersion) tooltipDismissed = false;
    renderDownloadControl();
  }

  function showConfirmModal(info) {
    const dialog = ensureModal();
    dialog.replaceChildren();

    const header = modalHeader({
      iconSvg: ICON_DOWNLOAD,
      title: `Update PUI to v${info.latestVersion}`,
      subtitle: info.currentVersion ? `Current version: v${info.currentVersion}` : "",
      onClose: closeModal,
    });

    const body = document.createElement("p");
    body.className = "pui-modal-body";
    body.textContent = "PUI will download the release, wait for active sessions to finish, install the update, and restart automatically.";

    const footer = document.createElement("div");
    footer.className = "pui-modal-footer";

    const skip = modalBtn(`Skip v${info.latestVersion}`, () => {
      localStorage.setItem(SKIP_KEY, info.latestVersion);
      availableInfo = null;
      downloadState = "passive";
      tooltipDismissed = false;
      closeModal();
    }, "ghost");

    const actions = document.createElement("div");
    actions.className = "pui-modal-actions";
    actions.append(
      modalBtn("Cancel", closeModal, "secondary"),
      modalBtn("Update now", () => updatePUI(() => install(info.latestVersion)), "primary"),
    );

    footer.append(skip, actions);
    dialog.append(header, body, footer);
  }

  function stageIndexForPhase(phase) {
    const index = STAGES.findIndex((stage) => stage.key === phase);
    if (index >= 0) return index;
    if (phase === "restoring") return 2;
    return 0;
  }

  function renderProgressModal() {
    const target = activeTarget;
    const phase = activePhase || "preparing";
    const dialog = ensureModal();
    dialog.replaceChildren();

    const activeIdx = stageIndexForPhase(phase);
    const pct = STAGES[activeIdx].pct;
    const isCancellablePhase = phase === "preparing" || phase === "waiting";
    const canCancel = !cancelLocked && isCancellablePhase && activeCancellable !== false;

    const subtitle = activeProgressError
      || (cancelling ? "Cancelling update…" : (activeSubtitle || phaseSubtitle[phase] || phase));

    const header = modalHeader({
      iconSvg: ICON_SPINNER,
      title: `Updating PUI to v${target}`,
      subtitle,
    });

    const progressWrap = document.createElement("div");
    progressWrap.className = "pui-modal-progress-wrap";

    const track = document.createElement("div");
    track.className = "pui-modal-progress-track";
    const bar = document.createElement("div");
    bar.className = "pui-modal-progress-bar";
    bar.style.width = `${pct}%`;
    track.appendChild(bar);

    const meta = document.createElement("div");
    meta.className = "pui-modal-progress-meta";
    const stepText = document.createElement("span");
    stepText.textContent = `Step ${activeIdx + 1} of ${STAGES.length}`;
    const pctText = document.createElement("span");
    pctText.textContent = `${pct}%`;
    meta.append(stepText, pctText);
    progressWrap.append(track, meta);

    const stageList = document.createElement("div");
    stageList.className = "pui-modal-stages";
    STAGES.forEach((stage, idx) => {
      const done = idx < activeIdx;
      const current = idx === activeIdx;
      const row = document.createElement("div");
      row.className = `pui-modal-stage ${done ? "pui-modal-stage--done" : current ? "pui-modal-stage--active" : "pui-modal-stage--pending"}`;

      const indicator = document.createElement("span");
      indicator.className = `pui-stage-indicator${done ? " pui-stage-indicator--done" : current ? " pui-stage-indicator--active" : ""}`;
      if (done) {
        indicator.innerHTML = ICON_STAGE_DONE;
      } else if (current) {
        indicator.innerHTML = ICON_STAGE_SPIN;
      } else {
        const dot = document.createElement("span");
        dot.className = "pui-stage-dot";
        indicator.appendChild(dot);
      }

      const label = document.createElement("span");
      label.textContent = stage.label;
      row.append(indicator, label);
      stageList.appendChild(row);
    });

    const footer = document.createElement("div");
    footer.className = "pui-modal-footer";

    const note = document.createElement("span");
    note.className = "pui-modal-note";
    note.textContent = cancelling
      ? "Cancelling update…"
      : canCancel
        ? "You can cancel before installation starts."
        : "Installation has started. Cancel is unavailable.";

    const cancelBtn = modalBtn(
      cancelling ? "Cancelling…" : "Cancel",
      canCancel && !cancelling ? cancelActiveUpdate : null,
      "secondary",
      !canCancel || cancelling,
    );

    footer.append(note, cancelBtn);
    dialog.append(header, progressWrap, stageList, footer);
  }

  function showProgress(target, phase, { progressError = null, cancellable, subtitle = null } = {}) {
    activeTarget = target;
    activePhase = phase;
    activeProgressError = progressError;
    activeSubtitle = subtitle;
    if (typeof cancellable === "boolean") activeCancellable = cancellable;
    if (phase !== "preparing" && phase !== "waiting") {
      cancelLocked = true;
      cancelling = false;
    }
    renderProgressModal();
  }

  async function cancelActiveUpdate() {
    if (cancelling || cancelLocked) return;
    cancelRequested = true;
    cancelling = true;
    renderProgressModal();
    try {
      const response = await fetch("/api/app-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cancel" }),
      });
      if (!response.ok) {
        cancelling = false;
        cancelLocked = true;
        activeCancellable = false;
        renderProgressModal();
      }
    } catch {
      cancelling = false;
      renderProgressModal();
    }
  }

  function resetProgressState() {
    activeTarget = null;
    activePhase = null;
    activeProgressError = null;
    activeSubtitle = null;
    activeCancellable = true;
    cancelRequested = false;
    cancelling = false;
    cancelLocked = false;
  }

  function acknowledgeUpdate(status) {
    const headers = supportsQuit ? { "X-PUI-Update-Status": JSON.stringify([status.id, status.target, status.phase, status.result]) } : undefined;
    return fetch("/api/app-update", { method: "DELETE", headers }).catch(() => {});
  }

  function showTerminal(status) {
    const wasCancelled = Boolean(status.cancelled || cancelRequested);
    const installedVersion = status.currentVersion || currentVersion || "current";
    resetProgressState();

    const dialog = ensureModal();
    dialog.replaceChildren();

    if (status.result === "success") {
      const header = modalHeader({
        iconSvg: ICON_SUCCESS,
        iconVariant: "success",
        title: `PUI v${status.target} installed`,
        subtitle: "Reload PUI to switch to the new version.",
      });
      const footer = document.createElement("div");
      footer.className = "pui-modal-footer pui-modal-footer--end";
      footer.appendChild(modalBtn("Reload PUI", async () => {
        await acknowledgeUpdate(status);
        location.reload();
      }, "primary"));
      dialog.append(header, footer);
      return;
    }

    if (status.result === "aborted") {
      const header = modalHeader({
        iconSvg: ICON_MODAL_CLOSE,
        iconVariant: "muted",
        title: wasCancelled ? "Update cancelled" : "Update was not applied",
        subtitle: `No changes were made. PUI v${installedVersion} is still installed.`,
      });
      const footer = document.createElement("div");
      footer.className = "pui-modal-footer pui-modal-footer--end";
      footer.appendChild(modalBtn("Close", async () => {
        await acknowledgeUpdate(status);
        closeModal();
      }, "secondary"));
      dialog.append(header, footer);
      return;
    }

    if (status.result === "rolled-back") {
      const header = modalHeader({
        iconSvg: ICON_WARN,
        iconVariant: "danger",
        title: `Update failed. PUI v${status.restored} was restored.`,
        subtitle: status.error ? `Reason: ${status.error}` : "",
      });
      const footer = document.createElement("div");
      footer.className = "pui-modal-footer pui-modal-footer--end";
      const actions = document.createElement("div");
      actions.className = "pui-modal-actions";
      actions.append(
        modalBtn("Close", closeModal, "secondary"),
        modalBtn("Reload PUI", async () => {
          await acknowledgeUpdate(status);
          location.reload();
        }, "primary"),
      );
      footer.appendChild(actions);
      dialog.append(header, footer);
      return;
    }

    // recovery-required
    const header = modalHeader({
      iconSvg: ICON_WARN,
      iconVariant: "danger",
      title: `Update failed and needs manual recovery: ${status.error || "unknown error"}`,
    });
    const footer = document.createElement("div");
    footer.className = "pui-modal-footer pui-modal-footer--end";
    footer.appendChild(modalBtn("Close", closeModal, "secondary"));
    dialog.append(header, footer);
  }

  function showInfoModal({ title, body = "", iconVariant = "muted", primaryLabel = "", primaryAction = null, secondaryLabel = "Close", secondaryAction = closeModal }) {
    const dialog = ensureModal();
    dialog.replaceChildren();
    const header = modalHeader({
      iconSvg: ICON_WARN,
      iconVariant,
      title,
      subtitle: body,
    });
    const footer = document.createElement("div");
    footer.className = "pui-modal-footer pui-modal-footer--end";
    const actions = document.createElement("div");
    actions.className = "pui-modal-actions";
    if (secondaryLabel) actions.appendChild(modalBtn(secondaryLabel, secondaryAction, "secondary"));
    if (primaryLabel) actions.appendChild(modalBtn(primaryLabel, primaryAction, "primary"));
    footer.appendChild(actions);
    dialog.append(header, footer);
  }

  // Replaces unbounded waiting with an explicit user decision. Resolves when the
  // user chooses to keep waiting, so polling continues from where it paused.
  function pausePolling(title, body) {
    return new Promise((resolve) => {
      showInfoModal({
        title,
        body,
        iconVariant: "muted",
        secondaryLabel: "Keep waiting",
        secondaryAction: () => {
          if (quitCheck) return;
          closeModal();
          resolve();
        },
        primaryLabel: "Reload PUI",
        primaryAction: () => location.reload(),
      });
    });
  }

  function isLifecycleFailure(status) {
    return !status.target && status.phase === "failed" && status.result === "failed";
  }

  async function poll(target, transactionId) {
    // Polling stays inside one transaction for as long as that transaction
    // reports a phase. It only ends on a terminal result, or by handing control
    // back to the user when PUI stops reporting progress or stops answering.
    let statusGap = 0;
    let unrelatedPhase = false;
    let unreachablePolls = 0;
    for (;;) {
      let phase = null;
      let progressError = null;
      let cancellable;
      let reachable = false;
      try {
        const response = await fetch("/api/app-update", { cache: "no-store" });
        if (response.ok) {
          const status = await response.json();
          reachable = true;
          if (status.currentVersion) currentVersion = status.currentVersion;
          if (TERMINAL_RESULTS.includes(status.result)) {
            return showTerminal(status);
          }
          if (supportsQuit && isLifecycleFailure(status)) {
            resetProgressState();
            closeModal();
            return lifecycleFailed("PUI action", status.error, status);
          }
          // Another tab may have acknowledged success, or verification
          // may have been interrupted. Discovery only confirms the version.
          if ((windows || macVersion) && status.currentVersion === target
              && typeof status.updateAvailable === "boolean" && !status.error
              && !status.id && !status.phase && !status.result && !status.target) {
            resetProgressState();
            showInfoModal({
              title: `PUI reports v${target}`,
              body: "Update outcome unavailable.",
              iconVariant: "muted",
              secondaryLabel: "Close",
              secondaryAction: closeModal,
              primaryLabel: "Reload PUI",
              primaryAction: () => location.reload(),
            });
            return;
          }
          if (status.phase) {
            // A different worker can replace the update status between polls.
            if (supportsQuit && (status.target !== target || (transactionId && status.id !== transactionId)
              || !Object.hasOwn(phaseSubtitle, status.phase))) {
              unrelatedPhase = true;
            } else {
              transactionId ??= status.id;
              phase = status.phase;
              if (typeof status.cancellable === "boolean") cancellable = status.cancellable;
              if (mac && typeof status.error === "string") progressError = status.error;
            }
          }
        }
      } catch {
        // PUI is restarting or unreachable; counted as unreachability below.
      }
      if (phase) {
        // waiting/installing/verifying/restoring may legitimately last minutes,
        // so a reported phase is never timed out.
        statusGap = 0;
        unrelatedPhase = false;
        unreachablePolls = 0;
        showProgress(target, phase, { progressError, cancellable });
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
          await pausePolling("PUI has not responded for 15 minutes", "The update may still be running. Reload PUI to check the result.");
        } else {
          showProgress(target, "installing", { cancellable: false, subtitle: "Installing update. PUI is restarting…" });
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
    resetProgressState();
    showProgress(target, "preparing", { cancellable: true });
    let response;
    try {
      response = await fetch("/api/app-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target }),
      });
    } catch {
      resetProgressState();
      showInfoModal({
        title: "Could not reach PUI",
        body: "The update was not started. Reload PUI and then try again.",
        iconVariant: "danger",
        secondaryLabel: "Close",
        secondaryAction: closeModal,
        primaryLabel: "Reload PUI",
        primaryAction: () => location.reload(),
      });
      return;
    }
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      resetProgressState();
      showInfoModal({
        title: error.error || "Update could not be started",
        iconVariant: "danger",
        secondaryLabel: "Close",
        secondaryAction: closeModal,
      });
      return;
    }
    await poll(target);
  }

  function restoreDownloadState() {
    if (downloadState === "checking") {
      downloadState = availableInfo ? "available" : "passive";
      renderDownloadControl();
    }
  }

  async function checkOnce(afterRestart = false, afterSuccess = false, { manual = false } = {}) {
    const generation = ++discoveryGeneration;
    if (manual) {
      clearUpToDateTimer();
      downloadState = "checking";
      renderDownloadControl();
    }
    try {
      const response = await fetch("/api/app-update", { cache: "no-store" });
      if (!response.ok) {
        if (manual) restoreDownloadState();
        return;
      }
      const info = await response.json();
      if (info.currentVersion) currentVersion = info.currentVersion;
      if (quitCheck) await quitCheck;
      if (supportsQuit && (restartButton.disabled || generation !== discoveryGeneration)) {
        if (manual) restoreDownloadState();
        return;
      }
      // Older Mac tabs reload without sending the transaction identity. Only
      // the page already serving the installed target can finish that cleanup.
      if (!afterSuccess && macVersion && info.target === macVersion && info.currentVersion === macVersion
          && info.id && info.phase === "complete" && info.result === "success") {
        const reply = await acknowledgeUpdate(info);
        if (quitCheck) await quitCheck;
        if (restartButton.disabled || generation !== discoveryGeneration) {
          if (manual) restoreDownloadState();
          return;
        }
        // A different transaction may have replaced this one during DELETE.
        if (reply?.ok) return checkOnce(afterRestart, true, { manual });
      }
      if (TERMINAL_RESULTS.includes(info.result)) {
        if (manual) restoreDownloadState();
        return showTerminal(info);
      }
      if (info.result === "restarted" && !afterRestart) {
        // The desktop-enabled bridge already consumed this restart on GET.
        if (!supportsQuit) await acknowledgeUpdate(info);
        return checkOnce(true, afterSuccess, { manual });
      }
      if (isLifecycleFailure(info)) {
        if (manual) restoreDownloadState();
        return lifecycleFailed(supportsQuit ? "PUI action" : "Pi Web restart", info.error, info);
      }
      if (info.phase && info.target) {
        if (manual) restoreDownloadState();
        return updatePUI(() => poll(info.target, info.id));
      }
      if (info.updateAvailable && (manual || localStorage.getItem(SKIP_KEY) !== info.latestVersion)) {
        showAvailable(info);
        return;
      }
      if (manual) {
        if (info.error) {
          downloadState = "passive";
          renderDownloadControl();
          return;
        }
        availableInfo = null;
        downloadState = "up-to-date";
        renderDownloadControl();
        upToDateTimer = setTimeout(() => {
          upToDateTimer = null;
          if (downloadState === "up-to-date") {
            downloadState = "passive";
            renderDownloadControl();
          }
        }, UP_TO_DATE_MS);
      }
    } catch {
      if (manual) restoreDownloadState();
      // Update discovery is optional and must never prevent PUI from launching.
    }
  }

  function createCornerSlot(slotModifier) {
    const slot = document.createElement("div");
    slot.className = `pui-corner-slot${slotModifier ? ` ${slotModifier}` : ""}`;
    document.body.appendChild(slot);
    return slot;
  }

  function createHoverTooltip(label) {
    const tip = document.createElement("div");
    tip.className = "pui-slim-tooltip pui-hover-tip";
    tip.setAttribute("aria-hidden", "true");
    tip.textContent = label;
    return tip;
  }

  function createDownloadControl() {
    const slot = createCornerSlot(supportsQuit ? "pui-corner-slot--left" : "pui-corner-slot--mid");

    downloadPersistentTip = document.createElement("div");
    downloadPersistentTip.className = "pui-slim-tooltip has-close";
    downloadPersistentTip.setAttribute("role", "status");
    downloadPersistentTip.style.display = "none";

    downloadPersistentText = document.createElement("button");
    downloadPersistentText.className = "pui-slim-tooltip-trigger";
    downloadPersistentText.addEventListener("click", () => {
      if (downloadButton.disabled || !availableInfo) return;
      showConfirmModal(availableInfo);
    });

    const closeTip = document.createElement("button");
    closeTip.className = "pui-slim-tooltip-close";
    closeTip.setAttribute("aria-label", "Dismiss update tooltip");
    closeTip.innerHTML = ICON_TOOLTIP_CLOSE;
    closeTip.addEventListener("click", (event) => {
      event?.stopPropagation?.();
      tooltipDismissed = true;
      renderDownloadControl();
    });

    downloadPersistentTip.append(downloadPersistentText, closeTip);

    downloadStatusTip = document.createElement("div");
    downloadStatusTip.className = "pui-slim-tooltip";
    downloadStatusTip.setAttribute("role", "status");
    downloadStatusTip.style.display = "none";

    downloadButton = document.createElement("button");
    downloadButton.className = "pui-download-button";
    downloadButton.setAttribute("aria-label", "Check updates");
    downloadButton.innerHTML = ICON_DOWNLOAD;
    downloadButton.addEventListener("click", () => {
      if (downloadButton.disabled || downloadState === "checking") return;
      if (downloadState === "available" && availableInfo) {
        showConfirmModal(availableInfo);
      } else {
        checkOnce(false, false, { manual: true });
      }
    });

    downloadHoverTip = createHoverTooltip("Check updates");

    slot.append(downloadPersistentTip, downloadStatusTip, downloadButton, downloadHoverTip);
    renderDownloadControl();
  }

  function lifecycleButton(label, action, className, glyph, slotModifier = "") {
    const slot = createCornerSlot(slotModifier);
    const control = document.createElement("button");
    control.className = className;
    control.innerHTML = glyph;
    control.setAttribute("aria-label", label);
    control.addEventListener("click", action);
    const tip = createHoverTooltip(label);
    slot.append(control, tip);
    return control;
  }

  function setLifecycleBusy(busy, { checkingQuit = false } = {}) {
    // A slow discovery response can arrive after the controls have been re-enabled.
    if (supportsQuit && busy && !checkingQuit) {
      discoveryGeneration++;
      restoreDownloadState();
    }
    if (downloadButton) downloadButton.disabled = busy;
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
    createDownloadControl();
    restartButton = lifecycleButton("Restart PUI", restartPUI, "pui-restart-button", ICON_RESTART, supportsQuit ? "pui-corner-slot--mid" : "");
    if (supportsQuit) quitButton = lifecycleButton("Quit PUI", quitPUI, "pui-quit-button", ICON_QUIT);
    checkOnce();
    if (typeof setInterval === "function") {
      setInterval(() => {
        if (downloadButton?.disabled || restartButton?.disabled || downloadState === "checking" || Boolean(modalBackdrop) || Boolean(quitCheck)) {
          return;
        }
        checkOnce();
      }, CHECK_INTERVAL_MS);
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
