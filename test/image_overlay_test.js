// jsdom test for extension/content-image.js (image-mode overlays).
// Uses a mocked window.fetch (standalone flow — no chrome.*): verifies
// overlay count + positioning formula, hide/show toggle + press-hold peek, scroll-clears-all,
// failed-response error badge (sticky), and coexistence with content.js.
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const imageJs = fs.readFileSync(
  path.join(__dirname, "..", "extension", "content-image.js"),
  "utf8",
);
const contentJs = fs.readFileSync(
  path.join(__dirname, "..", "extension", "content.js"),
  "utf8",
);

function fail(msg) { console.error("FAIL:", msg); process.exit(1); }

function makeDom() {
  const html = `<!doctype html><html><body>
    <p>吾輩は猫である。名前はまだ無い。</p>
    <canvas width="800" height="600"></canvas>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  window.Element.prototype.getBoundingClientRect = function () {
    return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 };
  };
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    get() { return this.textContent; },
  });
  return dom;
}

const REGIONS = [
  { text: "こんにちは", translation: "你好", bbox: [100, 200, 300, 100] },
  { text: "ありがとう", translation: "謝謝", bbox: [500, 0, 250, 50] },
  { text: "さようなら", translation: "再見", bbox: [0, 900, 1000, 100] },
];

async function waitDone(window) {
  for (let i = 0; i < 40; i++) {
    if (window.__cliImgDone) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  fail("content-image.js did not finish (no __cliImgDone)");
}

(async () => {
  // ---- Scenario 1: regions rendered with the contract positioning formula ----
  const dom = makeDom();
  const { window } = dom;
  const fetchCalls = [];
  window.fetch = async (url, opts) => {
    fetchCalls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ regions: REGIONS, cache_hit: false, latency_ms: 1, failed: false }) };
  };

  window.eval(imageJs);
  await waitDone(window);

  if (!fetchCalls.length) fail("no fetch issued in standalone mode");
  if (!String(fetchCalls[0].url).endsWith("/translate-image")) fail(`wrong endpoint: ${fetchCalls[0].url}`);
  const body = fetchCalls[0].body;
  if (body.media_type !== "image/png") fail("media_type field wrong/missing");
  if (typeof body.image_b64 !== "string") fail("image_b64 field missing");
  if (body.target !== "zh-TW") fail("target field wrong/missing");

  const overlays = [...window.document.querySelectorAll(".cli-img-overlay")];
  if (overlays.length !== REGIONS.length) fail(`rendered ${overlays.length} overlays, expected ${REGIONS.length}`);

  const iw = window.innerWidth;
  const ih = window.innerHeight;
  REGIONS.forEach((region, i) => {
    const [x, y, w, h] = region.bbox;
    const el = overlays[i];
    const exp = {
      left: `${(x / 1000) * iw}px`,
      top: `${(y / 1000) * ih}px`,
      width: `${(w / 1000) * iw}px`,
      height: `${(h / 1000) * ih}px`,
    };
    if (el.style.position !== "fixed") fail(`overlay ${i}: not position:fixed`);
    if (el.style.left !== exp.left) fail(`overlay ${i}: left ${el.style.left}, expected ${exp.left}`);
    if (el.style.top !== exp.top) fail(`overlay ${i}: top ${el.style.top}, expected ${exp.top}`);
    if (el.style.width !== exp.width) fail(`overlay ${i}: width ${el.style.width}, expected ${exp.width}`);
    if (el.style.height !== exp.height) fail(`overlay ${i}: height ${el.style.height}, expected ${exp.height} (box must be FIXED, no min-height grow)`);
    if (el.style.minHeight) fail(`overlay ${i}: min-height must be gone (fixed box)`);
    if (el.textContent !== region.translation) fail(`overlay ${i}: text ${el.textContent}`);
    if (el.title !== region.text) fail(`overlay ${i}: hover title should be the original text`);
    if (el.style.overflow !== "hidden") fail(`overlay ${i}: overflow must be hidden`);
    const fontPx = parseInt(el.style.fontSize, 10);
    if (!(fontPx >= 9 && fontPx <= 28)) fail(`overlay ${i}: font-size ${el.style.fontSize} outside 9-28px range`);
  });
  const badge = window.document.getElementById("cli-img-badge");
  if (!badge) fail("no badge after completion");
  if (!badge.textContent.includes(`${REGIONS.length} 塊`)) fail(`badge text wrong: ${badge.textContent}`);
  console.log(`PASS: ${REGIONS.length} overlays rendered, positioning formula + title/text + font clamp OK`);

  // ---- Scenario 2: 全部顯示/隱藏 toggle + press-and-hold peek ----
  // HUD button hook: hide keeps every overlay in the DOM, only hides it.
  const hidden1 = window.__cliImgToggleHidden();
  if (hidden1 !== true) fail("toggle should report hidden=true");
  if (window.document.querySelectorAll(".cli-img-overlay").length !== REGIONS.length)
    fail("hide must keep overlays in the DOM (visibility only, not removal)");
  if (overlays.some((el) => el.style.visibility !== "hidden")) fail("toggle-hide left an overlay visible");
  const hidden2 = window.__cliImgToggleHidden();
  if (hidden2 !== false) fail("second toggle should report hidden=false");
  if (overlays.some((el) => el.style.visibility !== "visible")) fail("toggle-show left an overlay hidden");
  console.log("PASS: HUD toggle hides/shows all overlays without removing them");

  // press-and-hold: mousedown peeks (hides all), mouseup restores.
  window.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
  if (overlays.some((el) => el.style.visibility !== "hidden")) fail("mousedown did not peek (hide) overlays");
  window.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
  if (overlays.some((el) => el.style.visibility !== "visible")) fail("mouseup did not restore overlays");
  // peek respects an active hide toggle: releasing must stay hidden.
  window.__cliImgSetHidden(true);
  window.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
  window.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
  if (overlays.some((el) => el.style.visibility !== "hidden")) fail("release must stay hidden while hide toggle is on");
  window.__cliImgSetHidden(false);
  console.log("PASS: press-and-hold peeks the original; release honors the hide toggle");

  // ---- Scenario 3: scroll clears all overlays + badge ----
  window.dispatchEvent(new window.Event("scroll"));
  if (window.document.querySelectorAll(".cli-img-overlay").length !== 0) fail("scroll did not clear overlays");
  if (window.document.getElementById("cli-img-badge")) fail("scroll did not clear badge");
  if (window.__cliTranslateImageActive) fail("scroll did not reset active flag (so the next run starts a fresh translate)");
  console.log("PASS: scroll clears all overlays + badge and resets state");

  // ---- Scenario 4: coexistence with content.js on the same page ----
  const dom2 = makeDom();
  const window2 = dom2.window;
  window2.__cliTranslateMockTransport = async (texts) => texts.map((t) => `譯:${t}`);
  window2.fetch = async () => ({
    ok: true, json: async () => ({ regions: REGIONS, cache_hit: false, latency_ms: 1, failed: false }),
  });

  window2.eval(contentJs); // DOM text translation first
  await new Promise((r) => setTimeout(r, 50));
  if (!window2.__cliTranslateDone) fail("coexistence: content.js did not finish");
  const domResults = window2.document.querySelectorAll(".cli-translate-result").length;
  if (!domResults) fail("coexistence: content.js rendered nothing");

  window2.__cliImgDone = false;
  window2.eval(imageJs); // then image overlays on the same page
  await waitDone(window2);
  if (window2.document.querySelectorAll(".cli-img-overlay").length !== REGIONS.length) fail("coexistence: overlays not rendered");
  if (window2.document.querySelectorAll(".cli-translate-result").length !== domResults) fail("coexistence: image mode disturbed content.js results");
  if (!window2.document.getElementById("cli-img-badge")) fail("coexistence: image badge missing");

  // re-running image mode (e.g. after a page flip) RE-TRANSLATES the current
  // screen — it clears the previous overlays and renders fresh, and must still
  // leave content.js's DOM work untouched.
  window2.__cliImgDone = false;
  window2.eval(imageJs);
  await waitDone(window2);
  if (window2.document.querySelectorAll(".cli-img-overlay").length !== REGIONS.length) fail("coexistence: re-run did not re-render image overlays");
  if (window2.document.querySelectorAll(".cli-translate-result").length !== domResults) fail("coexistence: image re-run removed content.js results");
  if (!window2.__cliTranslateActive) fail("coexistence: image re-run clobbered content.js's active flag");
  console.log("PASS: content.js + content-image.js coexist; image re-run re-translates without disturbing content.js");

  // ---- Scenario 5: failed response shows sticky error badge, no overlays ----
  const dom3 = makeDom();
  const window3 = dom3.window;
  window3.fetch = async () => ({
    ok: true, json: async () => ({ regions: [], failed: true, error: "claude quota exceeded" }),
  });
  window3.eval(imageJs);
  await waitDone(window3);
  if (window3.document.querySelectorAll(".cli-img-overlay").length !== 0) fail("failed response rendered overlays");
  const badge3 = window3.document.getElementById("cli-img-badge");
  if (!badge3) fail("failed response: no badge");
  if (!badge3.textContent.includes("失敗")) fail(`failed response: badge missing 失敗: ${badge3.textContent}`);
  if (!badge3.textContent.includes("claude quota exceeded")) fail(`failed response: badge missing error text: ${badge3.textContent}`);
  await new Promise((r) => setTimeout(r, 150));
  if (!window3.document.getElementById("cli-img-badge")) fail("failed badge auto-dismissed (must stay)");
  console.log("PASS: failed response -> sticky error badge, no overlays");

  // ---- Scenario 6: pure coordinate math (window.__cliImgMath) ----
  const math = window.__cliImgMath; // exposed by the scenario-1 eval
  if (!math) fail("window.__cliImgMath not exposed");
  // intersectRect: partially offscreen (left/bottom overflow)
  const i1 = math.intersectRect({ left: -100, top: 500, right: 300, bottom: 900 }, 1024, 768);
  if (i1.left !== 0 || i1.top !== 500 || i1.width !== 300 || i1.height !== 268 || i1.area !== 300 * 268) {
    fail(`intersectRect wrong: ${JSON.stringify(i1)}`);
  }
  // no intersection
  if (math.intersectRect({ left: 2000, top: 0, right: 2100, bottom: 100 }, 1024, 768).area !== 0) {
    fail("intersectRect: offscreen rect should have area 0");
  }
  // measureScale: decoded capture size / viewport, per axis (NOT dpr)
  const s1 = math.measureScale(1280, 1152, 1024, 768);
  if (s1.scaleX !== 1.25 || s1.scaleY !== 1.5) fail(`measureScale wrong: ${JSON.stringify(s1)}`);
  // cropRectFor applies measured per-axis scale to the clamped rect;
  // scaleX != scaleY != dpr simulates Windows 125% system scaling where the
  // capture size doesn't match innerWidth * devicePixelRatio
  const c1 = math.cropRectFor({ left: -100, top: 500, right: 300, bottom: 900 }, 1024, 768, 1.25, 1.5);
  if (c1.sx !== 0 || c1.sy !== 750 || c1.sw !== 375 || c1.sh !== 402) {
    fail(`cropRectFor (anisotropic scale) wrong: ${JSON.stringify(c1)}`);
  }
  // uniform scale 2 (the classic dpr=2 case, now reached via measurement)
  const c2 = math.cropRectFor({ left: -100, top: 500, right: 300, bottom: 900 }, 1024, 768, 2, 2);
  if (c2.sx !== 0 || c2.sy !== 1000 || c2.sw !== 600 || c2.sh !== 536) {
    fail(`cropRectFor (uniform scale) wrong: ${JSON.stringify(c2)}`);
  }
  // wrapperPosFor: image rect + scroll + crop offset
  const p1 = math.wrapperPosFor({ left: 10, top: 20 }, 5, 7, { dx: 3, dy: 4 });
  if (p1.left !== 18 || p1.top !== 31) fail(`wrapperPosFor wrong: ${JSON.stringify(p1)}`);
  // overlayPosFor: bbox/1000 x base size (fixed height)
  const o1 = math.overlayPosFor([100, 200, 300, 400], 500, 800);
  if (o1.left !== 50 || o1.top !== 160 || o1.width !== 150 || o1.height !== 320) {
    fail(`overlayPosFor wrong: ${JSON.stringify(o1)}`);
  }
  console.log("PASS: coordinate math (intersect, measured scale incl. anisotropic 125% case, wrapper pos, overlay pos)");

  // ---- Scenario 7: target detection picks the biggest visible img/canvas ----
  const domT = makeDom();
  const windowT = domT.window;
  windowT.eval(imageJs); // exposes __cliImgMath there; also activates (harmless)
  const docT = windowT.document;
  const small = docT.createElement("img"); // 150x150: below 200x200 threshold
  small.getBoundingClientRect = () => ({ left: 0, top: 0, width: 150, height: 150, right: 150, bottom: 150 });
  const partly = docT.createElement("img"); // 300x400 but mostly offscreen
  partly.getBoundingClientRect = () => ({ left: 900, top: 0, width: 300, height: 400, right: 1200, bottom: 400 });
  const main = docT.createElement("canvas"); // 400x500 fully visible: winner
  main.getBoundingClientRect = () => ({ left: 50, top: 30, width: 400, height: 500, right: 450, bottom: 530 });
  docT.body.append(small, partly, main);
  const picked = windowT.__cliImgMath.findTarget(docT, 1024, 768);
  if (picked !== main) fail("findTarget did not pick the largest-intersection >=200x200 element");
  small.remove(); partly.remove(); main.remove();
  if (windowT.__cliImgMath.findTarget(docT, 1024, 768) !== null) fail("findTarget should return null with no candidates");
  console.log("PASS: target detection (min 200x200, max viewport intersection, null without candidates)");

  // ---- Scenario 8: crop mode — canvas-crop via mock, anchored overlays, ----
  // ---- scroll repositions instead of clearing                            ----
  const dom4 = makeDom();
  const window4 = dom4.window;
  const img4 = window4.document.createElement("img");
  let imgRect = { left: 50, top: 30, width: 400, height: 500, right: 450, bottom: 530 };
  img4.getBoundingClientRect = () => imgRect;
  window4.document.body.appendChild(img4);

  window4.__cliImgTestDataUrl = "data:image/png;base64,FULLFRAME";
  // simulate a capture whose real size does NOT match viewport * dpr
  // (Windows 125% system scaling): 1280x1152 vs 1024x768 viewport
  // -> measured scaleX=1.25, scaleY=1.5 (jsdom dpr is 1: using dpr would fail)
  window4.__cliImgMockCaptureSize = { width: 1280, height: 1152 };
  const cropCalls = [];
  window4.__cliImgMockCrop = (dataUrl, crop) => {
    cropCalls.push({ dataUrl, crop });
    return "CROPPED_B64";
  };
  const posted = [];
  window4.fetch = async (url, opts) => {
    posted.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ regions: REGIONS, cache_hit: false, latency_ms: 1, failed: false }) };
  };

  window4.eval(imageJs);
  await waitDone(window4);

  // crop request: clamped image rect x MEASURED scale (1.25, 1.5) — not dpr
  if (cropCalls.length !== 1) fail(`expected 1 crop call, got ${cropCalls.length}`);
  if (cropCalls[0].dataUrl !== "data:image/png;base64,FULLFRAME") fail("crop did not receive the captured frame");
  const cc = cropCalls[0].crop;
  if (cc.sx !== 50 * 1.25 || cc.sy !== 30 * 1.5 || cc.sw !== 400 * 1.25 || cc.sh !== 500 * 1.5) {
    fail(`crop rect not using measured scale: ${JSON.stringify(cc)}`);
  }
  if (posted[0].image_b64 !== "CROPPED_B64") fail("POST body did not carry the cropped image");

  // anchored wrapper under <body>, positioned at image rect + scroll
  const wrapper = window4.document.getElementById("cli-img-wrapper");
  if (!wrapper) fail("crop mode: no anchored wrapper");
  if (wrapper.parentElement !== window4.document.body) fail("wrapper not under <body>");
  if (wrapper.style.position !== "absolute") fail("wrapper not position:absolute");
  if (wrapper.style.left !== "50px" || wrapper.style.top !== "30px") {
    fail(`wrapper position wrong: ${wrapper.style.left},${wrapper.style.top}`);
  }
  if (wrapper.style.width !== "400px" || wrapper.style.height !== "500px") fail("wrapper size wrong");

  // overlays inside the wrapper, absolute, sized against the CROP (400x500)
  const anchored = [...wrapper.querySelectorAll(".cli-img-overlay")];
  if (anchored.length !== REGIONS.length) fail(`crop mode rendered ${anchored.length} overlays`);
  const a0 = anchored[0]; // bbox [100,200,300,100] -> 40,100,120,50 within 400x500
  if (a0.style.position !== "absolute") fail("anchored overlay not absolute");
  if (a0.style.left !== "40px" || a0.style.top !== "100px" || a0.style.width !== "120px" || a0.style.height !== "50px") {
    fail(`anchored overlay geometry wrong: ${a0.style.left},${a0.style.top},${a0.style.width},${a0.style.height}`);
  }

  // scroll: repositions (image moved up 100px), overlays survive
  imgRect = { ...imgRect, top: -70, bottom: 430 };
  window4.dispatchEvent(new window4.Event("scroll"));
  await new Promise((r) => setTimeout(r, 80)); // let the rAF-throttled reposition run
  if (window4.document.querySelectorAll(".cli-img-overlay").length !== REGIONS.length) {
    fail("crop mode: scroll cleared overlays (should reposition)");
  }
  if (wrapper.style.top !== "-70px") fail(`crop mode: wrapper not repositioned on scroll: top=${wrapper.style.top}`);
  if (wrapper.style.left !== "50px") fail("crop mode: wrapper left drifted");

  // main image removed -> next scroll clears everything
  img4.remove();
  window4.dispatchEvent(new window4.Event("scroll"));
  await new Promise((r) => setTimeout(r, 80));
  if (window4.document.querySelectorAll(".cli-img-overlay").length !== 0) fail("overlays not cleared after target removal");
  if (window4.document.getElementById("cli-img-wrapper")) fail("wrapper not cleared after target removal");
  if (window4.__cliTranslateImageActive) fail("active flag not reset after target removal");
  console.log("PASS: crop mode — mock canvas crop rect, cropped b64 POSTed, anchored wrapper, scroll repositions, target removal clears");

  // ---- Scenario 9: contentBounds pure function (synthetic RGBA data) ----
  function makeImageData(W, H, bg, rect, fg) {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inRect = rect && x >= rect.x0 && x < rect.x1 && y >= rect.y0 && y < rect.y1;
        const c = inRect ? fg : bg;
        const i = (y * W + x) * 4;
        data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
      }
    }
    return { width: W, height: H, data };
  }
  const contentBounds = math.contentBounds;
  if (!contentBounds) fail("contentBounds not exposed on __cliImgMath");

  // case 1: black margins, centered white content 100..300 in 400x400
  // (step=4 sampling + one-step margin -> expected {96,96,208,208})
  const cbBlack = contentBounds(makeImageData(400, 400, [0, 0, 0], { x0: 100, x1: 300, y0: 100, y1: 300 }, [255, 255, 255]));
  if (cbBlack.left !== 96 || cbBlack.top !== 96 || cbBlack.width !== 208 || cbBlack.height !== 208) {
    fail(`contentBounds black-margin wrong: ${JSON.stringify(cbBlack)}`);
  }
  // case 2: white margins, dark content — same geometry
  const cbWhite = contentBounds(makeImageData(400, 400, [255, 255, 255], { x0: 100, x1: 300, y0: 100, y1: 300 }, [20, 20, 20]));
  if (cbWhite.left !== 96 || cbWhite.top !== 96 || cbWhite.width !== 208 || cbWhite.height !== 208) {
    fail(`contentBounds white-margin wrong: ${JSON.stringify(cbWhite)}`);
  }
  // case 3: no margins (content fills the frame -> corners ARE content -> full)
  const cbFull = contentBounds(makeImageData(400, 400, [255, 255, 255], { x0: 0, x1: 400, y0: 0, y1: 400 }, [20, 20, 20]));
  if (cbFull.left !== 0 || cbFull.top !== 0 || cbFull.width !== 400 || cbFull.height !== 400) {
    fail(`contentBounds no-margin should return full: ${JSON.stringify(cbFull)}`);
  }
  // case 4: fully uniform -> full
  const cbUniform = contentBounds(makeImageData(400, 400, [128, 128, 128], null, null));
  if (cbUniform.left !== 0 || cbUniform.top !== 0 || cbUniform.width !== 400 || cbUniform.height !== 400) {
    fail(`contentBounds uniform should return full: ${JSON.stringify(cbUniform)}`);
  }
  // case 5: single stray pixel outside content is noise (minRun guard)
  const noisy = makeImageData(400, 400, [0, 0, 0], { x0: 100, x1: 300, y0: 100, y1: 300 }, [255, 255, 255]);
  const strayI = (8 * 400 + 8) * 4; // sampled position (8,8), isolated
  noisy.data[strayI] = 255; noisy.data[strayI + 1] = 255; noisy.data[strayI + 2] = 255;
  const cbNoisy = contentBounds(noisy);
  if (cbNoisy.left !== 96 || cbNoisy.top !== 96 || cbNoisy.width !== 208 || cbNoisy.height !== 208) {
    fail(`contentBounds stray pixel extended bounds: ${JSON.stringify(cbNoisy)}`);
  }
  console.log("PASS: contentBounds (black margins, white margins, no margins, uniform, noise guard)");

  // ---- Scenario 10: trim offset joins the anchored positioning chain ----
  const dom5 = makeDom();
  const window5 = dom5.window;
  const img5 = window5.document.createElement("img");
  img5.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400 });
  window5.document.body.appendChild(img5);

  window5.__cliImgTestDataUrl = "data:image/png;base64,FULLFRAME";
  // scale 1 (no mockCaptureSize); decoded crop pixels: black margins around
  // content 100..300 -> contentBounds {96,96,208,208}, area 27% < 92% -> trim
  window5.__cliImgMockImageData = makeImageData(400, 400, [0, 0, 0], { x0: 100, x1: 300, y0: 100, y1: 300 }, [255, 255, 255]);
  window5.__cliImgMockCrop = () => "CROPPED_B64";
  const trimCalls = [];
  window5.__cliImgMockTrim = (b64, cb) => {
    trimCalls.push({ b64, cb });
    return "TRIMMED_B64";
  };
  const posted5 = [];
  window5.fetch = async (url, opts) => {
    posted5.push(JSON.parse(opts.body));
    return {
      ok: true,
      json: async () => ({ regions: [{ text: "あ", translation: "啊", bbox: [500, 500, 250, 250] }], cache_hit: false, latency_ms: 1, failed: false }),
    };
  };

  window5.eval(imageJs);
  await waitDone(window5);

  if (trimCalls.length !== 1) fail(`expected 1 trim call, got ${trimCalls.length}`);
  const tcb = trimCalls[0].cb;
  if (tcb.left !== 96 || tcb.top !== 96 || tcb.width !== 208 || tcb.height !== 208) {
    fail(`trim received wrong content bounds: ${JSON.stringify(tcb)}`);
  }
  if (posted5[0].image_b64 !== "TRIMMED_B64") fail("POST body did not carry the TRIMMED image");

  // wrapper = image pos (0,0) + clamp offset (0,0) + TRIM offset (96,96), size = trimmed 208x208
  const wrapper5 = window5.document.getElementById("cli-img-wrapper");
  if (!wrapper5) fail("trim chain: no wrapper");
  if (wrapper5.style.left !== "96px" || wrapper5.style.top !== "96px") {
    fail(`trim offset not in wrapper position: ${wrapper5.style.left},${wrapper5.style.top}`);
  }
  if (wrapper5.style.width !== "208px" || wrapper5.style.height !== "208px") {
    fail(`trimmed size not applied to wrapper: ${wrapper5.style.width}x${wrapper5.style.height}`);
  }
  // overlay bbox [500,500,250,250] against trimmed 208x208 -> 104,104,52,52
  const ov5 = wrapper5.querySelector(".cli-img-overlay");
  if (!ov5) fail("trim chain: no overlay");
  if (ov5.style.left !== "104px" || ov5.style.top !== "104px" || ov5.style.width !== "52px" || ov5.style.height !== "52px") {
    fail(`overlay not positioned against trimmed base: ${ov5.style.left},${ov5.style.top},${ov5.style.width},${ov5.style.height}`);
  }
  console.log("PASS: trim chain (crop mode) — mock trim cb, trimmed b64 POSTed, wrapper carries trim offset, overlays use trimmed base");

  // ---- Scenario 11: frame mode also trims; fixed overlays add the offset ----
  const dom6 = makeDom(); // only small elements: no target -> frame mode
  const window6 = dom6.window;
  window6.__cliImgTestDataUrl = "data:image/png;base64,FULLFRAME";
  // viewport-sized (1024x768) decoded frame, content 200..600 both axes
  // -> contentBounds {196,196,408,408} (step margins), well under 92%
  window6.__cliImgMockImageData = makeImageData(1024, 768, [255, 255, 255], { x0: 200, x1: 600, y0: 200, y1: 600 }, [10, 10, 10]);
  window6.__cliImgMockCrop = () => "FRAME_B64";
  window6.__cliImgMockTrim = () => "FRAME_TRIMMED_B64";
  const posted6 = [];
  window6.fetch = async (url, opts) => {
    posted6.push(JSON.parse(opts.body));
    return {
      ok: true,
      json: async () => ({ regions: [{ text: "い", translation: "咿", bbox: [0, 0, 1000, 1000] }], cache_hit: false, latency_ms: 1, failed: false }),
    };
  };

  window6.eval(imageJs);
  await waitDone(window6);

  if (posted6[0].image_b64 !== "FRAME_TRIMMED_B64") fail("frame mode: trimmed frame not POSTed");
  if (window6.document.getElementById("cli-img-wrapper")) fail("frame mode must not create an anchored wrapper");
  const ov6 = window6.document.querySelector(".cli-img-overlay");
  if (!ov6) fail("frame mode trim: no overlay");
  if (ov6.style.position !== "fixed") fail("frame mode overlay must stay position:fixed");
  // full-image bbox lands exactly on the trimmed content box: 196,196,408x408
  if (ov6.style.left !== "196px" || ov6.style.top !== "196px" || ov6.style.width !== "408px" || ov6.style.height !== "408px") {
    fail(`frame mode overlay missing trim offset: ${ov6.style.left},${ov6.style.top},${ov6.style.width},${ov6.style.height}`);
  }
  // frame mode invariant: scroll still clears
  window6.dispatchEvent(new window6.Event("scroll"));
  if (window6.document.querySelectorAll(".cli-img-overlay").length !== 0) fail("frame mode with trim: scroll did not clear");
  console.log("PASS: frame mode trim — trimmed frame POSTed, fixed overlays offset by trim, scroll still clears");

  // ---- Scenario 12: fit-to-box font sizing ----
  // Approach (reported): the size decision is a pure function fitFontSize
  // (binary search over a fits(px) predicate) tested directly; the in-DOM
  // measurement path is exercised by mocking scrollWidth/clientWidth &
  // scrollHeight/clientHeight prototype getters so jsdom "layout" depends on
  // the current font-size, letting the real render loop converge.
  const fitFontSize = math.fitFontSize;
  if (!fitFontSize) fail("fitFontSize not exposed on __cliImgMath");
  if (fitFontSize((px) => px <= 28, 28, 9) !== 28) fail("fitFontSize: everything fits should give max (28)");
  if (fitFontSize((px) => px <= 13, 28, 9) !== 13) fail("fitFontSize: boundary 13 wrong");
  if (fitFontSize((px) => px <= 20, 28, 9) !== 20) fail("fitFontSize: boundary 20 wrong");
  if (fitFontSize((px) => px <= 9, 28, 9) !== 9) fail("fitFontSize: only min fits should give 9");
  if (fitFontSize(() => false, 28, 9) !== 9) fail("fitFontSize: nothing fits should floor at 9 (clip + title fallback)");

  // in-DOM fit: fake layout — text width = len * fontSize, height = 1.15 * fontSize
  const dom7 = makeDom();
  const window7 = dom7.window;
  Object.defineProperty(window7.HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get() { return this.textContent.length * (parseInt(this.style.fontSize, 10) || 16); },
  });
  Object.defineProperty(window7.HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get() { return parseInt(this.style.width, 10) || 0; },
  });
  Object.defineProperty(window7.HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get() { return Math.round(1.15 * (parseInt(this.style.fontSize, 10) || 16)); },
  });
  Object.defineProperty(window7.HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() { return parseInt(this.style.height, 10) || 0; },
  });
  window7.fetch = async () => ({
    ok: true,
    json: async () => ({
      regions: [
        // width 1024*1000/1000=1024px, 10 chars: 10*fs<=1024 -> fs<=102 -> capped 28
        { text: "短", translation: "十個字剛好放得下喔", bbox: [0, 0, 1000, 200] },
        // 100 chars: 100*fs<=1024 -> fs<=10.24 -> 10
        { text: "長", translation: "字".repeat(100), bbox: [0, 300, 1000, 200] },
        // 2000 chars: never fits even at 9 -> 9, clipped, title carries original
        { text: "超長", translation: "字".repeat(2000), bbox: [0, 600, 1000, 200] },
      ],
      cache_hit: false, latency_ms: 1, failed: false,
    }),
  });
  window7.eval(imageJs);
  await waitDone(window7);
  const fitOverlays = [...window7.document.querySelectorAll(".cli-img-overlay")];
  if (fitOverlays.length !== 3) fail(`fit scenario rendered ${fitOverlays.length} overlays`);
  if (fitOverlays[0].style.fontSize !== "28px") fail(`short text should get max 28px, got ${fitOverlays[0].style.fontSize}`);
  if (fitOverlays[1].style.fontSize !== "10px") fail(`100-char text should converge to 10px, got ${fitOverlays[1].style.fontSize}`);
  if (fitOverlays[2].style.fontSize !== "9px") fail(`overlong text should floor at 9px, got ${fitOverlays[2].style.fontSize}`);
  if (fitOverlays[2].style.overflow !== "hidden") fail("overlong overlay must clip (overflow:hidden)");
  if (fitOverlays[2].title !== "超長") fail("clipped overlay must keep the original in title");
  for (const el of fitOverlays) {
    if (el.style.minHeight) fail("fit overlays must not carry min-height");
    if (el.style.lineHeight !== "1.15") fail(`line-height should be 1.15, got ${el.style.lineHeight}`);
    if (el.style.wordBreak !== "break-all") fail("word-break:break-all missing (CJK wrapping)");
  }
  console.log("PASS: fit-to-box — pure fitFontSize boundaries + in-DOM convergence (28/10/9px), clip + title fallback, tight line-height, break-all");
})().catch((e) => fail(e.stack || String(e)));
