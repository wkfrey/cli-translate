// CLI Translate — image mode content script (canvas readers / manga scans).
// Injected by background when the HUD's 翻譯畫面 button is used. Fully
// independent of content.js: cli-img- namespace, own state — both scripts
// can coexist on the same page.
//
// Capture pipeline (chrome flow):
//   background captureVisibleTab (full visible frame, dataURL)
//     -> {type:"cli-img-crop", dataUrl} to this script
//     -> target detection: largest <img>/<canvas> intersecting the viewport
//        with CSS size >= 200x200 -> CROP mode (canvas-crop the main image,
//        overlays anchored to the image element, scroll repositions them);
//        no target -> FRAME mode (send full frame, position:fixed overlays,
//        scroll clears them — the old behaviour)
//     -> respond {image_b64} -> background POSTs /translate-image
//     -> {type:"cli-img-render", regions, failed, error} -> overlays
// Standalone flow (no chrome.runtime — jsdom / manual pages): same detection
// + render path, fetches the server itself; page may mock window.fetch,
// provide window.__cliImgTestDataUrl / __cliImgTestImageB64, and inject
// window.__cliImgMockCrop to stub the canvas crop.
(() => {
  "use strict";

  const DEFAULT_TARGET = "zh-TW";
  const DEFAULT_SERVER = "http://127.0.0.1:8791";
  const OVERLAY_CLASS = "cli-img-overlay";
  const WRAPPER_ID = "cli-img-wrapper";
  const BADGE_ID = "cli-img-badge";
  const MIN_TARGET_CSS = 200; // px, both dimensions
  const TRIM_OPTS = { tolerance: 12, step: 4, minRun: 3 };
  const TRIM_AREA_RATIO = 0.92; // second-crop only if content < 92% of the crop area
  const FONT_MAX = 28; // fit-to-box font search range (px)
  const FONT_MIN = 9;

  const hasChrome = () => typeof chrome !== "undefined" && !!chrome;

  // ---- shared mutable state (survives re-injection; listeners are ----
  // ---- registered once and must see the latest run's data)         ----
  const state = (window.__cliImgState = window.__cliImgState || {
    anchored: false, // crop mode: overlays anchored to `target`
    target: null, // the main <img>/<canvas> element (crop mode)
    offset: { dx: 0, dy: 0 }, // crop origin relative to the target's rect (CSS px)
    cropW: 0, // cropped area display size (CSS px) — bbox denominator
    cropH: 0,
    hidden: false, // HUD toggle: overlays kept but hidden (全部顯示/隱藏)
    peeking: false, // transient: mouse held down -> peek the original underneath
  });

  // ---- pure coordinate math (exposed for direct jsdom assertions) ----
  function intersectRect(rect, vw, vh) {
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, vw);
    const bottom = Math.min(rect.bottom, vh);
    const width = Math.max(0, right - left);
    const height = Math.max(0, bottom - top);
    return { left, top, width, height, area: width * height };
  }

  // Per-axis scale measured from the DECODED capture (capture px / CSS px).
  // Never assume devicePixelRatio: Windows system scaling (125%/150%) can
  // make the real capture size differ from innerWidth*dpr.
  function measureScale(capW, capH, vw, vh) {
    return { scaleX: capW / vw, scaleY: capH / vh };
  }

  function cropRectFor(rect, vw, vh, scaleX, scaleY) {
    const i = intersectRect(rect, vw, vh);
    return { sx: i.left * scaleX, sy: i.top * scaleY, sw: i.width * scaleX, sh: i.height * scaleY };
  }

  function wrapperPosFor(imgRect, scrollX, scrollY, offset) {
    return {
      left: imgRect.left + scrollX + offset.dx,
      top: imgRect.top + scrollY + offset.dy,
    };
  }

  function overlayPosFor(bbox, baseW, baseH) {
    const [x, y, w, h] = bbox;
    return {
      left: (x / 1000) * baseW,
      top: (y / 1000) * baseH,
      width: (w / 1000) * baseW,
      height: (h / 1000) * baseH, // fixed box height — text fits INTO it, never grows it
    };
  }

  // Largest integer font size in [min, max] that satisfies `fits` (binary
  // search; assumes fits() is monotonic in size). Nothing fits -> min: the
  // overlay is overflow:hidden and its title carries the full text.
  function fitFontSize(fits, max, min) {
    let best = min;
    let lo = min;
    let hi = max;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fits(mid)) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  function findTarget(doc, vw, vh) {
    let best = null;
    let bestArea = 0;
    for (const el of doc.querySelectorAll("img, canvas")) {
      const r = el.getBoundingClientRect();
      if (r.width < MIN_TARGET_CSS || r.height < MIN_TARGET_CSS) continue;
      const i = intersectRect(r, vw, vh);
      if (i.area > bestArea) {
        bestArea = i.area;
        best = el;
      }
    }
    return bestArea > 0 ? best : null;
  }

  // Content-range detection over raw RGBA pixels (bookwalker-style pages:
  // the book page is centered in the canvas with large uniform black/white
  // margins — sending those margins compresses the model's coordinates into
  // the middle band). Background colour = per-channel median of the four
  // corner pixels; scanning walks inward from each edge (sampled every
  // `step` px) and a row/column counts as content only when it has `minRun`
  // CONSECUTIVE samples differing from the background by more than
  // `tolerance` per channel (noise guard). Returns the content bbox expanded
  // by one `step` margin, or the full image when nothing stands out.
  function contentBounds(imageData, opts) {
    const o = opts || {};
    const tol = o.tolerance !== undefined ? o.tolerance : TRIM_OPTS.tolerance;
    const step = o.step !== undefined ? o.step : TRIM_OPTS.step;
    const minRun = o.minRun !== undefined ? o.minRun : TRIM_OPTS.minRun;
    const W = imageData.width;
    const H = imageData.height;
    const data = imageData.data;
    const full = { left: 0, top: 0, width: W, height: H };
    if (!W || !H) return full;

    const px = (x, y) => {
      const i = (y * W + x) * 4;
      return [data[i], data[i + 1], data[i + 2]];
    };
    const median4 = (a, b, c, d) => {
      const s = [a, b, c, d].sort((m, n) => m - n);
      return (s[1] + s[2]) / 2;
    };
    const corners = [px(0, 0), px(W - 1, 0), px(0, H - 1), px(W - 1, H - 1)];
    const bg = [0, 1, 2].map((ch) => median4(corners[0][ch], corners[1][ch], corners[2][ch], corners[3][ch]));
    const differs = (p) =>
      Math.abs(p[0] - bg[0]) > tol || Math.abs(p[1] - bg[1]) > tol || Math.abs(p[2] - bg[2]) > tol;
    const rowHasContent = (y) => {
      let run = 0;
      for (let x = 0; x < W; x += step) {
        if (differs(px(x, y))) {
          if (++run >= minRun) return true;
        } else run = 0;
      }
      return false;
    };
    const colHasContent = (x) => {
      let run = 0;
      for (let y = 0; y < H; y += step) {
        if (differs(px(x, y))) {
          if (++run >= minRun) return true;
        } else run = 0;
      }
      return false;
    };

    let top = -1;
    for (let y = 0; y < H; y += step) if (rowHasContent(y)) { top = y; break; }
    if (top === -1) return full; // uniform image: nothing to trim to
    let bottom = -1;
    for (let y = H - 1; y >= 0; y -= step) if (rowHasContent(y)) { bottom = y; break; }
    let left = -1;
    for (let x = 0; x < W; x += step) if (colHasContent(x)) { left = x; break; }
    let right = -1;
    for (let x = W - 1; x >= 0; x -= step) if (colHasContent(x)) { right = x; break; }
    if (bottom === -1 || left === -1 || right === -1) return full;

    const l = Math.max(0, left - step);
    const t = Math.max(0, top - step);
    const r = Math.min(W, right + step + 1);
    const b = Math.min(H, bottom + step + 1);
    return { left: l, top: t, width: r - l, height: b - t };
  }

  // Decide whether the detected content range justifies a second crop.
  // Returns null (keep as-is) or { cb (capture px), trim (CSS px) }.
  function trimFor(imageData, scaleX, scaleY) {
    const cb = contentBounds(imageData, TRIM_OPTS);
    if (cb.width * cb.height >= TRIM_AREA_RATIO * imageData.width * imageData.height) return null;
    return {
      cb,
      trim: { dx: cb.left / scaleX, dy: cb.top / scaleY, w: cb.width / scaleX, h: cb.height / scaleY },
    };
  }

  window.__cliImgMath = { intersectRect, measureScale, cropRectFor, wrapperPosFor, overlayPosFor, findTarget, contentBounds, fitFontSize };

  function clearAll() {
    document.querySelectorAll("." + OVERLAY_CLASS).forEach((n) => n.remove());
    document.getElementById(WRAPPER_ID)?.remove();
    document.getElementById(BADGE_ID)?.remove();
    if (typeof window.__cliHudStatus === "function") window.__cliHudStatus(null);
    state.anchored = false;
    state.target = null;
    state.hidden = false; // a fresh translate starts fully visible
    state.peeking = false;
    window.__cliTranslateImageActive = false;
  }

  // ---- overlay visibility: HUD 全部顯示/隱藏 (state.hidden) + press-and-hold ----
  // ---- peek (state.peeking). Effective hidden = hidden || peeking. Applied  ----
  // ---- with `visibility` so layout/anchoring is untouched and hidden        ----
  // ---- overlays also stop capturing the pointer (mouseup lands on the page).----
  function applyOverlayVisibility() {
    const hide = state.hidden || state.peeking;
    document
      .querySelectorAll("." + OVERLAY_CLASS)
      .forEach((n) => { n.style.visibility = hide ? "hidden" : "visible"; });
  }
  // Exposed for the HUD (same isolated world / shared window) and for tests.
  window.__cliImgSetHidden = (h) => { state.hidden = !!h; applyOverlayVisibility(); return state.hidden; };
  window.__cliImgToggleHidden = () => { state.hidden = !state.hidden; applyOverlayVisibility(); return state.hidden; };
  window.__cliImgApplyVisibility = applyOverlayVisibility;

  // ---- each run (re)translates the CURRENT screen: drop any overlays left ----
  // ---- from a previous screen (e.g. a canvas-reader page flip, which does  ----
  // ---- not reload the page), then start fresh. There is no removal-by-     ----
  // ---- retrigger anymore — use the HUD 隱藏泡泡 button to hide overlays.    ----
  clearAll();
  window.__cliTranslateImageActive = true;

  // ---- badge (HUD status line when present; fallback floating badge) ----
  function badge(text, isError) {
    if (typeof window.__cliHudStatus === "function") {
      window.__cliHudStatus(text, { error: !!isError });
      return;
    }
    let b = document.getElementById(BADGE_ID);
    if (!b) {
      b = document.createElement("div");
      b.id = BADGE_ID;
      b.style.cssText =
        "position:fixed;right:12px;bottom:44px;z-index:2147483647;background:#188038;" +
        "color:#fff;font:12px/1.6 sans-serif;padding:4px 10px;border-radius:6px;opacity:.9;";
      document.documentElement.appendChild(b);
    }
    if (text === null) {
      b.remove();
      return;
    }
    b.style.background = isError ? "#c5221f" : "#188038";
    b.textContent = text;
  }

  // ---- canvas crop (mockable: jsdom cannot decode images) ----
  // Decode the capture, MEASURE its real scale against the viewport, then
  // crop. The scale must come from the decoded bitmap (capture px / CSS px),
  // NOT from devicePixelRatio — Windows system scaling breaks that
  // assumption. Mock path (jsdom cannot decode): the test provides
  // window.__cliImgMockCaptureSize as the "decoded" size (defaults to the
  // viewport, i.e. scale 1) and __cliImgMockCrop receives the computed crop.
  // Resolves { image_b64, trim } where trim = { dx, dy, w, h } in CSS px
  // relative to the crop origin: after the element crop, the pixels are
  // scanned (contentBounds) and uniform margins are cut away with a second
  // crop when the content is < TRIM_AREA_RATIO of the area; the trim offset
  // must be added back into the overlay positioning chain by the caller.
  // Mock path extras: window.__cliImgMockImageData plays the decoded crop's
  // pixels, window.__cliImgMockTrim(b64, cb) plays the second crop.
  function cropCapture(dataUrl, rect, vw, vh) {
    if (window.__cliImgMockCrop) {
      const size = window.__cliImgMockCaptureSize || { width: vw, height: vh };
      const { scaleX, scaleY } = measureScale(size.width, size.height, vw, vh);
      const crop = cropRectFor(rect, vw, vh, scaleX, scaleY);
      return Promise.resolve(window.__cliImgMockCrop(dataUrl, crop)).then(async (b64) => {
        let trim = { dx: 0, dy: 0, w: crop.sw / scaleX, h: crop.sh / scaleY };
        if (window.__cliImgMockImageData) {
          const t = trimFor(window.__cliImgMockImageData, scaleX, scaleY);
          if (t) {
            trim = t.trim;
            if (window.__cliImgMockTrim) b64 = await window.__cliImgMockTrim(b64, t.cb);
          }
        }
        return { image_b64: b64, trim };
      });
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const capW = img.naturalWidth || img.width;
          const capH = img.naturalHeight || img.height;
          const { scaleX, scaleY } = measureScale(capW, capH, vw, vh);
          const crop = cropRectFor(rect, vw, vh, scaleX, scaleY);
          const c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(crop.sw));
          c.height = Math.max(1, Math.round(crop.sh));
          const ctx = c.getContext("2d");
          ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, c.width, c.height);
          // dataURL source is same-origin: no canvas taint

          // content-range trim (best-effort; failure keeps the plain crop)
          let out = c;
          let trim = { dx: 0, dy: 0, w: crop.sw / scaleX, h: crop.sh / scaleY };
          try {
            const t = trimFor(ctx.getImageData(0, 0, c.width, c.height), scaleX, scaleY);
            if (t) {
              const c2 = document.createElement("canvas");
              c2.width = Math.max(1, t.cb.width);
              c2.height = Math.max(1, t.cb.height);
              c2.getContext("2d").drawImage(c, t.cb.left, t.cb.top, t.cb.width, t.cb.height, 0, 0, c2.width, c2.height);
              out = c2;
              trim = t.trim;
            }
          } catch (e) { /* keep untrimmed crop */ }

          resolve({
            image_b64: out.toDataURL("image/png").replace(/^data:image\/png;base64,/, ""),
            trim,
          });
        } catch (e) {
          reject(e);
        }
      };
      img.onerror = () => reject(new Error("capture decode failed"));
      img.src = dataUrl;
    });
  }

  // ---- target detection + crop: prepare the image to POST ----
  // dataUrl === null/undefined (standalone tests without a frame): skip the
  // actual crop, use __cliImgTestImageB64 — but still set up anchoring.
  async function prepareCapture(dataUrl) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const target = findTarget(document, vw, vh);
    if (target) {
      const rect = target.getBoundingClientRect();
      const clamped = intersectRect(rect, vw, vh);
      state.anchored = true;
      state.target = target;
      state.offset = { dx: clamped.left - rect.left, dy: clamped.top - rect.top };
      state.cropW = clamped.width;
      state.cropH = clamped.height;
      if (dataUrl === null || dataUrl === undefined) {
        return { image_b64: window.__cliImgTestImageB64 || "" };
      }
      // scale is measured from the decoded capture inside cropCapture —
      // devicePixelRatio is deliberately NOT used for the final conversion.
      // The content-range trim offset joins the anchoring chain here.
      const res = await cropCapture(dataUrl, rect, vw, vh);
      state.offset.dx += res.trim.dx;
      state.offset.dy += res.trim.dy;
      state.cropW = res.trim.w;
      state.cropH = res.trim.h;
      return { image_b64: res.image_b64 };
    }
    // frame mode: no dominant image — the "crop" is the whole viewport,
    // but the content-range trim still applies (uniform page margins).
    state.anchored = false;
    state.target = null;
    state.offset = { dx: 0, dy: 0 };
    state.cropW = vw;
    state.cropH = vh;
    if (dataUrl === null || dataUrl === undefined) {
      return { image_b64: window.__cliImgTestImageB64 || "" };
    }
    const res = await cropCapture(dataUrl, { left: 0, top: 0, right: vw, bottom: vh }, vw, vh);
    state.offset.dx += res.trim.dx;
    state.offset.dy += res.trim.dy;
    state.cropW = res.trim.w;
    state.cropH = res.trim.h;
    return { image_b64: res.image_b64 };
  }

  // ---- anchored wrapper (crop mode): absolute under <body>, tracks target ----
  function ensureWrapper() {
    let w = document.getElementById(WRAPPER_ID);
    if (!w) {
      w = document.createElement("div");
      w.id = WRAPPER_ID;
      w.style.cssText = "position:absolute;z-index:2147483646;pointer-events:none;left:0;top:0;";
      (document.body || document.documentElement).appendChild(w);
    }
    w.style.width = `${state.cropW}px`;
    w.style.height = `${state.cropH}px`;
    return w;
  }

  function reposition() {
    if (!state.anchored) return;
    const w = document.getElementById(WRAPPER_ID);
    if (!w) return;
    const img = state.target;
    if (!img || !img.isConnected) {
      clearAll(); // main image gone -> everything goes
      return;
    }
    const rect = img.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      clearAll();
      return;
    }
    const pos = wrapperPosFor(rect, window.scrollX || 0, window.scrollY || 0, state.offset);
    w.style.left = `${pos.left}px`;
    w.style.top = `${pos.top}px`;
  }

  // ---- overlay rendering (bbox: 0-1000 normalized, origin top-left,   ----
  // ---- relative to the POSTed image: the crop in crop mode, otherwise ----
  // ---- the captured visible frame)                                    ----
  function renderRegions(regions) {
    const anchored = state.anchored;
    const baseW = state.cropW || window.innerWidth;
    const baseH = state.cropH || window.innerHeight;
    const parent = anchored ? ensureWrapper() : document.documentElement;
    let n = 0;
    for (const region of regions || []) {
      if (!region || typeof region.text !== "string" || typeof region.translation !== "string") continue;
      const bbox = region.bbox;
      if (!Array.isArray(bbox) || bbox.length !== 4 || bbox.some((v) => typeof v !== "number")) continue;
      const pos = overlayPosFor(bbox, baseW, baseH);
      // anchored: the wrapper carries the (clamp + trim) offset;
      // frame mode: the trim offset is added to the fixed position directly
      const left = anchored ? pos.left : state.offset.dx + pos.left;
      const top = anchored ? pos.top : state.offset.dy + pos.top;

      const div = document.createElement("div");
      div.className = OVERLAY_CLASS;
      div.title = region.text; // hover shows the original (also the fallback when text is clipped)
      div.textContent = region.translation;
      div.style.cssText =
        `position:${anchored ? "absolute" : "fixed"};left:${left}px;top:${top}px;` +
        `width:${pos.width}px;height:${pos.height}px;` + // FIXED box — never covers beyond the bbox
        "display:flex;align-items:center;justify-content:center;text-align:center;" +
        "background:rgba(255,255,255,.92);color:#111;border:1px solid #bbb;border-radius:6px;" +
        "line-height:1.15;word-break:break-all;padding:2px 4px;box-sizing:border-box;" +
        "z-index:2147483646;pointer-events:auto;overflow:hidden;";
      // pointer-events stay on so hovering still shows the original via title;
      // press-and-hold (below) peeks the original by hiding every overlay.
      parent.appendChild(div);
      // fit-to-box: largest size (28px down to 9px, binary search) whose
      // rendered text stays inside the fixed box; measured in-DOM so real
      // layout decides. Still overflowing at 9px -> clipped, title has it all.
      const fits = (px) => {
        div.style.fontSize = `${px}px`;
        return div.scrollWidth <= div.clientWidth && div.scrollHeight <= div.clientHeight;
      };
      div.style.fontSize = `${fitFontSize(fits, FONT_MAX, FONT_MIN)}px`;
      n++;
    }
    applyOverlayVisibility(); // honor an active hide toggle for freshly rendered overlays
    if (anchored) reposition();
    return n;
  }

  function handleResponse(resp) {
    if (!window.__cliTranslateImageActive) return; // toggled off / invalidated meanwhile
    if (resp.failed) {
      badge(`失敗：${resp.error || "unknown error"}`, true); // stays until toggle/scroll
    } else {
      const n = renderRegions(resp.regions);
      badge(`完成（${n} 塊）`);
      setTimeout(() => badge(null), 5000); // dismiss the status only; overlays stay
    }
    window.__cliImgDone = true; // test hook
  }

  // ---- scroll/resize: crop mode repositions (rAF-throttled); ----
  // ---- frame mode clears (capture no longer matches)         ----
  if (!window.__cliImgScrollListenerAdded) {
    window.__cliImgScrollListenerAdded = true;
    let rafPending = false;
    const onInvalidate = () => {
      if (state.anchored && window.__cliTranslateImageActive) {
        if (rafPending) return;
        rafPending = true;
        const raf = window.requestAnimationFrame
          ? window.requestAnimationFrame.bind(window)
          : (fn) => setTimeout(fn, 16);
        raf(() => {
          rafPending = false;
          reposition();
        });
        return;
      }
      if (window.__cliTranslateImageActive || document.querySelector("." + OVERLAY_CLASS)) clearAll();
    };
    window.addEventListener("scroll", onInvalidate, { passive: true });
    window.addEventListener("resize", onInvalidate);
  }

  // ---- press-and-hold to peek: while the mouse button is held, every ----
  // ---- overlay hides so the original underneath shows; release restores ----
  // ---- (back to the state.hidden toggle). Registered once; ignores      ----
  // ---- presses on the HUD so its buttons still work.                    ----
  if (!window.__cliImgPressListenerAdded) {
    window.__cliImgPressListenerAdded = true;
    const startPeek = (e) => {
      if (!window.__cliTranslateImageActive) return;
      const t = e && e.target;
      if (t && t.closest && t.closest("#cli-hud-root")) return; // don't peek from HUD clicks
      if (state.peeking) return;
      state.peeking = true;
      applyOverlayVisibility();
    };
    const endPeek = () => {
      if (!state.peeking) return;
      state.peeking = false;
      applyOverlayVisibility();
    };
    window.addEventListener("mousedown", startPeek, true);
    window.addEventListener("mouseup", endPeek, true);
    window.addEventListener("blur", endPeek); // released outside the window
  }

  // ---- chrome flow: background captures, we detect+crop, background POSTs ----
  if (hasChrome() && chrome.runtime?.id) {
    if (!window.__cliImgMessageListenerAdded) {
      window.__cliImgMessageListenerAdded = true;
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg?.type === "cli-img-crop") {
          prepareCapture(msg.dataUrl)
            .then((res) => sendResponse(res))
            .catch((e) => sendResponse({ error: String(e) }));
          return true; // async response
        }
        if (msg?.type === "cli-img-render") handleResponse(msg);
      });
    }
    badge("畫面翻譯中…");
    return "ready";
  }

  // ---- standalone flow (no chrome.*): detect + fetch the server directly ----
  badge("畫面翻譯中…");
  (async () => {
    try {
      const prepared = await prepareCapture(
        window.__cliImgTestDataUrl !== undefined ? window.__cliImgTestDataUrl : null,
      );
      const r = await fetch(`${DEFAULT_SERVER}/translate-image`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image_b64: prepared.image_b64,
          media_type: "image/png",
          target: DEFAULT_TARGET,
          url: location.href,
          title: document.title,
        }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      handleResponse({ regions: data.regions || [], failed: !!data.failed, error: data.error || "" });
    } catch (e) {
      handleResponse({ regions: [], failed: true, error: String(e) });
    }
  })();
  return "ready";
})();
