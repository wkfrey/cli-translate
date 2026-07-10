# cli-translate

Local translation proxy backed by **Claude Code CLI** (`claude -p`), billed
against the Max subscription instead of API pay-per-token. Intended as the
backend for a Chrome extension (immersive-translate style); the extension is
not built yet.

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
- TODO: Chrome extension (collect visible text nodes → chunk into ~8–15
  segment batches → parallel POST → overlay translations).
- TODO: optional model routing (sonnet for long-form), OpenCC post-pass as a
  hard guarantee against 簡體.
