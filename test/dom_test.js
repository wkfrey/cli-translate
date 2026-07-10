// DOM-logic test for extension/content.js using jsdom + a mock transport.
// Verifies: collection (innermost blocks, skip hidden/short/nested), batching,
// progressive render, and toggle-removal on second invocation.
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const contentJs = fs.readFileSync(
  path.join(__dirname, "..", "extension", "content.js"),
  "utf8",
);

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

const calls = [];
window.__cliTranslateMockTransport = async (texts, target) => {
  calls.push({ texts, target });
  return texts.map((t) => `譯:${t}`);
};

function fail(msg) { console.error("FAIL:", msg); process.exit(1); }

(async () => {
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
  if (calls.some((c) => c.target !== "zh-TW")) fail("wrong target language");

  const rendered = [...window.document.querySelectorAll(".cli-translate-result")];
  if (rendered.length !== expected.length) fail(`rendered ${rendered.length}, expected ${expected.length}`);
  if (!rendered.every((n) => n.textContent.startsWith("譯:"))) fail("rendered text wrong");
  const p = window.document.querySelector("p");
  if (!p.querySelector(".cli-translate-result")) fail("translation not appended inside source block");

  window.eval(contentJs); // second invocation: toggle off
  if (window.document.querySelectorAll(".cli-translate-result").length !== 0) fail("toggle did not remove translations");
  if (window.document.querySelector("[data-cli-translated]")) fail("toggle did not clear markers");

  window.eval(contentJs); // third invocation: translate again after toggle
  await new Promise((r) => setTimeout(r, 50));
  if (window.document.querySelectorAll(".cli-translate-result").length !== expected.length) fail("re-translate after toggle failed");

  console.log(`PASS: ${expected.length} segments collected/rendered, ${calls.length} transport calls, toggle + re-run OK`);
})().catch((e) => fail(e.stack || String(e)));
