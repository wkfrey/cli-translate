// CLI Translate — content script (also runnable standalone in a plain page
// for testing: without chrome.runtime it fetches the proxy directly, and a
// page may predefine window.__cliTranslateMockTransport for offline tests).
(() => {
  "use strict";

  const DEFAULT_TARGET = "zh-TW";
  const SERVER = "http://127.0.0.1:8791";
  const BATCH_SIZE = 100;
  const MAX_CONCURRENT = 2;
  const CLASS = "cli-translate-result";
  const SRC_CLASS = "cli-translate-src";
  const ONLY_CLASS = "cli-translate-only"; // displayMode "translated": hide src, hover reveals original
  const PURE_CLASS = "cli-translate-pure"; // displayMode "pure": hide src, NO hover reveal
  const STYLE_ID = "cli-translate-style";
  const BLOCK_SELECTOR =
    "p, h1, h2, h3, h4, h5, h6, li, blockquote, dd, dt, td, th, caption, figcaption, summary, article > div, section > div";

  const hasChrome = () => typeof chrome !== "undefined" && !!chrome;

  function normalizeMode(v) {
    return v === "translated" || v === "pure" ? v : "bilingual";
  }

  // ---- display-mode CSS (mode-dependent: pure must not carry any :hover rule) ----
  function styleFor(mode) {
    let css = `.${CLASS} { border-left: 2px solid #8ab4f8; }\n`;
    if (mode === "pure") {
      // No :hover rule at all — the original must not be revealable. The
      // original's title attribute lives only on the src span, which is
      // display:none here, so browsers show no tooltip for it either.
      css +=
        `.${PURE_CLASS} .${CLASS} { border-left: none; }\n` +
        `.${PURE_CLASS} .${SRC_CLASS} { display: none; }\n`;
    } else {
      css +=
        `.${ONLY_CLASS} .${CLASS} { border-left: none; }\n` +
        `.${ONLY_CLASS} .${SRC_CLASS} { display: none; }\n` +
        `.${ONLY_CLASS} [data-cli-translated]:hover .${SRC_CLASS} { display: inline; }\n`;
    }
    return css;
  }

  // ---- apply a display mode: mutually exclusive classes + matching stylesheet ----
  function applyMode(mode) {
    mode = normalizeMode(mode);
    const de = document.documentElement;
    de.classList.toggle(ONLY_CLASS, mode === "translated");
    de.classList.toggle(PURE_CLASS, mode === "pure");
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
      (document.head || de).appendChild(style);
    }
    style.textContent = styleFor(mode);
  }

  // ---- live display-mode switching (no re-translate needed) ----
  if (hasChrome() && chrome.storage?.onChanged && !window.__cliTranslateStorageListenerAdded) {
    window.__cliTranslateStorageListenerAdded = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes.displayMode) return;
      applyMode(changes.displayMode.newValue);
    });
  }

  // ---- toggle: second invocation removes everything, fully reverting DOM ----
  if (window.__cliTranslateActive) {
    document.querySelectorAll("[data-cli-translated]").forEach((el) => {
      Array.from(el.children).forEach((child) => {
        if (child.classList.contains(CLASS)) child.remove();
      });
      const src = Array.from(el.children).find((c) => c.classList.contains(SRC_CLASS));
      if (src) {
        while (src.firstChild) el.insertBefore(src.firstChild, src);
        src.remove();
      }
      delete el.dataset.cliTranslated;
    });
    document.getElementById("cli-translate-badge")?.remove();
    if (typeof window.__cliHudStatus === "function") window.__cliHudStatus(null);
    document.getElementById(STYLE_ID)?.remove();
    document.documentElement.classList.remove(ONLY_CLASS, PURE_CLASS);
    window.__cliTranslateActive = false;
    return;
  }
  window.__cliTranslateActive = true;

  // ---- settings (chrome.storage.local, with graceful fallback) ----
  function readStorage(keys) {
    return new Promise((resolve) => {
      if (!hasChrome() || !chrome.storage?.local) {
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

  async function getSettings() {
    const stored = await readStorage(["displayMode", "target"]);
    return {
      displayMode: normalizeMode(stored.displayMode),
      target: stored.target || DEFAULT_TARGET,
    };
  }

  // ---- transport ----
  // Returns { translations, failedIndices }. failedIndices lists indices (of
  // this call's texts) the server fell back to source text on — those must
  // not be rendered nor marked translated, so a re-click retries them.
  async function transport(texts, target, url, title, seqs) {
    if (window.__cliTranslateMockTransport) {
      const res = await window.__cliTranslateMockTransport(texts, target, url, title, seqs);
      if (Array.isArray(res)) return { translations: res, failedIndices: [] }; // legacy mock: plain array = no failures
      return { translations: res.translations || [], failedIndices: res.failed_indices || [] };
    }
    if (hasChrome() && chrome.runtime?.id) {
      const resp = await chrome.runtime.sendMessage({ type: "translate", texts, target, url, title, seqs });
      if (!resp) throw new Error("no response from background");
      if (resp.error) throw new Error(resp.error);
      return { translations: resp.translations, failedIndices: resp.failed_indices || [] };
    }
    const r = await fetch(`${SERVER}/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts, target, url, title, seqs }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return { translations: data.translations, failedIndices: data.failed_indices || [] };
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
      out.push({ el, text, seq: out.length });
    }
    return out;
  }

  // ---- render: wrap original content in a src span, append translation span ----
  // NOTE: the original text's title attribute goes ONLY on the src span —
  // never on the result span or the block element — so "pure" mode cannot
  // leak the original via a native tooltip (hidden elements show none).
  function render(el, translated, originalText) {
    el.dataset.cliTranslated = "1";
    const src = document.createElement("span");
    src.className = SRC_CLASS;
    src.title = originalText;
    while (el.firstChild) src.appendChild(el.firstChild);
    el.appendChild(src);

    const box = document.createElement("span");
    box.className = CLASS;
    box.textContent = translated;
    box.style.cssText =
      "display:block;margin-top:.35em;padding-left:.6em;" +
      "opacity:.92;font-style:normal;white-space:pre-wrap;";
    el.appendChild(box);
  }

  // ---- progress badge (clickable -> open console) ----
  // When the HUD is present (window.__cliHudStatus from hud.js), progress
  // goes to its status line instead; otherwise fall back to the floating
  // badge (test.html standalone / jsdom). Wording + sticky-on-failure rules
  // are identical either way.
  function badge(text) {
    if (typeof window.__cliHudStatus === "function") {
      window.__cliHudStatus(text);
      return;
    }
    let b = document.getElementById("cli-translate-badge");
    if (!b) {
      b = document.createElement("div");
      b.id = "cli-translate-badge";
      b.style.cssText =
        "position:fixed;right:12px;bottom:12px;z-index:2147483647;background:#1a73e8;" +
        "color:#fff;font:12px/1.6 sans-serif;padding:4px 10px;border-radius:6px;opacity:.9;" +
        "cursor:pointer;";
      b.addEventListener("click", () => {
        if (hasChrome() && chrome.runtime?.id) {
          chrome.runtime.sendMessage({ type: "open-console" });
        }
      });
      document.documentElement.appendChild(b);
    }
    if (text === null) {
      b.remove();
      return;
    }
    b.textContent = text;
  }

  // ---- main: chunk, translate with bounded concurrency, render progressively ----
  async function run() {
    const settings = await getSettings();
    applyMode(settings.displayMode);

    const items = collect();
    if (!items.length) {
      badge("沒有可翻譯的段落");
      setTimeout(() => badge(null), 2000);
      return;
    }
    const url = location.href;
    const title = document.title;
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
          const { translations, failedIndices } = await transport(
            batch.map((x) => x.text),
            settings.target,
            url,
            title,
            batch.map((x) => x.seq),
          );
          const failedSet = new Set(failedIndices);
          batch.forEach((x, i) => {
            // A failed index means the server fell back to the source text:
            // skip render AND leave the element unmarked so a re-click retries it.
            if (failedSet.has(i)) return;
            if (translations[i]) render(x.el, translations[i], x.text);
          });
          failed += failedSet.size;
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
    if (failed) {
      // Failures stay visible until the user acts (no auto-dismiss).
      badge(`完成（${failed} 段失敗，重新點擊圖示重試）`);
    } else {
      badge("翻譯完成 ✓"); // no "click to open console" — the HUD status line isn't clickable
      setTimeout(() => badge(null), 10000);
    }
    window.__cliTranslateDone = true; // test hook
  }

  run();
})();
