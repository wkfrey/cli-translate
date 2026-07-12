// DOM-logic test for extension/content.js using jsdom + a mock transport.
// Verifies: collection (innermost blocks, skip hidden/short/nested), batching,
// progressive render, src-wrap structure, toggle-removal (full DOM revert),
// translated-only display mode, and no-chrome-environment fallback defaults.
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const contentJs = fs.readFileSync(
  path.join(__dirname, "..", "extension", "content.js"),
  "utf8",
);

function makeDom() {
  const html = `<!doctype html><html><body>
    <h1>見出しのテキストです</h1>
    <p>最初の段落。これは翻訳されるべきです。</p>
    <ul><li><p>入れ子の段落（liではなくpだけ翻訳）</p></li><li>普通のリスト項目</li></ul>
    <p style="display:none">隠れた段落は無視</p>
    <p>!!</p>
    <blockquote>引用されたテキスト。</blockquote>
    <script>var ignore = "スクリプトは無視";</script>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  // jsdom has no layout: give every element a nonzero rect so visible() passes,
  // except elements with display:none (checked via getComputedStyle in content.js).
  window.Element.prototype.getBoundingClientRect = function () {
    return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 };
  };
  // jsdom lacks innerText; alias to textContent.
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; },
  });
  return dom;
}

function fail(msg) { console.error("FAIL:", msg); process.exit(1); }

(async () => {
  // ---- Scenario 1: no chrome.* at all (standalone / test.html fallback) ----
  const dom = makeDom();
  const { window } = dom;
  const originalBodyHTML = window.document.body.innerHTML;

  const calls = [];
  window.__cliTranslateMockTransport = async (texts, target, url, title, seqs) => {
    calls.push({ texts, target, url, title, seqs });
    return texts.map((t) => `譯:${t}`);
  };

  window.eval(contentJs); // first invocation: translate
  await new Promise((r) => setTimeout(r, 50));
  if (!window.__cliTranslateDone) fail("run() did not finish");

  const sent = calls.flatMap((c) => c.texts);
  const expected = [
    "見出しのテキストです",
    "最初の段落。これは翻訳されるべきです。",
    "入れ子の段落（liではなくpだけ翻訳）",
    "普通のリスト項目",
    "引用されたテキスト。",
  ];
  for (const t of expected) {
    if (!sent.includes(t)) fail(`expected segment not sent: ${t}`);
  }
  if (sent.some((t) => t.includes("隠れた"))) fail("hidden paragraph was sent");
  if (sent.some((t) => t.includes("スクリプト"))) fail("script content was sent");
  if (sent.includes("!!")) fail("letter-less segment was sent");
  if (sent.length !== expected.length) fail(`sent ${sent.length} segments, expected ${expected.length}: ${JSON.stringify(sent)}`);
  // no-chrome fallback: default target used
  if (calls.some((c) => c.target !== "zh-TW")) fail("wrong target language (fallback default not applied)");

  const rendered = [...window.document.querySelectorAll(".cli-translate-result")];
  if (rendered.length !== expected.length) fail(`rendered ${rendered.length}, expected ${expected.length}`);
  if (!rendered.every((n) => n.textContent.startsWith("譯:"))) fail("rendered text wrong");
  const p = window.document.querySelector("p");
  if (!p.querySelector(".cli-translate-result")) fail("translation not appended inside source block");

  // src-wrap structure: original content moved into .cli-translate-src, title = original text
  const srcSpan = p.querySelector(".cli-translate-src");
  if (!srcSpan) fail("no .cli-translate-src wrapper found");
  if (srcSpan.title !== "最初の段落。これは翻訳されるべきです。") {
    fail(`src span title mismatch: ${JSON.stringify(srcSpan.title)}`);
  }
  if (!srcSpan.textContent.includes("最初の段落")) fail("src span lost original text");

  // no-chrome fallback: documentElement should NOT be in translated-only mode
  if (window.document.documentElement.classList.contains("cli-translate-only")) {
    fail("cli-translate-only class set without displayMode=translated");
  }

  window.eval(contentJs); // second invocation: toggle off
  if (window.document.querySelectorAll(".cli-translate-result").length !== 0) fail("toggle did not remove translations");
  if (window.document.querySelector("[data-cli-translated]")) fail("toggle did not clear markers");
  if (window.document.querySelector(".cli-translate-src")) fail("toggle did not unwrap src span");
  if (window.document.getElementById("cli-translate-style")) fail("toggle did not remove injected style");
  if (window.document.documentElement.classList.contains("cli-translate-only")) fail("toggle did not remove cli-translate-only class");
  if (window.document.body.innerHTML !== originalBodyHTML) {
    fail(`toggle did not fully revert DOM.\nBEFORE: ${originalBodyHTML}\nAFTER:  ${window.document.body.innerHTML}`);
  }

  window.eval(contentJs); // third invocation: translate again after toggle
  await new Promise((r) => setTimeout(r, 50));
  if (window.document.querySelectorAll(".cli-translate-result").length !== expected.length) fail("re-translate after toggle failed");

  console.log(`PASS: ${expected.length} segments collected/rendered, ${calls.length} transport calls, toggle + re-run OK, src-wrap + full DOM revert verified`);

  // ---- Scenario 2: displayMode="translated" via a fake chrome.storage.local ----
  const dom2 = makeDom();
  const window2 = dom2.window;
  let storedDisplayMode = "translated";
  let onChangedListener = null;
  window2.chrome = {
    storage: {
      local: {
        get: (keys, cb) => cb({ displayMode: storedDisplayMode }),
      },
      onChanged: {
        addListener: (fn) => { onChangedListener = fn; },
      },
    },
  };
  const calls2 = [];
  window2.__cliTranslateMockTransport = async (texts, target) => {
    calls2.push({ texts, target });
    return texts.map((t) => `譯:${t}`);
  };

  window2.eval(contentJs);
  await new Promise((r) => setTimeout(r, 50));
  if (!window2.__cliTranslateDone) fail("scenario 2: run() did not finish");
  if (!window2.document.documentElement.classList.contains("cli-translate-only")) {
    fail("scenario 2: displayMode=translated did not set cli-translate-only class");
  }
  if (!window2.document.getElementById("cli-translate-style")) fail("scenario 2: style not injected");

  // storage.onChanged listener wiring: switching mode live must not require re-translation
  if (typeof onChangedListener !== "function") fail("scenario 2: chrome.storage.onChanged listener not registered");
  onChangedListener({ displayMode: { newValue: "bilingual" } }, "local");
  if (window2.document.documentElement.classList.contains("cli-translate-only")) {
    fail("scenario 2: onChanged listener did not switch class to bilingual");
  }
  onChangedListener({ displayMode: { newValue: "translated" } }, "local");
  if (!window2.document.documentElement.classList.contains("cli-translate-only")) {
    fail("scenario 2: onChanged listener did not switch class back to translated");
  }
  // translated mode behaviour unchanged: hover-reveal rule present
  if (!window2.document.getElementById("cli-translate-style").textContent.includes(":hover")) {
    fail("scenario 2: translated mode style lost its :hover reveal rule");
  }

  console.log("PASS: displayMode=translated sets cli-translate-only class; storage.onChanged live-switches mode");

  // ---- Scenario 3: server reports failed_indices (source-text fallback) ----
  // Failed segments must not be rendered nor marked data-cli-translated
  // (so a later run retries them), and the badge must show the failure count
  // with a retry hint and must NOT auto-dismiss.
  const dom3 = makeDom();
  const window3 = dom3.window;
  window3.__cliTranslateMockTransport = async (texts) => ({
    translations: texts.map((t) => `譯:${t}`), // server echoes source on failed ones; we must skip via failed_indices
    failed_indices: [1, 3],
  });

  window3.eval(contentJs);
  await new Promise((r) => setTimeout(r, 50));
  if (!window3.__cliTranslateDone) fail("scenario 3: run() did not finish");

  // collection order: h1(0), body>p(1), li>p(2), 2nd li(3), blockquote(4)
  const okEls = [
    window3.document.querySelector("h1"),
    window3.document.querySelector("li p"),
    window3.document.querySelector("blockquote"),
  ];
  const failedEls = [
    window3.document.querySelector("body > p"), // 最初の段落 (index 1)
    window3.document.querySelectorAll("ul > li")[1], // 普通のリスト項目 (index 3)
  ];
  for (const el of okEls) {
    if (!el.querySelector(".cli-translate-result")) fail("scenario 3: successful segment not rendered");
    if (!el.dataset.cliTranslated) fail("scenario 3: successful segment not marked");
  }
  for (const el of failedEls) {
    if (el.querySelector(".cli-translate-result")) fail("scenario 3: failed segment was rendered");
    if (el.dataset.cliTranslated) fail("scenario 3: failed segment was marked data-cli-translated (would block retry)");
    if (el.querySelector(".cli-translate-src")) fail("scenario 3: failed segment got src-wrapped");
  }
  const badge3 = window3.document.getElementById("cli-translate-badge");
  if (!badge3) fail("scenario 3: badge missing despite failures");
  if (!badge3.textContent.includes("2 段失敗")) fail(`scenario 3: badge missing failure count: ${badge3.textContent}`);
  if (!badge3.textContent.includes("重新點擊圖示重試")) fail(`scenario 3: badge missing retry hint: ${badge3.textContent}`);
  // no auto-dismiss on failure: wait past any short timer window and re-check
  await new Promise((r) => setTimeout(r, 150));
  if (!window3.document.getElementById("cli-translate-badge")) fail("scenario 3: badge auto-dismissed despite failures");

  console.log("PASS: failed_indices segments skipped (no render/mark), badge shows failure count + retry hint, stays visible");

  // ---- Scenario 4: displayMode="pure" — original never revealable ----
  const dom4 = makeDom();
  const window4 = dom4.window;
  let onChangedListener4 = null;
  window4.chrome = {
    storage: {
      local: {
        get: (keys, cb) => cb({ displayMode: "pure" }),
      },
      onChanged: {
        addListener: (fn) => { onChangedListener4 = fn; },
      },
    },
  };
  window4.__cliTranslateMockTransport = async (texts) => texts.map((t) => `譯:${t}`);

  window4.eval(contentJs);
  await new Promise((r) => setTimeout(r, 50));
  if (!window4.__cliTranslateDone) fail("scenario 4: run() did not finish");

  const de4 = window4.document.documentElement;
  if (!de4.classList.contains("cli-translate-pure")) fail("scenario 4: displayMode=pure did not set cli-translate-pure class");
  if (de4.classList.contains("cli-translate-only")) fail("scenario 4: pure mode must not also set cli-translate-only");

  // injected style must contain NO :hover rule in pure mode
  const style4 = window4.document.getElementById("cli-translate-style");
  if (!style4) fail("scenario 4: style not injected");
  if (style4.textContent.includes(":hover")) fail(`scenario 4: pure mode style contains a :hover rule:\n${style4.textContent}`);
  if (!style4.textContent.includes(".cli-translate-pure .cli-translate-src")) fail("scenario 4: pure mode style does not hide src spans");

  // no title leak: original-text title lives ONLY on the (hidden) src span —
  // never on the result span or the translated block element itself
  for (const el of window4.document.querySelectorAll("[data-cli-translated]")) {
    if (el.getAttribute("title")) fail("scenario 4: block element carries a title (original text leak)");
    const result = el.querySelector(".cli-translate-result");
    if (result && result.getAttribute("title")) fail("scenario 4: result span carries a title (original text leak)");
    const src = el.querySelector(".cli-translate-src");
    if (!src || !src.getAttribute("title")) fail("scenario 4: src span lost its title attribute");
  }

  // three-way live switching via storage.onChanged, mutually exclusive classes
  if (typeof onChangedListener4 !== "function") fail("scenario 4: onChanged listener not registered");
  onChangedListener4({ displayMode: { newValue: "translated" } }, "local");
  if (!de4.classList.contains("cli-translate-only") || de4.classList.contains("cli-translate-pure")) {
    fail("scenario 4: pure -> translated switch wrong classes");
  }
  if (!style4.textContent.includes(":hover")) fail("scenario 4: translated mode after switch lost :hover rule");
  onChangedListener4({ displayMode: { newValue: "pure" } }, "local");
  if (!de4.classList.contains("cli-translate-pure") || de4.classList.contains("cli-translate-only")) {
    fail("scenario 4: translated -> pure switch wrong classes");
  }
  if (style4.textContent.includes(":hover")) fail("scenario 4: switch back to pure left a :hover rule in style");
  onChangedListener4({ displayMode: { newValue: "bilingual" } }, "local");
  if (de4.classList.contains("cli-translate-pure") || de4.classList.contains("cli-translate-only")) {
    fail("scenario 4: -> bilingual switch did not clear both mode classes");
  }

  console.log("PASS: pure mode sets cli-translate-pure, style has no :hover, no title leak, three-way live switch OK");
})().catch((e) => fail(e.stack || String(e)));
