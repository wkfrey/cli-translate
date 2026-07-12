#!/usr/bin/env python3
"""Local translation proxy backed by Claude Code CLI (Max subscription).

POST /translate  {"texts": [...], "target": "zh-TW", "url": "...", "title": "...", "seqs": [...]}
  -> {"translations": ["...", ...], "cache_hits": n, "latency_ms": m,
      "failed_indices": [i, ...]}
  failed_indices lists the indices (into this request's texts) whose result
  is an untranslated fallback-to-source; empty when everything succeeded.
  url/title/seqs are optional. When url is given, every translated sentence
  (including cache hits) is recorded into the history table so the console
  page can show the full page's translation log. seqs defaults to array
  index when omitted.

POST /translate-image  {"image_b64": <base64, no dataURL prefix>,
                        "media_type": "image/png", "target": "zh-TW",
                        "url": <opt>, "title": <opt>}
  -> {"regions": [{"text","translation","bbox":[x,y,w,h]}],  # bbox 0-1000
      "cache_hit": bool, "latency_ms": n, "failed": false}
  On claude failure (after one retry): {"regions": [], "failed": true,
  "error": <first 300 chars>} with HTTP 200. Failed results are not cached.
  PNG only (dimensions come from the IHDR chunk; anything else is 400):
  internally the model is told the real WxH and asked for PIXEL bboxes
  (bbox_exp: median center error 6.3% vs 142-296% for blind 0-1000), and
  the server normalizes to 0-1000 -- the response shape never changes.

GET /health -> {"ok": true}
GET /history/pages -> {"pages": [{"url","title","count","last"}, ...]}  (last DESC)
GET /history/entries?url=<urlencoded> -> {"entries": [{"seq","src","dst","created"}, ...]}  (seq ASC)
DELETE /history?url=<urlencoded> -> deletes that page's history rows and the
  matching cache rows; {"deleted_history": n, "deleted_cache": m}
DELETE /history -> wipes all history (cache untouched); {"deleted_history": n}

Design notes (from latency experiments 2026-07-10):
- Cold `claude -p` round trip ~5.8s; persistent stream-json session ~5.3s/turn.
  Startup is NOT the bottleneck, the API round trip is — so we spawn one
  process per batch (stateless, no context growth) and rely on batching+cache.
- Batch protocol: send texts as a numbered JSON object, require a JSON object
  back ({"1": "...", "2": "..."}), parse strictly with a fence-stripping
  fallback.
- Retry policy (translate_with_retry): on bad JSON or subprocess timeout,
  halve the batch and retry once (recursion depth capped at 1; a batch of 1
  that still fails falls back to the source text). On missing keys, the
  missing indices are re-sent once as a smaller batch; still-missing indices
  fall back to source text. Extra (retry/backfill) subprocess calls are
  capped at 3 per HTTP request. translations always has the same length as
  the input texts.

Stdlib only: http.server, sqlite3, subprocess.
"""
import hashlib
import json
import base64
import os
import re
import shutil
import sqlite3
import struct
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

PORT = int(os.environ.get("CLI_TRANSLATE_PORT", "8791"))
MODEL = os.environ.get("CLI_TRANSLATE_MODEL", "haiku")
IMAGE_MODEL = os.environ.get("CLI_TRANSLATE_IMAGE_MODEL", "sonnet")
# Image pipeline mode (contract sec. 15): "local" tries the detection sidecar
# (comic-text-detector + manga-ocr) first and falls back to claude vision;
# "vision" always uses claude vision directly.
IMAGE_MODE = os.environ.get("CLI_TRANSLATE_IMAGE_MODE", "local")
DETECTOR_URL = os.environ.get("CLI_TRANSLATE_DETECTOR_URL") or (
    "http://127.0.0.1:" + os.environ.get("DT_OCR_PORT", "8792")
)
DETECTOR_HEALTH_TIMEOUT = 2   # seconds (contract sec. 15)
DETECTOR_DETECT_TIMEOUT = 60  # seconds (steady-state detection is ~2s/page)
EFFORT = os.environ.get("CLI_TRANSLATE_EFFORT", "low")
DB_PATH = os.environ.get("CLI_TRANSLATE_DB_PATH") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "cache.sqlite3"
)
CLAUDE_TIMEOUT = 180  # seconds; large batches can take a while
MAX_EXTRA_CALLS = 3  # contract 2(d): extra retry/backfill calls per request
# Image path retry budget: OCR text can be garbled (a misread bubble/SFX),
# and retrying it rarely helps but the halve+backfill recursion can balloon a
# dense screen to 100s+. A failed OCR line is dropped and retried on the next
# visit anyway, so cap the in-request extra calls low for the image path.
IMG_EXTRA_CALLS = int(os.environ.get("CLI_TRANSLATE_IMG_EXTRA_CALLS", "1"))
# Windows: `claude` is an npm .cmd shim, which bare subprocess argv can't
# launch; resolve the real path via PATH/PATHEXT. CLI_TRANSLATE_CLAUDE_BIN
# lets tests point this at a stub executable instead.
CLAUDE_BIN = os.environ.get("CLI_TRANSLATE_CLAUDE_BIN") or shutil.which("claude") or "claude"

_db_lock = threading.Lock()
_db = sqlite3.connect(DB_PATH, check_same_thread=False)
_db.execute(
    "CREATE TABLE IF NOT EXISTS cache ("
    " key TEXT PRIMARY KEY, src TEXT, dst TEXT, target TEXT, created REAL)"
)
_db.execute(
    "CREATE TABLE IF NOT EXISTS history ("
    " url TEXT, title TEXT, target TEXT, seq INTEGER, src TEXT, dst TEXT, created REAL,"
    " PRIMARY KEY (url, target, seq, src))"
)
_history_pk = [
    row[1]
    for row in _db.execute("PRAGMA table_info(history)").fetchall()
    if row[5]
]
if _history_pk != ["url", "target", "seq", "src"]:
    # Rebuild databases created by the old (url, target, src) schema. That
    # schema collapsed repeated source text at different page positions and
    # could also collide when DOM and image pipelines used the same seq.
    _db.execute(
        "CREATE TABLE history_v2 ("
        " url TEXT, title TEXT, target TEXT, seq INTEGER, src TEXT, dst TEXT, created REAL,"
        " PRIMARY KEY (url, target, seq, src))"
    )
    _db.execute(
        "INSERT OR REPLACE INTO history_v2 "
        "(url, title, target, seq, src, dst, created) "
        "SELECT url, title, target, seq, src, dst, created FROM history"
    )
    _db.execute("DROP TABLE history")
    _db.execute("ALTER TABLE history_v2 RENAME TO history")
_db.execute(
    "CREATE TABLE IF NOT EXISTS image_cache ("
    " key TEXT PRIMARY KEY, target TEXT, regions_json TEXT, created REAL)"
)
_db.commit()


# Namespace for text translations that came from the image pipeline (OCR):
# keeps OCR misreads out of the DOM pipeline's shared cache (contract 15).
IMG_CACHE_NS = "img\x00"


def cache_key(text: str, target: str, ns: str = "") -> str:
    return hashlib.sha256(f"{target}\x00{ns}{text}".encode()).hexdigest()


def cache_get(text: str, target: str, ns: str = ""):
    with _db_lock:
        row = _db.execute(
            "SELECT dst FROM cache WHERE key=?", (cache_key(text, target, ns),)
        ).fetchone()
    return row[0] if row else None


def cache_put(text: str, target: str, dst: str, ns: str = "") -> None:
    with _db_lock:
        _db.execute(
            "INSERT OR REPLACE INTO cache VALUES (?,?,?,?,?)",
            (cache_key(text, target, ns), text, dst, target, time.time()),
        )
        _db.commit()


def history_put_batch(url: str, title: str, target: str, texts: list, results: list, seqs=None) -> None:
    if not seqs or len(seqs) != len(texts) or not all(isinstance(s, int) for s in seqs):
        seqs = list(range(len(texts)))
    now = time.time()
    with _db_lock:
        _db.executemany(
            "INSERT OR REPLACE INTO history (url, title, target, seq, src, dst, created) "
            "VALUES (?,?,?,?,?,?,?)",
            [
                (url, title, target, seqs[i], texts[i], results[i], now)
                for i in range(len(texts))
            ],
        )
        _db.commit()


def history_pages() -> list:
    with _db_lock:
        rows = _db.execute(
            "SELECT url, title, target, COUNT(*) AS cnt, MAX(created) AS last "
            "FROM history GROUP BY url, target ORDER BY last DESC"
        ).fetchall()
    return [
        {"url": r[0], "title": r[1], "target": r[2], "count": r[3], "last": r[4]}
        for r in rows
    ]


def history_entries(url: str, target: str = None) -> list:
    with _db_lock:
        if target:
            rows = _db.execute(
                "SELECT seq, src, dst, created FROM history "
                "WHERE url=? AND target=? ORDER BY seq ASC",
                (url, target),
            ).fetchall()
        else:
            rows = _db.execute(
                "SELECT seq, src, dst, created FROM history "
                "WHERE url=? ORDER BY target ASC, seq ASC",
                (url,),
            ).fetchall()
    return [{"seq": r[0], "src": r[1], "dst": r[2], "created": r[3]} for r in rows]


def history_delete(url: str = None, target: str = None) -> dict:
    with _db_lock:
        if url:
            if target:
                rows = _db.execute(
                    "SELECT target, src FROM history WHERE url=? AND target=?",
                    (url, target),
                ).fetchall()
                _db.execute("DELETE FROM history WHERE url=? AND target=?", (url, target))
            else:
                rows = _db.execute(
                    "SELECT target, src FROM history WHERE url=?", (url,)
                ).fetchall()
                _db.execute("DELETE FROM history WHERE url=?", (url,))
            # history rows may come from the DOM pipeline or the image
            # pipeline (namespaced text cache) -- purge both key shapes.
            keys = set()
            for target, src in rows:
                keys.add(cache_key(src, target))
                keys.add(cache_key(src, target, IMG_CACHE_NS))
            deleted_cache = 0
            if keys:
                placeholders = ",".join("?" * len(keys))
                cur = _db.execute(
                    f"DELETE FROM cache WHERE key IN ({placeholders})", tuple(keys)
                )
                deleted_cache = cur.rowcount if cur.rowcount >= 0 else len(keys)
            _db.commit()
            return {"deleted_history": len(rows), "deleted_cache": deleted_cache}
        else:
            n = _db.execute("SELECT COUNT(*) FROM history").fetchone()[0]
            _db.execute("DELETE FROM history")
            _db.commit()
            return {"deleted_history": n}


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


class ClaudeCallError(Exception):
    """A claude invocation failed (non-zero exit / error envelope / bad JSON)."""


def _log(msg: str) -> None:
    """Timestamped console line, same shape as Handler.log_message output."""
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def claude_call(texts: list, target: str) -> dict:
    """One subprocess call to the CLI; returns the parsed {index: translation} dict.

    Raises subprocess.TimeoutExpired or ClaudeCallError on any failure so
    callers can apply the retry policy uniformly. Every failure is logged
    with the batch size and the first 300 chars of the error, so quota
    exhaustion / instant is_error envelopes are visible on the server
    console instead of being silently swallowed by the retry layer.
    """
    try:
        return _claude_call_raw(texts, target)
    except (subprocess.TimeoutExpired, ClaudeCallError) as e:
        _log(f"claude_call FAILED batch={len(texts)}: {type(e).__name__}: {str(e)[:300]}")
        raise


def _claude_call_raw(texts: list, target: str) -> dict:
    numbered = {str(i + 1): t for i, t in enumerate(texts)}
    system = SYSTEM_TMPL.format(target=TARGET_NAMES.get(target, target))
    proc = subprocess.run(
        [
            CLAUDE_BIN, "-p",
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
        encoding="utf-8",  # Windows default is cp950, which mangles CJK
        timeout=CLAUDE_TIMEOUT,
        env=_env,
    )  # subprocess.TimeoutExpired propagates to the caller as-is
    if proc.returncode != 0:
        raise ClaudeCallError(f"claude exited {proc.returncode}: {proc.stderr[:500]}")
    try:
        envelope = json.loads(proc.stdout)
    except json.JSONDecodeError as e:
        raise ClaudeCallError(f"bad envelope: {e}") from e
    if envelope.get("is_error"):
        raise ClaudeCallError(f"claude error result: {envelope.get('result')!r:.500}")
    raw = envelope.get("result", "")
    try:
        return parse_model_json(raw)
    except (json.JSONDecodeError, ValueError) as e:
        raise ClaudeCallError(f"bad model json: {e}") from e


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


def _spend(budget: list) -> bool:
    """Try to consume one extra-call credit from the shared per-request budget."""
    if budget[0] <= 0:
        return False
    budget[0] -= 1
    return True


def translate_with_retry(texts: list, target: str, budget: list, depth: int = 0) -> tuple:
    """Translate one batch, applying the contract's retry policy (2a-2d).

    `budget` is a 1-element list shared across the whole HTTP request, capping
    the number of *extra* (retry/backfill) subprocess calls at MAX_EXTRA_CALLS.

    Returns (results, translated_flags), both the same length as `texts`.
    translated_flags[i] is False when results[i] is a fallback-to-source, so
    the caller must NOT cache it. The flag is explicit rather than inferred
    from dst == src, because a legitimate translation can equal the source
    text (numbers, proper nouns, ...).
    """
    try:
        out = claude_call(texts, target)
    except (subprocess.TimeoutExpired, ClaudeCallError):
        # (a)/(c): halve and retry once (depth capped at 1); a batch of 1
        # that still fails falls back to the source text.
        if depth >= 1 or len(texts) <= 1:
            return list(texts), [False] * len(texts)
        mid = len(texts) // 2
        halves = [h for h in (texts[:mid], texts[mid:]) if h]
        result, flags = [], []
        for half in halves:
            if _spend(budget):
                sub_result, sub_flags = translate_with_retry(half, target, budget, depth + 1)
                result.extend(sub_result)
                flags.extend(sub_flags)
            else:
                result.extend(half)
                flags.extend([False] * len(half))
        return result, flags

    results = [None] * len(texts)
    flags = [True] * len(texts)
    missing_idx = []
    for i in range(len(texts)):
        key = str(i + 1)
        if key in out:
            results[i] = out[key]
        else:
            missing_idx.append(i)
    if missing_idx:
        # (b): re-send only the missing indices once; still-missing -> source text
        sub_out = {}
        if _spend(budget):
            sub_texts = [texts[i] for i in missing_idx]
            try:
                sub_out = claude_call(sub_texts, target)
            except (subprocess.TimeoutExpired, ClaudeCallError):
                sub_out = {}
        for j, i in enumerate(missing_idx):
            key = str(j + 1)
            if key in sub_out:
                results[i] = sub_out[key]
            else:
                results[i] = texts[i]
                flags[i] = False
    return results, flags


def translate(texts: list, target: str, url: str = None, title: str = None, seqs=None,
              cache_ns: str = "", extra_calls: int = MAX_EXTRA_CALLS) -> dict:
    """cache_ns="" for the DOM pipeline; IMG_CACHE_NS for OCR-sourced text
    (namespaced cache, contract 15 -- OCR misreads must not pollute the DOM
    cache and vice versa).

    extra_calls caps the retry/backfill subprocess calls for THIS request; the
    image path passes a lower value (IMG_EXTRA_CALLS) because retrying garbled
    OCR rarely helps and the halve+backfill recursion can balloon latency.
    """
    t0 = time.monotonic()
    results = [None] * len(texts)
    misses, miss_idx = [], []
    for i, t in enumerate(texts):
        hit = cache_get(t, target, cache_ns)
        if hit is not None:
            results[i] = hit
        else:
            misses.append(t)
            miss_idx.append(i)
    failed_indices = []
    if misses:
        budget = [extra_calls]
        translated, flags = translate_with_retry(misses, target, budget)
        for i, dst, ok in zip(miss_idx, translated, flags):
            results[i] = dst
            if ok:
                # Fallback-to-source results are NOT cached, so the sentence
                # gets retried on the next visit instead of being poisoned.
                cache_put(texts[i], target, dst, cache_ns)
            else:
                failed_indices.append(i)
        if failed_indices:
            _log(
                f"fallback to source: {len(failed_indices)}/{len(misses)} segment(s) "
                f"untranslated (batch of {len(texts)}, target={target})"
            )
    if url:
        # Cache hits are written too, so the console can show the full page.
        # Fallback rows are written as-is: history reflects what was shown,
        # and INSERT OR REPLACE updates them once a retry succeeds.
        history_put_batch(url, title or "", target, texts, results, seqs)
    return {
        "translations": results,
        "cache_hits": len(texts) - len(misses),
        "latency_ms": int((time.monotonic() - t0) * 1000),
        "failed_indices": failed_indices,
    }


# ---------------------------------------------------------------------------
# Image translation (POST /translate-image) — manga/canvas-reader screenshots.
# Uses `claude -p` in stream-json mode so the image can be passed as a base64
# content block on stdin (the CLI has no image flag for plain -p input).
# ---------------------------------------------------------------------------

# Pixel-coordinate prompt (contract sec. 14): telling the model the real
# pixel size and asking for pixel bboxes cut the median center error from
# 142-296% to 6.3% (hit rate 100%) in the bbox_exp experiments. The server
# normalizes the returned pixel bboxes to 0-1000, so the external API shape
# is unchanged.
IMAGE_SYSTEM_TMPL = (
    "你是漫畫圖像翻譯引擎。使用者會給你一張截圖，這張圖片實際尺寸為 {width}x{height} 像素。"
    "找出圖中所有日文文字區塊（對話框、旁白、擬聲詞），"
    "對每一塊輸出一個物件：{{\"text\": 日文原文, \"translation\": 譯文, \"bbox\": [x,y,w,h]}}。"
    "bbox 是像素座標（相對整張圖，原點左上，x 向右 y 向下，w/h 為寬高，"
    "數值不得超過圖片的像素尺寸）。"
    "translation 必須是{target}；目標語言若為台灣繁體中文，必須全部使用繁體字與台灣用語，嚴禁出現任何簡體字。"
    "只輸出一個 JSON 陣列（找不到任何文字時輸出 []），不要輸出任何其他文字、解釋或 markdown 圍欄。"
)

IMAGE_USER_TEXT = "辨識並翻譯這張圖中的所有日文文字區塊。"

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def png_dimensions(image_bytes: bytes):
    """Parse (width, height) from the PNG IHDR chunk (bytes 16-24, two
    big-endian uint32). Returns None for anything that is not a valid PNG."""
    if (
        len(image_bytes) < 24
        or not image_bytes.startswith(PNG_SIGNATURE)
        or image_bytes[12:16] != b"IHDR"
    ):
        return None
    w, h = struct.unpack(">II", image_bytes[16:24])
    if w <= 0 or h <= 0:
        return None
    return w, h


def image_cache_key(image_bytes: bytes, target: str, engine: str) -> str:
    """Whole-image result cache key. The engine ("detector"|"vision") is part
    of the key, so switching CLI_TRANSLATE_IMAGE_MODE can never serve a stale
    other-engine result; pre-engine rows (old key shape) simply never match
    again and are left orphaned (harmless, tiny)."""
    return hashlib.sha256(
        target.encode() + b"\x00" + engine.encode() + b"\x00" + image_bytes
    ).hexdigest()


def image_cache_get(key: str):
    with _db_lock:
        row = _db.execute(
            "SELECT regions_json FROM image_cache WHERE key=?", (key,)
        ).fetchone()
    return json.loads(row[0]) if row else None


def image_cache_put(key: str, target: str, regions: list) -> None:
    with _db_lock:
        _db.execute(
            "INSERT OR REPLACE INTO image_cache VALUES (?,?,?,?)",
            (key, target, json.dumps(regions, ensure_ascii=False), time.time()),
        )
        _db.commit()


def parse_model_json_array(raw: str) -> list:
    """Like parse_model_json but for a JSON array payload (fence-stripping kept)."""
    raw = raw.strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", raw, re.S)
    if m:
        raw = m.group(1).strip()
    try:
        out = json.loads(raw)
    except json.JSONDecodeError:
        m = re.search(r"\[.*\]", raw, re.S)
        if not m:
            raise
        out = json.loads(m.group(0))
    if not isinstance(out, list):
        raise ValueError(f"expected JSON array, got {type(out).__name__}")
    return out


def validate_regions(raw_regions: list, img_w: int, img_h: int) -> list:
    """Per-region validation (contract 3 + 14): the model returns PIXEL bboxes;
    validate against the real pixel bounds, normalize to 0-1000, then apply
    the original 0-1000 check. Malformed regions are dropped, the rest kept."""
    regions = []
    for r in raw_regions:
        if not isinstance(r, dict):
            continue
        text, translation, bbox = r.get("text"), r.get("translation"), r.get("bbox")
        if not (isinstance(text, str) and text.strip()):
            continue
        if not (isinstance(translation, str) and translation.strip()):
            continue
        if not (isinstance(bbox, list) and len(bbox) == 4):
            continue
        if not all(
            isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0
            for v in bbox
        ):
            continue
        x, y, w, h = bbox
        if x > img_w or y > img_h or w > img_w or h > img_h:
            continue
        norm = [
            round(x * 1000 / img_w),
            round(y * 1000 / img_h),
            round(w * 1000 / img_w),
            round(h * 1000 / img_h),
        ]
        if not all(0 <= v <= 1000 for v in norm):
            continue
        regions.append({"text": text, "translation": translation, "bbox": norm})
    return regions


def claude_image_call(image_b64: str, media_type: str, target: str, img_w: int, img_h: int) -> list:
    """One stream-json claude call for an image; returns the validated regions
    (bbox already normalized to 0-1000).

    Raises subprocess.TimeoutExpired or ClaudeCallError on failure (logged,
    same convention as claude_call).
    """
    try:
        return _claude_image_call_raw(image_b64, media_type, target, img_w, img_h)
    except (subprocess.TimeoutExpired, ClaudeCallError) as e:
        _log(
            f"claude_image_call FAILED b64_len={len(image_b64)}: "
            f"{type(e).__name__}: {str(e)[:300]}"
        )
        raise


def _claude_image_call_raw(image_b64: str, media_type: str, target: str, img_w: int, img_h: int) -> list:
    system = IMAGE_SYSTEM_TMPL.format(
        target=TARGET_NAMES.get(target, target), width=img_w, height=img_h
    )
    stdin_line = json.dumps(
        {
            "type": "user",
            "message": {
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": media_type,
                            "data": image_b64,
                        },
                    },
                    {"type": "text", "text": IMAGE_USER_TEXT},
                ],
            },
        },
        ensure_ascii=False,
    )
    proc = subprocess.run(
        [
            CLAUDE_BIN, "-p",
            "--model", IMAGE_MODEL,
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--verbose",
            "--no-session-persistence",
            "--tools", "",
            "--effort", "low",
            "--system-prompt", system,
        ],
        input=stdin_line + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=CLAUDE_TIMEOUT,
        env=_env,
    )
    if proc.returncode != 0:
        raise ClaudeCallError(f"claude exited {proc.returncode}: {proc.stderr[:500]}")
    result_line = None
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict) and obj.get("type") == "result":
            result_line = obj
    if result_line is None:
        raise ClaudeCallError(f"no result line in stream-json output: {proc.stdout[:300]}")
    if result_line.get("is_error"):
        raise ClaudeCallError(f"claude error result: {result_line.get('result')!r:.500}")
    raw = result_line.get("result", "")
    try:
        raw_regions = parse_model_json_array(raw)
    except (json.JSONDecodeError, ValueError) as e:
        raise ClaudeCallError(f"bad model json: {e}") from e
    return validate_regions(raw_regions, img_w, img_h)


# ---------------------------------------------------------------------------
# Local detection sidecar client (contract sec. 15). The sidecar is a
# separate resident process (sidecar/detector.py in the dt_ocr venv); the
# server only talks HTTP to it and never spawns it.
# ---------------------------------------------------------------------------

def detector_health() -> bool:
    try:
        with urllib.request.urlopen(
            DETECTOR_URL + "/health", timeout=DETECTOR_HEALTH_TIMEOUT
        ) as r:
            obj = json.loads(r.read().decode("utf-8"))
        return bool(obj.get("ok")) and bool(obj.get("model_loaded", True))
    except Exception:
        return False


def detector_detect(image_b64: str) -> list:
    """POST the image to the sidecar; raises on 5xx/network/bad payload."""
    req = urllib.request.Request(
        DETECTOR_URL + "/detect",
        data=json.dumps({"image_b64": image_b64}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=DETECTOR_DETECT_TIMEOUT) as r:
        obj = json.loads(r.read().decode("utf-8"))
    blocks = obj.get("blocks")
    return blocks if isinstance(blocks, list) else []


def _norm_bbox_px(bbox, img_w: int, img_h: int) -> list:
    x, y, w, h = bbox
    return [
        max(0, min(1000, round(x * 1000 / img_w))),
        max(0, min(1000, round(y * 1000 / img_h))),
        max(0, min(1000, round(w * 1000 / img_w))),
        max(0, min(1000, round(h * 1000 / img_h))),
    ]


def _translate_detector_blocks(blocks, target, img_w, img_h, url, title):
    """Detector path: filter sfx, translate the OCR texts as ONE text batch
    (1 subscription message/page, reusing translate() and its retry/history
    semantics with the img cache namespace), regions use the bubble bbox.

    Sentences whose translation failed (fallback-to-source) are DROPPED from
    regions -- rendering the source text as a sticker over its own bubble
    would just duplicate the original. The text-level cache never stores
    failed sentences, so the next attempt retries them naturally.

    Returns (regions, n_failed, n_total) or None when no usable blocks remain.
    """
    usable = []
    for b in blocks:
        if not isinstance(b, dict) or b.get("is_sfx"):
            continue
        text, bb = b.get("text"), b.get("bubble_bbox")
        if not (isinstance(text, str) and text.strip()):
            continue
        if not (isinstance(bb, list) and len(bb) == 4):
            continue
        usable.append({"text": text.strip(), "bubble_bbox": bb})
    if not usable:
        return None
    texts = [u["text"] for u in usable]
    tr = translate(
        texts, target, url=url, title=title, cache_ns=IMG_CACHE_NS,
        extra_calls=IMG_EXTRA_CALLS,
    )
    failed = set(tr["failed_indices"])
    regions = [
        {
            "text": u["text"],
            "translation": dst,
            "bbox": _norm_bbox_px(u["bubble_bbox"], img_w, img_h),
        }
        for i, (u, dst) in enumerate(zip(usable, tr["translations"]))
        if i not in failed
    ]
    return regions, len(failed), len(usable)


def translate_image(image_b64: str, media_type: str, target: str, url=None, title=None) -> dict:
    t0 = time.monotonic()
    image_bytes = base64.b64decode(image_b64, validate=True)  # ValueError -> 400 upstream
    dims = png_dimensions(image_bytes)
    if dims is None:
        raise ValueError("unsupported image format")  # -> 400 upstream
    img_w, img_h = dims

    def _ms():
        return int((time.monotonic() - t0) * 1000)

    # --- local detector path (default), with fallback ladder to vision -----
    if IMAGE_MODE == "local":
        key_d = image_cache_key(image_bytes, target, "detector")
        cached = image_cache_get(key_d)
        if cached is not None:
            if url and cached:
                history_put_batch(
                    url, title or "", target,
                    [r["text"] for r in cached],
                    [r["translation"] for r in cached],
                    list(range(len(cached))),
                )
            return {"regions": cached, "cache_hit": True, "latency_ms": _ms(),
                    "failed": False, "engine": "detector"}
        if detector_health():
            blocks = None
            try:
                blocks = detector_detect(image_b64)
            except Exception as e:  # 5xx / network / bad payload
                _log(f"detector /detect FAILED: {type(e).__name__}: {str(e)[:300]}")
            if blocks:
                built = _translate_detector_blocks(blocks, target, img_w, img_h, url, title)
                if built is not None:
                    regions, n_failed, n_total = built
                    if n_failed >= n_total:
                        # every sentence fell back -> same semantics as a
                        # vision failure; nothing cached, retry heals
                        _log(f"detector path: all {n_total} sentence(s) failed "
                             f"to translate -> failed response")
                        return {"regions": [], "failed": True,
                                "error": "translation failed", "engine": "detector"}
                    if n_failed:
                        # partial failure: failed sentences are dropped from
                        # regions (not rendered; retried next time). Not
                        # image-cached so the retry actually happens; the
                        # text-level cache keeps the successful ones.
                        _log(f"detector path: {n_failed}/{n_total} sentence(s) "
                             f"failed to translate, dropped from regions")
                    else:
                        image_cache_put(key_d, target, regions)
                    return {"regions": regions, "cache_hit": False, "latency_ms": _ms(),
                            "failed": False, "engine": "detector"}
                _log("detector returned only sfx/unusable blocks -> vision fallback")
            elif blocks is not None:
                _log("detector found 0 blocks -> vision fallback")
            else:
                _log("detector request failed -> vision fallback")
        else:
            _log("detector sidecar unavailable -> vision fallback")

    # --- claude vision path (mode=vision, or local fallback) ---------------
    key_v = image_cache_key(image_bytes, target, "vision")
    cached = image_cache_get(key_v)
    cache_hit = cached is not None
    if cache_hit:
        regions = cached
    else:
        try:
            regions = claude_image_call(image_b64, media_type, target, img_w, img_h)
        except (subprocess.TimeoutExpired, ClaudeCallError):
            # retry once with the same image; still failing -> failed response
            try:
                regions = claude_image_call(image_b64, media_type, target, img_w, img_h)
            except (subprocess.TimeoutExpired, ClaudeCallError) as e:
                _log(f"translate-image FAILED after retry: {type(e).__name__}")
                # failed results are NOT cached, so the next attempt re-calls
                return {"regions": [], "failed": True, "error": str(e)[:300],
                        "engine": "vision"}
        image_cache_put(key_v, target, regions)
    if url and regions:
        # Reuse the text-history table: src=text, dst=translation, seq=index.
        history_put_batch(
            url,
            title or "",
            target,
            [r["text"] for r in regions],
            [r["translation"] for r in regions],
            list(range(len(regions))),
        )
    return {
        "regions": regions,
        "cache_hit": cache_hit,
        "latency_ms": _ms(),
        "failed": False,
        "engine": "vision",
    }


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS, DELETE")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        parsed = urlsplit(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        if path == "/health":
            self._send(200, {"ok": True, "model": MODEL})
        elif path == "/history/pages":
            self._send(200, {"pages": history_pages()})
        elif path == "/history/entries":
            url = (qs.get("url") or [None])[0]
            if not url:
                return self._send(400, {"error": "url required"})
            target = (qs.get("target") or [None])[0]
            self._send(200, {"entries": history_entries(url, target)})
        else:
            self._send(404, {"error": "not found"})

    def do_DELETE(self):
        parsed = urlsplit(self.path)
        if parsed.path != "/history":
            return self._send(404, {"error": "not found"})
        qs = parse_qs(parsed.query)
        url = (qs.get("url") or [None])[0]
        target = (qs.get("target") or [None])[0]
        try:
            self._send(200, history_delete(url, target))
        except Exception as e:  # surface errors to the extension for debugging
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def do_POST(self):
        if self.path == "/translate-image":
            return self._post_translate_image()
        if self.path != "/translate":
            return self._send(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(length))
            texts = req["texts"]
            target = req.get("target", "zh-TW")
            url = req.get("url") or None
            title = req.get("title") or None
            seqs = req.get("seqs")
            if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
                return self._send(400, {"error": "texts must be a list of strings"})
            if seqs is not None and (
                not isinstance(seqs, list)
                or len(seqs) != len(texts)
                or not all(isinstance(s, int) for s in seqs)
            ):
                seqs = None  # malformed -> fall back to array-index seq
            if not texts:
                return self._send(
                    200,
                    {"translations": [], "cache_hits": 0, "latency_ms": 0, "failed_indices": []},
                )
            self._send(200, translate(texts, target, url=url, title=title, seqs=seqs))
        except Exception as e:  # surface errors to the extension for debugging
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def _post_translate_image(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(length))
            image_b64 = req.get("image_b64")
            media_type = req.get("media_type", "image/png")
            target = req.get("target", "zh-TW")
            url = req.get("url") or None
            title = req.get("title") or None
            if not isinstance(image_b64, str) or not image_b64:
                return self._send(400, {"error": "image_b64 must be a non-empty base64 string"})
            try:
                resp = translate_image(image_b64, media_type, target, url=url, title=title)
            except ValueError as e:
                # "unsupported image format" (non-PNG) or a base64 decode
                # error (binascii.Error subclasses ValueError) -> 400
                return self._send(400, {"error": str(e)})
            self._send(200, resp)
        except Exception as e:  # surface errors to the extension for debugging
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt, *args):
        print(f"[{time.strftime('%H:%M:%S')}] {fmt % args}")


if __name__ == "__main__":
    print(f"cli-translate proxy on http://127.0.0.1:{PORT}  model={MODEL}  db={DB_PATH}")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
