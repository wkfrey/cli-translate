# cli-translate

## Quick start

This project has three optional pieces: a local Python proxy, a Chrome MV3
extension, and an OCR sidecar for image translation. The normal text workflow
only needs the proxy and extension.

### 1. Start the local proxy

Requirements:

- Windows or WSL2 with Python 3.10+.
- Claude Code CLI installed, logged in with `/login`, and available as
  `claude` on `PATH`.

From the repository root:

```powershell
python server.py
```

The proxy listens on `http://127.0.0.1:8791`. Optional configuration:

```powershell
$env:CLI_TRANSLATE_MODEL = "sonnet"
$env:CLI_TRANSLATE_EFFORT = "low"
$env:CLI_TRANSLATE_PORT = "8791"
python server.py
```

The translation cache is stored in `cache.sqlite3` and is intentionally not
tracked by Git.

### 2. Load the extension in Chrome

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this repository's `extension` folder.
4. Open an `http` or `https` page and click the CLI Translate toolbar icon.
5. Choose text translation in the HUD. Click it again to remove the injected
   translations.

The toolbar click grants access to the current page. After navigating to a new
page, click the toolbar icon again before using the HUD.

### 3. Configure settings and view history

Open the HUD's console button to set display mode, target language, and proxy
URL. Settings are saved in Chrome's local extension storage. The history page
is grouped by URL and target language; repeated identical source text at
different positions is retained by its sequence number.

### Run the tests

Install the JavaScript test dependency once if needed:

```powershell
npm install --prefix test
```

Run the complete deterministic suite:

```powershell
npm.cmd test --prefix test
```

This runs the jsdom extension tests and the Python server/detector tests. The
OCR sidecar smoke test is separate because it downloads and loads large ML
models:

```powershell
python test/sidecar_smoke_test.py
```

### Image translation and OCR sidecar

Image translation works immediately in `vision` mode through Claude's image
input. To use local OCR first, install the sidecar environment with
`scripts/setup_dt_ocr.ps1`, then start it with `scripts/run_detector.ps1` and
run the proxy with:

```powershell
$env:CLI_TRANSLATE_IMAGE_MODE = "local"
python server.py
```

If the sidecar is unavailable or detects no text, the proxy automatically falls
back to Claude vision.

### Useful direct checks

```powershell
node test/dom_test.js
node test/image_overlay_test.js
node test/hud_test.js
python test/server_test.py
python test/detector_pure_test.py
```

Immersive-translate-style bilingual page translation, backed by **Claude Code
CLI** (`claude -p`) so it bills the Max subscription instead of API
pay-per-token. Two parts:

- `server.py` — local translation proxy (this machine / WSL)
- `extension/` — Chrome MV3 extension (toolbar-click bilingual overlay)

## Chrome extension

Load: `chrome://extensions` → 開發人員模式 → 載入未封裝 → pick `extension/`.
Start `server.py` first, then click the toolbar icon on any http(s) page —
this summons the **HUD**, a small panel fixed bottom-right with four
actions and a status line:

- **翻譯文字** — DOM text translation: each paragraph gets its translation
  appended below it (blue left border); trigger again to remove (fully
  reverts the DOM — no leftover wrapper spans).
- **翻譯畫面** — image mode (see 圖片模式 below).
- **隱藏泡泡／顯示泡泡** — hide/show every image-mode overlay at once
  (kept in the DOM, only hidden; label toggles). Drives content-image.js
  directly through the shared isolated world — no re-capture, no
  re-translate. No-op hint (「尚未翻譯畫面」) before any image run.
- **控制台** — opens the control console page.

All progress ("翻譯中 x/y", completion, failures) shows in the HUD status
line. The panel collapses to a small round button (click to re-expand); it
disappears on navigation.

**Permissions design**: there is no site-wide injection and no broad
`host_permissions` — the HUD only appears after you click the toolbar icon,
which grants `activeTab` for that page (covering both script injection and
the image-mode screenshot). **After navigating, the grant expires** — HUD
actions will show 「請重新點擊工具列圖示」 in the status line; click the
toolbar icon again to re-arm.

- Segments = innermost block elements (`p, h1-h6, li, blockquote, td, …`),
  batched **100/request, 2 batches in flight**, rendered progressively.
- Each rendered segment wraps the original content in a
  `span.cli-translate-src` (its `title` attribute holds the plain original
  text) followed by a `span.cli-translate-result` with the translation.
- Fetch runs in the service worker so page CSP can't block it.
- Windows Chrome → WSL server works out of the box (WSL2 localhost forwarding).

### 顯示模式 (display mode)

Three modes, switchable live from the control console (no re-translation
needed — an existing translated page updates instantly via
`chrome.storage.onChanged`, mutually exclusive):

- **原文＋翻譯 (`bilingual`, default)** — original text stays visible, blue
  left-border translation appended below it.
- **只有翻譯（滑過顯示原文） (`translated`)** — original text is hidden
  (`documentElement` gets a `cli-translate-only` class); hover a translated
  block to peek at the original (also available via the `title` attribute /
  native tooltip on the hidden src span).
- **完全只有翻譯 (`pure`)** — original text is hidden (`documentElement`
  gets a `cli-translate-pure` class) and **cannot be revealed**: the injected
  stylesheet carries no `:hover` rule in this mode, and the original-text
  `title` attribute lives only on the hidden src span (hidden elements show
  no native tooltip), never on the result span or the block element.

### 控制台 (control console)

Open via the HUD's 「控制台」 button or `chrome-extension://<id>/console.html`.

- **設定**: display mode (radio), target language (`zh-TW` / `zh-CN` / `en` /
  `ja`), server URL — all persisted to `chrome.storage.local` immediately on
  change.
- **歷史紀錄**: fetches `{server}/history/pages`, one card per translated
  page (title, url, segment count, last-translated time, newest first).
  Click a card to expand its segments (`GET /history/entries?url=`, original
  + translation pairs in page order). Each card has a "刪除紀錄（含快取）"
  button (`DELETE /history?url=`); a top-level "清空全部紀錄" button clears
  everything (`DELETE /history`, cache untouched).
- If the server isn't reachable, the console shows **「請先啟動
  server.py」** instead of a blank/broken page.

### 設定 (settings, `chrome.storage.local`)

| Key | Default | Read by |
|---|---|---|
| `displayMode` | `"bilingual"` (`"translated"` / `"pure"` also valid) | content.js (render), console.js |
| `target` | `"zh-TW"` | content.js (translate request), console.js |
| `server` | `"http://127.0.0.1:8791"` | background.js (fetch), console.js |

Outside a Chrome extension context (jsdom tests, `test.html` standalone
fetch) `chrome.storage` is unavailable — everything falls back to the
defaults above, so existing offline tests keep working unmodified.

### 圖片模式 (image translation — canvas readers / manga scans)

For pages where the text is pixels, not DOM (bookwalker-style canvas
readers, manga scan pages): HUD → **「翻譯畫面」**.

- Background captures the visible viewport (`chrome.tabs.captureVisibleTab`,
  PNG). The page then **auto-detects the main image** — the largest
  `<img>`/`<canvas>` intersecting the viewport with CSS size >= 200x200 —
  and canvas-crops the capture down to just that image before it is POSTed
  to `{server}/translate-image` (**crop mode**). Sending only the main image
  fixes the bbox baseline drift measured in `bbox_exp` (full-frame median
  error 296% vs cropped). No qualifying image → the full visible frame is
  sent as before (**frame mode**).
- After cropping, uniform borders are **auto-trimmed by a pixel scan**
  (bookwalker-style viewers center the page inside large black/white
  margins, which squeezes the model's coordinates into the middle band):
  background colour = corner-pixel median, and the detected content box
  replaces the crop when it covers < 92% of the area; the trim offset is
  folded back into overlay positioning. Applies in both crop and frame mode.
- The server has Claude locate and translate every Japanese text block
  (speech bubbles, narration, SFX); each returned region becomes an overlay
  "sticker" (semi-transparent white, centered text, font auto-fit 12-28px)
  at `(bbox/1000) x` the posted image's display size — bboxes are 0-1000
  normalized to the image that was sent.
- **Crop mode overlays follow the page**: they live in an absolute wrapper
  anchored to the main image, repositioned on scroll/resize
  (rAF-throttled); they clear when the image leaves the DOM or when you
  re-run 翻譯畫面 on a new screen. Frame-mode overlays are `position:fixed`
  and are cleared by any scroll/resize (the capture no longer matches) —
  re-trigger on the new view.
- **翻譯畫面 always (re)translates the CURRENT screen.** In a canvas reader
  a page flip does not reload the page, so re-pressing 翻譯畫面 drops the
  previous screen's overlays and translates the new one (a re-run guard in
  the service worker ignores a second press while one run is still in
  flight). There is no "press again to remove" — hide overlays with the HUD
  **隱藏泡泡** button instead.
- **Hover** an overlay to see the original text (title tooltip).
  **Press and hold** the mouse anywhere (except the HUD) to peek the
  originals — every overlay hides while the button is down (`visibility`,
  so anchoring/layout is untouched) and reappears on release. The HUD's
  **隱藏泡泡／顯示泡泡** button hides/shows them persistently; a held-down
  peek that ends while that toggle is on stays hidden.
- Completely independent of the DOM text mode (`cli-img-` namespace, own
  state): both can be active on the same page.

Known limitations (v1, accepted):

- Visible area only, manually triggered per screen; each screen costs one
  subscription message (sonnet by default) — reading 20 pages ≈ 20-40
  messages against the Max rolling window.
- OCR / bbox quality on real scans is unverified; if insufficient, v2 plans
  a manga-ocr sidecar.
- Overlays are translucent stickers over the original — no inpainting.

Tests: `node test/dom_test.js` (jsdom, mock transport — collection, batching,
render, src-wrap + `title`, full-DOM-revert toggle, translated/pure mode
classes, pure-mode no-`:hover` / no-title-leak, `failed_indices` skip + badge,
`chrome.storage.onChanged` three-way live switch, no-chrome fallback defaults)
and `node test/image_overlay_test.js` (jsdom, mocked fetch — overlay
count/positioning formula, hide/show toggle + press-hold peek (honoring the
hide toggle on release), scroll-clear-all (frame mode), coexistence with
content.js, failed-response sticky error badge, coordinate math pure
functions, target detection, crop mode with a mocked canvas crop
+ anchored scroll-follow)
and `node test/hud_test.js` (jsdom — HUD render/collapse/expand, button
message types, 泡泡顯示/隱藏 button label toggle + no-image-mode hint,
`__cliHudStatus` status line, idempotent re-injection, content.js progress
routed to the HUD).
Outside the HUD (jsdom / test.html standalone) content scripts fall back to
their own floating badges, so the older tests run unchanged.
`test/test.html` is a manual end-to-end page: with the server running, open
it in Chrome (no extension needed; content.js falls back to direct fetch
outside extension context).

## Run

```sh
python3 server.py            # http://127.0.0.1:8791, model=haiku, effort=low
CLI_TRANSLATE_MODEL=sonnet CLI_TRANSLATE_EFFORT=low CLI_TRANSLATE_PORT=8791 python3 server.py
```

Requires `claude` CLI logged in (`/login`, subscription auth). Stdlib only —
no pip deps. Cache is `cache.sqlite3` next to the script.

## API

```
POST /translate   {"texts": [...], "target": "zh-TW", "url": "...", "title": "...", "seqs": [...]}
  -> {"translations": [...], "cache_hits": n, "latency_ms": m, "failed_indices": [...]}
GET  /health

POST /translate-image   {"image_b64": <raw base64, no dataURL prefix>, "media_type": "image/png",
                         "target": "zh-TW", "url": <opt>, "title": <opt>}
  -> {"regions": [{"text","translation","bbox":[x,y,w,h]}], "cache_hit": bool, "latency_ms": n, "failed": false}
     (bbox 0-1000 normalized, origin top-left; on model failure after one retry:
      {"regions": [], "failed": true, "error": "..."} with HTTP 200)

GET    /history/pages                  -> {"pages": [{"url","title","count","last"}, ...]}   (last DESC)
GET    /history/entries?url=<urlenc>&target=<target>
                                      -> {"entries": [{"seq","src","dst","created"}, ...]}   (seq ASC)
DELETE /history?url=<urlenc>&target=<target>
                                      -> {"deleted_history": n, "deleted_cache": m}
DELETE /history                        -> {"deleted_history": n}   (clears all history, cache untouched)
```

`url` / `title` / `seqs` on `/translate` are optional; a request without
`url` doesn't get written to history, and `seqs` defaults to array index
when omitted. Extension batches are now `BATCH_SIZE = 100`,
`MAX_CONCURRENT = 2`.

CORS is open (`*`, including `DELETE` in the OPTIONS preflight) so a Chrome
extension content/console script can call it directly.

### Windows notes

Running `server.py` directly on Windows (not WSL) resolves the `claude` CLI
via `claude.CMD` on `PATH`; that shim's argv parsing and UTF-8 stdout
handling are already accounted for in `server.py` — no extra flags needed.

## Measured latency (2026-07-10, WSL2, Max sub, model=haiku)

| Scenario | Wall time |
|---|---|
| Cold `claude -p`, 1 sentence | 5.8 s |
| Persistent `--input-format stream-json`, per turn | 5.3 s (first turn 24 s) |
| Batch of 8 sentences, one `claude -p` | 9–11 s (~1.2–1.4 s/句) |
| Two 8-sentence batches **in parallel** | 9.4 s total |
| Full cache hit | ~5 ms |

Conclusions baked into the design:

- Process startup is NOT the bottleneck (~0.5 s); the API round trip is
  (Claude Code carries its own large system context). So no persistent
  session — one stateless `claude -p` per batch, parallel batches for big
  pages, sqlite cache for repeats.
- `--effort low` + `--tools ""` + `--system-prompt` keep the call lean.
- Batch protocol: numbered JSON object in, same-keyed JSON object out
  (`parse_model_json` strips fences as fallback).

## Known issues / next steps

- **Server-side `latency_ms` reads high** (sometimes exceeds external wall
  time) — likely WSL2 monotonic-clock skew. Trust external timing.
- haiku occasionally slips into 簡體; system prompt now forbids it (verified
  once), but bad outputs persist in cache — no invalidation path yet beyond
  deleting rows from `cache.sqlite3`.
- Quota: each batch = 1 "message" against the Max 5-hour rolling window.
  Batching keeps typical browsing well within Max limits.
- Extension options UI now exists (control console: display mode, target
  language, server URL — see above). TODO: model selection from the console,
  skip already-target-language segments, dynamic-content re-translation
  (MutationObserver).
- TODO: optional model routing (sonnet for long-form), OpenCC post-pass as a
  hard guarantee against 簡體.
