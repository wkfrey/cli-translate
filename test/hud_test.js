// jsdom test for extension/hud.js (toolbar-summoned HUD panel).
// Verifies: render (expanded panel + 3 buttons + status line), collapse /
// re-expand, correct message types sent per button, __cliHudStatus updates
// (incl. error styling, clear, auto-reexpand), idempotent re-injection,
// cli-hud-status message from background, and that content.js routes its
// badge output to the HUD status line when the HUD is present.
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const hudJs = fs.readFileSync(path.join(__dirname, "..", "extension", "hud.js"), "utf8");
const contentJs = fs.readFileSync(path.join(__dirname, "..", "extension", "content.js"), "utf8");

function fail(msg) { console.error("FAIL:", msg); process.exit(1); }

function makeDom() {
  const dom = new JSDOM(
    `<!doctype html><html><body><p>吾輩は猫である。名前はまだ無い。</p></body></html>`,
    { runScripts: "outside-only", pretendToBeVisual: true },
  );
  const { window } = dom;
  window.Element.prototype.getBoundingClientRect = function () {
    return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 };
  };
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; },
  });
  return dom;
}

(async () => {
  // ---- Scenario 1: render + buttons + message types (fake chrome.runtime) ----
  const dom = makeDom();
  const { window } = dom;
  const sent = [];
  let bgListener = null;
  window.chrome = {
    runtime: {
      id: "test",
      sendMessage: (msg) => { sent.push(msg); },
      onMessage: { addListener: (fn) => { bgListener = fn; } },
    },
  };

  window.eval(hudJs);
  if (!window.__cliHudReady) fail("HUD did not initialize");

  const root = window.document.getElementById("cli-hud-root");
  if (!root) fail("no #cli-hud-root rendered");
  const panel = window.document.getElementById("cli-hud-panel");
  if (!panel || panel.style.display === "none") fail("panel not expanded on first injection");
  const buttons = [...window.document.querySelectorAll(".cli-hud-btn")];
  if (buttons.length !== 3) fail(`expected 3 action buttons, got ${buttons.length}`);
  const expectedButtons = [
    ["翻譯文字", "hud-translate-text"],
    ["翻譯畫面", "hud-translate-image"],
    ["控制台", "open-console"],
  ];
  expectedButtons.forEach(([label, type], i) => {
    if (buttons[i].textContent !== label) fail(`button ${i}: label ${buttons[i].textContent}, expected ${label}`);
    if (buttons[i].dataset.msgType !== type) fail(`button ${i}: msgType ${buttons[i].dataset.msgType}, expected ${type}`);
  });
  if (!window.document.getElementById("cli-hud-status")) fail("no status line element");

  buttons.forEach((b) => b.dispatchEvent(new window.Event("click", { bubbles: true })));
  const sentTypes = sent.map((m) => m.type);
  if (JSON.stringify(sentTypes) !== JSON.stringify(["hud-translate-text", "hud-translate-image", "open-console"])) {
    fail(`wrong message types sent: ${JSON.stringify(sentTypes)}`);
  }
  console.log("PASS: HUD renders expanded, 3 buttons send correct message types");

  // ---- Scenario 1b: 泡泡顯示/隱藏 button drives content-image's window hook ----
  const visBtn = window.document.getElementById("cli-hud-visbtn");
  if (!visBtn) fail("no 隱藏泡泡 button");
  if (visBtn.textContent !== "隱藏泡泡") fail(`vis button initial label ${visBtn.textContent}`);
  // before any 翻譯畫面 run the hook is absent -> status hint, label unchanged
  window.__cliHudStatus(null);
  visBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  if (window.document.getElementById("cli-hud-status").textContent !== "尚未翻譯畫面")
    fail("vis button without image mode should hint 尚未翻譯畫面");
  if (visBtn.textContent !== "隱藏泡泡") fail("vis label must not change without image mode");
  // with the content-image hook present, the label tracks the returned state
  let hiddenState = false;
  window.__cliImgToggleHidden = () => { hiddenState = !hiddenState; return hiddenState; };
  visBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  if (visBtn.textContent !== "顯示泡泡") fail(`after hide, label should be 顯示泡泡, got ${visBtn.textContent}`);
  visBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  if (visBtn.textContent !== "隱藏泡泡") fail(`after show, label should be 隱藏泡泡, got ${visBtn.textContent}`);
  console.log("PASS: 泡泡顯示/隱藏 button hints before image mode, toggles label via window hook");

  // ---- Scenario 2: collapse to round button, re-expand ----
  const toggle = window.document.getElementById("cli-hud-toggle");
  const collapse = window.document.getElementById("cli-hud-collapse");
  if (!toggle || !collapse) fail("collapse/toggle controls missing");
  collapse.dispatchEvent(new window.Event("click", { bubbles: true }));
  if (panel.style.display !== "none") fail("collapse did not hide panel");
  if (toggle.style.display === "none") fail("collapse did not show round button");
  toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
  if (panel.style.display === "none") fail("round button did not re-expand panel");
  if (toggle.style.display !== "none") fail("round button did not hide itself on expand");
  console.log("PASS: collapse to round button and re-expand OK");

  // ---- Scenario 3: __cliHudStatus updates the status line ----
  if (typeof window.__cliHudStatus !== "function") fail("window.__cliHudStatus not exposed");
  const statusEl = window.document.getElementById("cli-hud-status");
  window.__cliHudStatus("翻譯中 3/10");
  if (statusEl.textContent !== "翻譯中 3/10") fail(`status text wrong: ${statusEl.textContent}`);
  window.__cliHudStatus("完成（2 段失敗，重新點擊圖示重試）", { error: true });
  if (!statusEl.textContent.includes("2 段失敗")) fail("error status text wrong");
  if (statusEl.style.color !== "rgb(255, 138, 128)") fail(`error styling not applied: ${statusEl.style.color}`);
  window.__cliHudStatus(null);
  if (statusEl.textContent !== "") fail("status(null) did not clear");
  // status update while collapsed auto-reexpands so progress is visible
  collapse.dispatchEvent(new window.Event("click", { bubbles: true }));
  window.__cliHudStatus("翻譯中 1/5");
  if (panel.style.display === "none") fail("status update did not re-expand collapsed panel");
  console.log("PASS: __cliHudStatus updates status line (error style, clear, auto-reexpand)");

  // ---- Scenario 4: background-pushed cli-hud-status message ----
  if (typeof bgListener !== "function") fail("HUD did not register a runtime.onMessage listener");
  bgListener({ type: "cli-hud-status", text: "請重新點擊工具列圖示", error: true });
  if (statusEl.textContent !== "請重新點擊工具列圖示") fail("cli-hud-status message not shown");
  if (statusEl.style.color !== "rgb(255, 138, 128)") fail("cli-hud-status error styling missing");
  console.log("PASS: cli-hud-status message from background lands in the status line");

  // ---- Scenario 5: idempotent re-injection (re-show, no duplicates) ----
  collapse.dispatchEvent(new window.Event("click", { bubbles: true })); // collapse first
  window.eval(hudJs); // toolbar icon clicked again
  if (window.document.querySelectorAll("#cli-hud-root").length !== 1) fail("re-injection duplicated the HUD");
  if (panel.style.display === "none") fail("re-injection did not re-expand the panel");
  console.log("PASS: re-injection is idempotent and re-shows the HUD");

  // ---- Scenario 6: content.js routes its badge to the HUD status line ----
  window.__cliTranslateMockTransport = async (texts) => texts.map((t) => `譯:${t}`);
  window.eval(contentJs);
  await new Promise((r) => setTimeout(r, 50));
  if (!window.__cliTranslateDone) fail("content.js did not finish under HUD");
  if (window.document.getElementById("cli-translate-badge")) fail("content.js created its own badge despite HUD");
  if (!statusEl.textContent.includes("翻譯完成")) fail(`completion not routed to HUD status: ${statusEl.textContent}`);
  // the status line is not clickable — completion text must not invite a click
  if (statusEl.textContent.includes("點擊開啟控制台")) fail(`completion text still says 點擊開啟控制台: ${statusEl.textContent}`);
  console.log("PASS: content.js progress routed to HUD status line (no fallback badge, no clickable-console wording)");
})().catch((e) => fail(e.stack || String(e)));
