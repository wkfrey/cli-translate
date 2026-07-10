// CLI Translate — content script (also runnable standalone in a plain page
// for testing: without chrome.runtime it fetches the proxy directly, and a
// page may predefine window.__cliTranslateMockTransport for offline tests).
(() => {
  "use strict";

  const TARGET = "zh-TW";
  const SERVER = "http://127.0.0.1:8791";
  const BATCH_SIZE = 10;
  const MAX_CONCURRENT = 3;
  const CLASS = "cli-translate-result";
  const BLOCK_SELECTOR =
    "p, h1, h2, h3, h4, h5, h6, li, blockquote, dd, dt, td, th, caption, figcaption, summary, article > div, section > div";

  // ---- toggle: second invocation removes everything ----
  if (window.__cliTranslateActive) {
    document.querySelectorAll("." + CLASS).forEach((n) => n.remove());
    document.querySelectorAll("[data-cli-translated]").forEach((n) => delete n.dataset.cliTranslated);
    document.getElementById("cli-translate-badge")?.remove();
    window.__cliTranslateActive = false;
    return;
  }
  window.__cliTranslateActive = true;

  // ---- transport ----
  async function transport(texts, target) {
    if (window.__cliTranslateMockTransport) {
      return window.__cliTranslateMockTransport(texts, target);
    }
    if (typeof chrome !== "undefined" && chrome.runtime?.id) {
      const resp = await chrome.runtime.sendMessage({ type: "translate", texts, target });
      if (!resp) throw new Error("no response from background");
      if (resp.error) throw new Error(resp.error);
      return resp.translations;
    }
    const r = await fetch(`${SERVER}/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts, target }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data.translations;
  }

  // ---- collect translatable block elements (innermost only) ----
  function visible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function collect() {
    const out = [];
    for (const el of document.querySelectorAll(BLOCK_SELECTOR)) {
      if (el.closest("." + CLASS) || el.dataset.cliTranslated) continue;
      if (el.querySelector(BLOCK_SELECTOR)) continue; // keep innermost blocks only
      if (el.closest("script, style, noscript, code, pre, textarea")) continue;
      if (!visible(el)) continue;
      const text = (el.innerText || "").trim().replace(/\s+/g, " ");
      if (text.length < 2 || text.length > 4000) continue;
      if (!/\p{L}/u.test(text)) continue; // must contain letters/CJK
      out.push({ el, text });
    }
    return out;
  }

  // ---- render ----
  function render(el, translated) {
    el.dataset.cliTranslated = "1";
    const box = document.createElement("span");
    box.className = CLASS;
    box.textContent = translated;
    box.style.cssText =
      "display:block;margin-top:.35em;padding-left:.6em;border-left:2px solid #8ab4f8;" +
      "opacity:.92;font-style:normal;white-space:pre-wrap;";
    el.appendChild(box);
  }

  // ---- progress badge ----
  function badge(text) {
    let b = document.getElementById("cli-translate-badge");
    if (!b) {
      b = document.createElement("div");
      b.id = "cli-translate-badge";
      b.style.cssText =
        "position:fixed;right:12px;bottom:12px;z-index:2147483647;background:#1a73e8;" +
        "color:#fff;font:12px/1.6 sans-serif;padding:4px 10px;border-radius:6px;opacity:.9;";
      document.documentElement.appendChild(b);
    }
    if (text === null) b.remove();
    else b.textContent = text;
  }

  // ---- main: chunk, translate with bounded concurrency, render progressively ----
  async function run() {
    const items = collect();
    if (!items.length) {
      badge("沒有可翻譯的段落");
      setTimeout(() => badge(null), 2000);
      return;
    }
    const batches = [];
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      batches.push(items.slice(i, i + BATCH_SIZE));
    }
    let done = 0;
    let failed = 0;
    badge(`翻譯中 0/${items.length}`);

    let next = 0;
    async function worker() {
      while (next < batches.length) {
        const batch = batches[next++];
        try {
          const translations = await transport(batch.map((x) => x.text), TARGET);
          batch.forEach((x, i) => {
            if (translations[i]) render(x.el, translations[i]);
          });
        } catch (e) {
          console.error("cli-translate batch failed:", e);
          failed += batch.length;
        }
        done += batch.length;
        badge(`翻譯中 ${Math.min(done, items.length)}/${items.length}`);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT, batches.length) }, worker),
    );
    badge(failed ? `完成（${failed} 段失敗，proxy 有開嗎？）` : "翻譯完成");
    setTimeout(() => badge(null), failed ? 6000 : 2500);
    window.__cliTranslateDone = true; // test hook
  }

  run();
})();
