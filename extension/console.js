// CLI Translate — control console page.
// Settings (chrome.storage.local) + history browser against the local
// server's /history/* endpoints. Server may not have those endpoints yet
// (parallel work-in-progress) — fetch failures show a clear hint instead
// of a silent blank page.
(() => {
  "use strict";

  const DEFAULTS = { displayMode: "bilingual", target: "zh-TW", server: "http://127.0.0.1:8791" };

  const els = {
    modeRadios: document.querySelectorAll('input[name="displayMode"]'),
    target: document.getElementById("target"),
    server: document.getElementById("server"),
    refreshBtn: document.getElementById("refresh-btn"),
    deleteAllBtn: document.getElementById("delete-all-btn"),
    historyStatus: document.getElementById("history-status"),
    historyList: document.getElementById("history-list"),
  };

  function hasChromeStorage() {
    return typeof chrome !== "undefined" && !!chrome.storage?.local;
  }

  function getStorage(keys) {
    return new Promise((resolve) => {
      if (!hasChromeStorage()) {
        resolve({});
        return;
      }
      try {
        chrome.storage.local.get(keys, (items) => resolve(items || {}));
      } catch (e) {
        resolve({});
      }
    });
  }

  function setStorage(obj) {
    if (!hasChromeStorage()) return;
    try {
      chrome.storage.local.set(obj);
    } catch (e) {
      // ignore
    }
  }

  async function loadSettings() {
    const stored = await getStorage(["displayMode", "target", "server"]);
    const settings = { ...DEFAULTS, ...stored };
    // three-valued mode; unknown stored values fall back to bilingual
    if (!["bilingual", "translated", "pure"].includes(settings.displayMode)) {
      settings.displayMode = "bilingual";
    }
    els.modeRadios.forEach((r) => {
      r.checked = r.value === settings.displayMode;
    });
    els.target.value = settings.target;
    els.server.value = settings.server;
    return settings;
  }

  els.modeRadios.forEach((r) => {
    r.addEventListener("change", () => {
      if (r.checked) setStorage({ displayMode: r.value });
    });
  });
  els.target.addEventListener("change", () => setStorage({ target: els.target.value }));
  els.server.addEventListener("change", () => {
    setStorage({ server: els.server.value });
    refreshHistory();
  });
  els.refreshBtn.addEventListener("click", () => refreshHistory());

  function currentServer() {
    return (els.server.value || DEFAULTS.server).replace(/\/+$/, "");
  }

  function fmtTime(ts) {
    if (!ts) return "-";
    try {
      return new Date(ts * 1000).toLocaleString();
    } catch (e) {
      return String(ts);
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function showServerError() {
    els.historyStatus.innerHTML =
      `<div class="error-banner">連不上 server（${escapeHtml(currentServer())}）— 請先啟動 server.py</div>`;
    els.historyList.innerHTML = "";
  }

  async function refreshHistory() {
    const server = currentServer();
    els.historyStatus.textContent = "載入中…";
    els.historyList.innerHTML = "";
    let data;
    try {
      const r = await fetch(`${server}/history/pages`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      data = await r.json();
    } catch (e) {
      showServerError();
      return;
    }
    els.historyStatus.textContent = "";
    const pages = (data.pages || []).slice().sort((a, b) => (b.last || 0) - (a.last || 0));
    if (!pages.length) {
      els.historyList.textContent = "尚無翻譯紀錄。";
      return;
    }
    for (const page of pages) {
      els.historyList.appendChild(buildPageCard(page, server));
    }
  }

  function buildPageCard(page, server) {
    const card = document.createElement("div");
    card.className = "page-card";
    card.innerHTML = `
      <h3>${escapeHtml(page.title || page.url)}</h3>
      <div class="page-meta">${escapeHtml(page.url)} · ${escapeHtml(String(page.count))} 段 · ${fmtTime(page.last)}</div>
      <div class="entries"></div>
      <button type="button" class="delete-btn">刪除紀錄（含快取）</button>
    `;
    const entriesBox = card.querySelector(".entries");
    const deleteBtn = card.querySelector(".delete-btn");

    card.addEventListener("click", async () => {
      const opening = !entriesBox.classList.contains("open");
      entriesBox.classList.toggle("open");
      if (!opening || entriesBox.dataset.loaded) return;
      entriesBox.textContent = "載入中…";
      try {
        const r = await fetch(
          `${server}/history/entries?url=${encodeURIComponent(page.url)}&target=${encodeURIComponent(page.target || "")}`,
        );
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        entriesBox.innerHTML = "";
        for (const entry of d.entries || []) {
          const row = document.createElement("div");
          row.className = "entry";
          row.innerHTML =
            `<div class="src">${escapeHtml(entry.src)}</div>` +
            `<div class="dst">${escapeHtml(entry.dst)}</div>`;
          entriesBox.appendChild(row);
        }
        entriesBox.dataset.loaded = "1";
      } catch (e) {
        entriesBox.textContent = "載入失敗。";
      }
    });

    deleteBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm(`確定刪除「${page.title || page.url}」的翻譯紀錄？`)) return;
      try {
        await fetch(
          `${server}/history?url=${encodeURIComponent(page.url)}&target=${encodeURIComponent(page.target || "")}`,
          { method: "DELETE" },
        );
      } catch (e) {
        // ignore, refreshHistory will surface the server error
      }
      refreshHistory();
    });

    return card;
  }

  els.deleteAllBtn.addEventListener("click", async () => {
    if (!confirm("確定清空全部翻譯紀錄？（快取不受影響）")) return;
    try {
      await fetch(`${currentServer()}/history`, { method: "DELETE" });
    } catch (e) {
      // ignore, refreshHistory will surface the server error
    }
    refreshHistory();
  });

  (async () => {
    await loadSettings();
    refreshHistory();
  })();
})();
