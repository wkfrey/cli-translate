#!/usr/bin/env python3
"""Local translation proxy backed by Claude Code CLI (Max subscription).

POST /translate  {"texts": ["...", ...], "target": "zh-TW"}
  -> {"translations": ["...", ...], "cache_hits": n, "latency_ms": m}

GET /health -> {"ok": true}

Design notes (from latency experiments 2026-07-10):
- Cold `claude -p` round trip ~5.8s; persistent stream-json session ~5.3s/turn.
  Startup is NOT the bottleneck, the API round trip is — so we spawn one
  process per batch (stateless, no context growth) and rely on batching+cache.
- Batch protocol: send texts as a numbered JSON object, require a JSON object
  back ({"1": "...", "2": "..."}), parse strictly with a fence-stripping
  fallback.

Stdlib only: http.server, sqlite3, subprocess.
"""
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("CLI_TRANSLATE_PORT", "8791"))
MODEL = os.environ.get("CLI_TRANSLATE_MODEL", "haiku")
EFFORT = os.environ.get("CLI_TRANSLATE_EFFORT", "low")
DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache.sqlite3")
CLAUDE_TIMEOUT = 120  # seconds; large batches can take a while

_db_lock = threading.Lock()
_db = sqlite3.connect(DB_PATH, check_same_thread=False)
_db.execute(
    "CREATE TABLE IF NOT EXISTS cache ("
    " key TEXT PRIMARY KEY, src TEXT, dst TEXT, target TEXT, created REAL)"
)
_db.commit()


def cache_key(text: str, target: str) -> str:
    return hashlib.sha256(f"{target}\x00{text}".encode()).hexdigest()


def cache_get(text: str, target: str):
    with _db_lock:
        row = _db.execute(
            "SELECT dst FROM cache WHERE key=?", (cache_key(text, target),)
        ).fetchone()
    return row[0] if row else None


def cache_put(text: str, target: str, dst: str) -> None:
    with _db_lock:
        _db.execute(
            "INSERT OR REPLACE INTO cache VALUES (?,?,?,?,?)",
            (cache_key(text, target), text, dst, target, time.time()),
        )
        _db.commit()


SYSTEM_TMPL = (
    "你是翻譯引擎。使用者會給你一個 JSON 物件，key 是編號，value 是原文。"
    "把每個 value 翻譯成{target}，保持原文的語氣與格式（不要合併或拆分條目）。"
    "目標語言若為台灣繁體中文，必須全部使用繁體字與台灣用語，嚴禁出現任何簡體字。"
    "只輸出一個 JSON 物件，key 與輸入完全相同，value 是譯文。"
    "不要輸出任何其他文字、解釋或 markdown 圍欄。"
)

TARGET_NAMES = {
    "zh-TW": "台灣繁體中文",
    "zh-CN": "簡體中文",
    "en": "英文",
    "ja": "日文",
}

_env = {k: v for k, v in os.environ.items() if k != "CLAUDECODE"}


def claude_translate(texts: list, target: str) -> list:
    """Translate a batch of texts via one `claude -p` invocation."""
    numbered = {str(i + 1): t for i, t in enumerate(texts)}
    system = SYSTEM_TMPL.format(target=TARGET_NAMES.get(target, target))
    proc = subprocess.run(
        [
            "claude", "-p",
            "--model", MODEL,
            "--output-format", "json",
            "--system-prompt", system,
            "--no-session-persistence",
            "--tools", "",
            "--effort", EFFORT,
        ],
        input=json.dumps(numbered, ensure_ascii=False),
        capture_output=True,
        text=True,
        timeout=CLAUDE_TIMEOUT,
        env=_env,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"claude exited {proc.returncode}: {proc.stderr[:500]}")
    envelope = json.loads(proc.stdout)
    if envelope.get("is_error"):
        raise RuntimeError(f"claude error result: {envelope.get('result')!r:.500}")
    raw = envelope.get("result", "")
    out = parse_model_json(raw)
    return [out.get(str(i + 1), texts[i]) for i in range(len(texts))]


def parse_model_json(raw: str) -> dict:
    raw = raw.strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", raw, re.S)
    if m:
        raw = m.group(1).strip()
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", raw, re.S)
        if m:
            return json.loads(m.group(0))
        raise


def translate(texts: list, target: str) -> dict:
    t0 = time.monotonic()
    results = [None] * len(texts)
    misses, miss_idx = [], []
    for i, t in enumerate(texts):
        hit = cache_get(t, target)
        if hit is not None:
            results[i] = hit
        else:
            misses.append(t)
            miss_idx.append(i)
    if misses:
        translated = claude_translate(misses, target)
        for i, dst in zip(miss_idx, translated):
            results[i] = dst
            cache_put(texts[i], target, dst)
    return {
        "translations": results,
        "cache_hits": len(texts) - len(misses),
        "latency_ms": int((time.monotonic() - t0) * 1000),
    }


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "model": MODEL})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/translate":
            return self._send(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(length))
            texts = req["texts"]
            target = req.get("target", "zh-TW")
            if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
                return self._send(400, {"error": "texts must be a list of strings"})
            if not texts:
                return self._send(200, {"translations": [], "cache_hits": 0, "latency_ms": 0})
            self._send(200, translate(texts, target))
        except Exception as e:  # surface errors to the extension for debugging
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt, *args):
        print(f"[{time.strftime('%H:%M:%S')}] {fmt % args}")


if __name__ == "__main__":
    print(f"cli-translate proxy on http://127.0.0.1:{PORT}  model={MODEL}  db={DB_PATH}")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
