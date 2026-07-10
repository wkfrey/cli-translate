# cli-translate

Immersive-translate-style bilingual page translation, backed by **Claude Code
CLI** (`claude -p`) so it bills the Max subscription instead of API
pay-per-token. Two parts:

- `server.py` — local translation proxy (this machine / WSL)
- `extension/` — Chrome MV3 extension (toolbar-click bilingual overlay)

## Chrome extension

Load: `chrome://extensions` → 開發人員模式 → 載入未封裝 → pick `extension/`.
Start `server.py` first, then click the toolbar icon on any http(s) page:
each paragraph gets its translation appended below it (blue left border);
click again to remove. Progress badge bottom-right.

- Segments = innermost block elements (`p, h1-h6, li, blockquote, td, …`),
  batched 10/request, 3 batches in flight, rendered progressively.
- Fetch runs in the service worker so page CSP can't block it.
- Windows Chrome → WSL server works out of the box (WSL2 localhost forwarding).
- Language/server are constants at the top of `content.js` / `background.js`
  (`TARGET = "zh-TW"`, port 8791) — no options UI yet.

Tests: `node test/dom_test.js` (jsdom, mock transport — collection, batching,
render, toggle). `test/test.html` is a manual end-to-end page: with the server
running, open it in Chrome (no extension needed; content.js falls back to
direct fetch outside extension context).

## Run

```sh
python3 server.py            # http://127.0.0.1:8791, model=haiku, effort=low
CLI_TRANSLATE_MODEL=sonnet CLI_TRANSLATE_EFFORT=low CLI_TRANSLATE_PORT=8791 python3 server.py
```

Requires `claude` CLI logged in (`/login`, subscription auth). Stdlib only —
no pip deps. Cache is `cache.sqlite3` next to the script.

## API

```
POST /translate   {"texts": ["...", ...], "target": "zh-TW"}
  -> {"translations": [...], "cache_hits": n, "latency_ms": m}
GET  /health
```

CORS is open (`*`) so a Chrome extension content script can call it directly.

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
- TODO: extension options UI (target language, server URL, model), skip
  already-target-language segments, dynamic-content re-translation (MutationObserver).
- TODO: optional model routing (sonnet for long-form), OpenCC post-pass as a
  hard guarantee against 簡體.
