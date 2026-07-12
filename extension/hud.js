// CLI Translate — HUD (injected by the toolbar-icon click; NOT statically
// injected — no host_permissions beyond the local proxy). The icon click
// grants activeTab, which also covers the later captureVisibleTab for this
// page; after a navigation the grant expires and the user must click the
// icon again (background reports that via a cli-hud-status message).
//
// Fixed bottom-right panel: 翻譯文字 / 翻譯畫面 / 控制台 buttons + status
// line + collapse button (collapses to a small round button; click to
// re-expand; no close — it disappears naturally on navigation).
// content.js / content-image.js write progress via window.__cliHudStatus.
// cli-hud- namespace; independent of the other content scripts.
(() => {
  "use strict";

  const ROOT_ID = "cli-hud-root";
  const TOGGLE_ID = "cli-hud-toggle";
  const PANEL_ID = "cli-hud-panel";
  const STATUS_ID = "cli-hud-status";

  const hasChrome = () => typeof chrome !== "undefined" && !!chrome;

  // ---- idempotent re-injection: re-show / bring to front, don't duplicate ----
  if (window.__cliHudInjected) {
    const existing = document.getElementById(ROOT_ID);
    if (existing) {
      existing.style.display = "flex";
      document.documentElement.appendChild(existing); // bring to front (last in DOM)
      const panel = document.getElementById(PANEL_ID);
      const toggle = document.getElementById(TOGGLE_ID);
      if (panel) panel.style.display = "flex"; // re-expand
      if (toggle) toggle.style.display = "none";
    }
    return;
  }
  window.__cliHudInjected = true;

  function sendMessage(type) {
    if (hasChrome() && chrome.runtime?.id) {
      try {
        chrome.runtime.sendMessage({ type });
      } catch (e) {
        status(`失敗：${e}`, { error: true });
      }
    }
  }

  // ---- status line (exposed as window.__cliHudStatus) ----
  // status(text, opts): text=null clears; opts.error uses error styling.
  // Auto-dismiss / sticky-on-failure timing is the CALLER's contract
  // (content.js / content-image.js keep their existing badge rules).
  function status(text, opts) {
    const el = document.getElementById(STATUS_ID);
    if (!el) return;
    if (text === null || text === undefined) {
      el.textContent = "";
      return;
    }
    el.textContent = String(text);
    el.style.color = opts && opts.error ? "#ff8a80" : "#e8eaed";
    // make progress visible even while collapsed
    const panel = document.getElementById(PANEL_ID);
    const toggle = document.getElementById(TOGGLE_ID);
    if (panel && panel.style.display === "none") {
      panel.style.display = "flex";
      if (toggle) toggle.style.display = "none";
    }
  }

  const root = document.createElement("div");
  root.id = ROOT_ID;
  root.style.cssText =
    "position:fixed;right:16px;bottom:16px;z-index:2147483647;" +
    "font:12px/1.6 sans-serif;display:flex;flex-direction:column;align-items:flex-end;";

  // ---- expanded panel ----
  const panel = document.createElement("div");
  panel.id = PANEL_ID;
  panel.style.cssText =
    "display:flex;flex-direction:column;gap:6px;" +
    "background:rgba(32,33,36,.95);color:#e8eaed;padding:10px;border-radius:10px;" +
    "min-width:180px;box-shadow:0 2px 10px rgba(0,0,0,.4);";

  const header = document.createElement("div");
  header.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px;";
  const title = document.createElement("span");
  title.textContent = "CLI Translate";
  title.style.cssText = "font-weight:600;font-size:11px;opacity:.8;";
  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.id = "cli-hud-collapse";
  collapseBtn.textContent = "—";
  collapseBtn.title = "收合";
  collapseBtn.style.cssText =
    "border:none;background:transparent;color:#e8eaed;cursor:pointer;font:inherit;padding:0 4px;";
  header.appendChild(title);
  header.appendChild(collapseBtn);
  panel.appendChild(header);

  const BTN_CSS =
    "padding:6px 8px;border-radius:6px;border:none;background:#1a73e8;" +
    "color:#fff;cursor:pointer;font:inherit;text-align:center;";

  function mkButton(label, msgType) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cli-hud-btn";
    b.dataset.msgType = msgType;
    b.textContent = label;
    b.style.cssText = BTN_CSS;
    b.addEventListener("click", () => sendMessage(msgType));
    return b;
  }
  panel.appendChild(mkButton("翻譯文字", "hud-translate-text"));
  panel.appendChild(mkButton("翻譯畫面", "hud-translate-image"));

  // 泡泡顯示/隱藏 — image overlays live in content-image.js, which shares this
  // isolated world (same extension, same frame). Toggle it directly via the
  // exposed window hook; no background round-trip. No-op hint before any
  // 翻譯畫面 run has created overlays.
  const visBtn = document.createElement("button");
  visBtn.type = "button";
  visBtn.id = "cli-hud-visbtn";
  visBtn.textContent = "隱藏泡泡";
  visBtn.style.cssText = BTN_CSS;
  visBtn.addEventListener("click", () => {
    if (typeof window.__cliImgToggleHidden !== "function") {
      status("尚未翻譯畫面", {});
      return;
    }
    const hidden = window.__cliImgToggleHidden();
    visBtn.textContent = hidden ? "顯示泡泡" : "隱藏泡泡";
  });
  panel.appendChild(visBtn);

  panel.appendChild(mkButton("控制台", "open-console"));

  const statusEl = document.createElement("div");
  statusEl.id = STATUS_ID;
  statusEl.style.cssText =
    "min-height:1.2em;font-size:11px;opacity:.95;white-space:pre-wrap;word-break:break-all;max-width:220px;";
  panel.appendChild(statusEl);

  // ---- collapsed round button ----
  const toggle = document.createElement("div");
  toggle.id = TOGGLE_ID;
  toggle.textContent = "譯";
  toggle.title = "CLI Translate（點擊展開）";
  toggle.style.cssText =
    "display:none;width:36px;height:36px;border-radius:50%;background:rgba(26,115,232,.55);" +
    "color:#fff;align-items:center;justify-content:center;" +
    "cursor:pointer;user-select:none;font-size:14px;box-shadow:0 1px 4px rgba(0,0,0,.3);";
  toggle.addEventListener("mouseenter", () => { toggle.style.background = "rgba(26,115,232,1)"; });
  toggle.addEventListener("mouseleave", () => { toggle.style.background = "rgba(26,115,232,.55)"; });

  collapseBtn.addEventListener("click", () => {
    panel.style.display = "none";
    toggle.style.display = "flex";
  });
  toggle.addEventListener("click", () => {
    toggle.style.display = "none";
    panel.style.display = "flex";
  });

  root.appendChild(panel);
  root.appendChild(toggle);
  document.documentElement.appendChild(root);

  window.__cliHudStatus = status;

  // background pushes status here directly (e.g. captureVisibleTab failed
  // because the activeTab grant expired after navigation).
  if (hasChrome() && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type !== "cli-hud-status") return;
      status(msg.text, { error: !!msg.error });
    });
  }

  window.__cliHudReady = true; // test hook
})();
