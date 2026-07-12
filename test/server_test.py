#!/usr/bin/env python3
"""Self-test for server.py against a stub `claude` CLI -- no subscription
usage. Run with: python test/server_test.py

Exercises: normal translate, missing-key backfill, fence-wrapped output,
all-JSON-bad halving retry, /translate with url -> /history/pages and
/history/entries (seq correctness), DELETE /history?url= clearing both
history and cache, DELETE /history (no url), and the translations-length
invariant.
"""
import json
import os
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_DIR = os.path.dirname(TEST_DIR)

# --- env must be set BEFORE importing server.py: CLAUDE_BIN/DB_PATH are
# module-level constants resolved at import time, and server._env (the dict
# handed to every subprocess call) is snapshotted from os.environ once at
# import time too. The stub reads its *scenario* from the control file's
# *contents* at each invocation, so only the control-file path needs to be
# fixed up front; its contents can change per test case.
_tmp = tempfile.mkdtemp(prefix="cli_translate_test_")
CONTROL_PATH = os.path.join(_tmp, "scenario.txt")
LOG_PATH = os.path.join(_tmp, "calls.log")
DB_PATH = os.path.join(_tmp, "test_cache.sqlite3")


def set_scenario(name: str) -> None:
    with open(CONTROL_PATH, "w", encoding="utf-8") as f:
        f.write(name)


def _free_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


SIDECAR_PORT = _free_port()  # stub detection sidecar (section 9)

set_scenario("normal")
os.environ["CLI_TRANSLATE_CLAUDE_BIN"] = os.path.join(TEST_DIR, "stub_claude.cmd")
os.environ["CLI_TRANSLATE_STUB_CONTROL"] = CONTROL_PATH
os.environ["CLI_TRANSLATE_STUB_LOG"] = LOG_PATH
os.environ["CLI_TRANSLATE_DB_PATH"] = DB_PATH
os.environ["CLI_TRANSLATE_PORT"] = "0"  # unused (we build the server ourselves)
os.environ["DT_OCR_PORT"] = str(SIDECAR_PORT)  # DETECTOR_URL resolved at import

sys.path.insert(0, REPO_DIR)
import server  # noqa: E402  (must import after env setup above)


# ---------------------------------------------------------------------------
# tiny test harness
# ---------------------------------------------------------------------------
_pass = 0
_fail = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global _pass, _fail
    if cond:
        _pass += 1
        print(f"PASS: {name}")
    else:
        _fail += 1
        print(f"FAIL: {name}  {detail}")


# ---------------------------------------------------------------------------
# start the server in-process against a free port
# ---------------------------------------------------------------------------
def free_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


PORT = free_port()
httpd = server.ThreadingHTTPServer(("127.0.0.1", PORT), server.Handler)
thread = threading.Thread(target=httpd.serve_forever, daemon=True)
thread.start()
BASE = f"http://127.0.0.1:{PORT}"


def wait_ready(timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"{BASE}/health", timeout=1) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.1)
    raise RuntimeError("server did not become ready")


def http_json(method: str, path: str, payload=None) -> dict:
    data = None
    headers = {"Content-Type": "application/json"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(f"{BASE}{path}", data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return json.loads(e.read().decode("utf-8"))


def q(url: str) -> str:
    return urllib.parse.quote(url, safe="")


wait_ready()

# ---------------------------------------------------------------------------
# 1. normal translate (stub returns full unfenced JSON)
# ---------------------------------------------------------------------------
set_scenario("normal")
r = http_json("POST", "/translate", {"texts": ["a", "b", "c"], "target": "zh-TW"})
check("normal: translations", r.get("translations") == ["TR:a", "TR:b", "TR:c"], r)
check("normal: cache_hits first call", r.get("cache_hits") == 0, r)
check("normal: length invariant", len(r.get("translations", [])) == 3, r)
check("normal: failed_indices empty", r.get("failed_indices") == [], r)

r2 = http_json("POST", "/translate", {"texts": ["a", "b", "c"], "target": "zh-TW"})
check("normal: second call is all cache hits", r2.get("cache_hits") == 3, r2)
check("normal: cached translations unchanged", r2.get("translations") == ["TR:a", "TR:b", "TR:c"], r2)
check("normal: failed_indices empty on cache hits", r2.get("failed_indices") == [], r2)

# ---------------------------------------------------------------------------
# 2. missing key -> backfill once
# ---------------------------------------------------------------------------
set_scenario("missing_key")
r = http_json("POST", "/translate", {"texts": ["x", "y"], "target": "zh-TW"})
check("missing_key: full result after backfill", r.get("translations") == ["TR:x", "TR:y"], r)
check("missing_key: length invariant", len(r.get("translations", [])) == 2, r)
check("missing_key: failed_indices empty (backfill succeeded)", r.get("failed_indices") == [], r)

# ---------------------------------------------------------------------------
# 3. fence-wrapped output
# ---------------------------------------------------------------------------
set_scenario("fence")
r = http_json("POST", "/translate", {"texts": ["p", "q"], "target": "zh-TW"})
check("fence: stripped and parsed", r.get("translations") == ["TR:p", "TR:q"], r)

# ---------------------------------------------------------------------------
# 4. JSON always bad -> halve, retry once, fall back to source text
# ---------------------------------------------------------------------------
set_scenario("bad_json")
open(LOG_PATH, "w").close()  # reset call log
texts4 = ["m1", "m2", "m3", "m4"]
r = http_json("POST", "/translate", {"texts": texts4, "target": "zh-TW"})
check("bad_json: falls back to source text", r.get("translations") == texts4, r)
check("bad_json: length invariant", len(r.get("translations", [])) == 4, r)
check("bad_json: failed_indices lists every index", r.get("failed_indices") == [0, 1, 2, 3], r)
with open(LOG_PATH, encoding="utf-8") as f:
    call_count = sum(1 for _ in f)
# contract: initial call (size 4) + 2 halves (size 2 each) = 3 subprocess
# calls, depth capped at 1 so no further halving; well within the budget of
# 3 extra calls (2 used here).
check("bad_json: exactly 3 subprocess calls (1 initial + 2 halves)", call_count == 3, f"got {call_count}")

# odd-sized batch to exercise uneven halving, still must preserve length
set_scenario("bad_json")
open(LOG_PATH, "w").close()  # reset call log
texts5 = ["n1", "n2", "n3", "n4", "n5"]
r = http_json("POST", "/translate", {"texts": texts5, "target": "ja"})
check("bad_json odd batch: falls back to source text", r.get("translations") == texts5, r)
check("bad_json odd batch: length invariant", len(r.get("translations", [])) == 5, r)
check("bad_json odd batch: failed_indices lists every index", r.get("failed_indices") == [0, 1, 2, 3, 4], r)
with open(LOG_PATH, encoding="utf-8") as f:
    call_count5 = sum(1 for _ in f)
# initial call (size 5) + halves of size 2 and 3, depth capped at 1 -> 3 calls
check("bad_json odd batch: exactly 3 subprocess calls", call_count5 == 3, f"got {call_count5}")

# ---------------------------------------------------------------------------
# 4b. regression: fallback-to-source results must NOT be cached.
# After the bad_json request above fell back, switching the stub to normal
# and re-POSTing the same sentences must actually re-translate them
# (cache_hits == 0, stub translations returned) instead of serving the
# poisoned source text from cache forever.
# ---------------------------------------------------------------------------
set_scenario("normal")
r = http_json("POST", "/translate", {"texts": texts4, "target": "zh-TW"})
check("fallback not cached: cache_hits == 0 on retry", r.get("cache_hits") == 0, r)
check(
    "fallback not cached: retry really translates",
    r.get("translations") == ["TR:" + t for t in texts4],
    r,
)
check("fallback not cached: failed_indices empty on retry", r.get("failed_indices") == [], r)

# ---------------------------------------------------------------------------
# 4c. failed_indices maps to the ORIGINAL texts indices, not the miss-batch
# ones: "a" is already cached (test 1), "mix_fail" fails under bad_json ->
# only index 1 must be reported.
# ---------------------------------------------------------------------------
set_scenario("bad_json")
r = http_json("POST", "/translate", {"texts": ["a", "mix_fail"], "target": "zh-TW"})
check("mixed: cache hit survives bad_json", r.get("translations", [None])[0] == "TR:a", r)
check("mixed: failed_indices maps to request index", r.get("failed_indices") == [1], r)

# ---------------------------------------------------------------------------
# 5. /translate with url -> history/pages + history/entries, seq correctness
# ---------------------------------------------------------------------------
set_scenario("normal")
PAGE_URL = "http://example.com/page?a=1"
r = http_json(
    "POST",
    "/translate",
    {
        "texts": ["h1", "h2"],
        "target": "zh-TW",
        "url": PAGE_URL,
        "title": "Page Title",
        "seqs": [5, 2],
    },
)
check("history write: translations ok", r.get("translations") == ["TR:h1", "TR:h2"], r)

pages = http_json("GET", "/history/pages")["pages"]
page = next((p for p in pages if p["url"] == PAGE_URL), None)
check("history/pages: page present", page is not None, pages)
if page:
    check("history/pages: count", page["count"] == 2, page)
    check("history/pages: title", page["title"] == "Page Title", page)

entries = http_json("GET", f"/history/entries?url={q(PAGE_URL)}")["entries"]
check("history/entries: count", len(entries) == 2, entries)
if len(entries) == 2:
    check("history/entries: seq ASC order", [e["seq"] for e in entries] == [2, 5], entries)
    check("history/entries: seq=2 is h2", entries[0]["src"] == "h2" and entries[0]["dst"] == "TR:h2", entries[0])
    check("history/entries: seq=5 is h1", entries[1]["src"] == "h1" and entries[1]["dst"] == "TR:h1", entries[1])

# cache-hit sentences must still be recorded (re-POST same texts/url; now cached)
r3 = http_json(
    "POST",
    "/translate",
    {"texts": ["h1", "h2"], "target": "zh-TW", "url": PAGE_URL, "title": "Page Title", "seqs": [5, 2]},
)
check("history write on cache hit: cache_hits==2", r3.get("cache_hits") == 2, r3)
entries2 = http_json("GET", f"/history/entries?url={q(PAGE_URL)}")["entries"]
check("history write on cache hit: still 2 rows (dedup by PK)", len(entries2) == 2, entries2)

# ---------------------------------------------------------------------------
# 6. DELETE /history?url= clears both history and cache
# ---------------------------------------------------------------------------
d = http_json("DELETE", f"/history?url={q(PAGE_URL)}")
check("DELETE /history?url=: deleted_history", d.get("deleted_history") == 2, d)
check("DELETE /history?url=: deleted_cache", d.get("deleted_cache") == 2, d)

entries3 = http_json("GET", f"/history/entries?url={q(PAGE_URL)}")["entries"]
check("DELETE /history?url=: entries now empty", entries3 == [], entries3)

r4 = http_json("POST", "/translate", {"texts": ["h1", "h2"], "target": "zh-TW"})
check("DELETE /history?url=: cache actually purged (cache_hits==0)", r4.get("cache_hits") == 0, r4)

# ---------------------------------------------------------------------------
# 7. DELETE /history (no url) wipes all history, leaves cache alone
# ---------------------------------------------------------------------------
set_scenario("normal")
http_json("POST", "/translate", {"texts": ["z1"], "target": "zh-TW", "url": "http://example.com/other"})
before_pages = http_json("GET", "/history/pages")["pages"]
check("wipe-all setup: at least one page exists", len(before_pages) >= 1, before_pages)

d2 = http_json("DELETE", "/history")
check("DELETE /history (no url): deleted_history > 0", d2.get("deleted_history", 0) > 0, d2)
check("DELETE /history (no url): no deleted_cache key", "deleted_cache" not in d2, d2)

after_pages = http_json("GET", "/history/pages")["pages"]
check("DELETE /history (no url): pages now empty", after_pages == [], after_pages)

# cache from step 7's translate is untouched by the history-only wipe
r5 = http_json("POST", "/translate", {"texts": ["z1"], "target": "zh-TW"})
check("DELETE /history (no url): cache untouched (cache_hits==1)", r5.get("cache_hits") == 1, r5)

# ---------------------------------------------------------------------------
# 8. POST /translate-image, claude VISION engine (stub stream-json mode;
#    contract design-image 2-4, 6 and 14: stub returns PIXEL bboxes, server
#    normalizes to 0-1000). Forced to vision mode here; the local-detector
#    mode (default) is covered in section 9.
# ---------------------------------------------------------------------------
import base64  # noqa: E402
import struct  # noqa: E402
import zlib  # noqa: E402

server.IMAGE_MODE = "vision"

# The stub returns pixel bboxes authored for an 800x1200 image; these are
# the same regions after server-side 0-1000 normalization.
VALID_REGIONS = [
    {"text": "こんにちは", "translation": "你好", "bbox": [100, 200, 300, 80]},
    {"text": "ありがとう", "translation": "謝謝", "bbox": [50, 600, 400, 100]},
]

IMG_W, IMG_H = 800, 1200


def fake_png(seed: str, w: int = IMG_W, h: int = IMG_H) -> bytes:
    """Minimal PNG-shaped bytes: real signature + valid IHDR (all the server
    parses for W/H) + a seed tail so each test image gets a distinct cache key."""
    ihdr_data = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)
    ihdr = (
        struct.pack(">I", len(ihdr_data))
        + b"IHDR"
        + ihdr_data
        + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr_data))
    )
    return b"\x89PNG\r\n\x1a\n" + ihdr + f"fake-image-{seed}".encode()


def img_b64(seed: str, w: int = IMG_W, h: int = IMG_H) -> str:
    return base64.b64encode(fake_png(seed, w, h)).decode()


def stub_calls() -> int:
    with open(LOG_PATH, encoding="utf-8") as f:
        return sum(1 for _ in f)


# 8.1 normal
set_scenario("img_normal")
open(LOG_PATH, "w").close()
B1 = img_b64("one")
r = http_json("POST", "/translate-image", {"image_b64": B1, "media_type": "image/png", "target": "zh-TW"})
check("img normal: regions", r.get("regions") == VALID_REGIONS, r)
check("img normal: cache_hit false", r.get("cache_hit") is False, r)
check("img normal: failed false", r.get("failed") is False, r)
check("img normal: engine=vision", r.get("engine") == "vision", r)
check("img normal: 1 stub call", stub_calls() == 1, stub_calls())

# 8.2 image cache hit (same image+target -> no new stub call)
r = http_json("POST", "/translate-image", {"image_b64": B1, "media_type": "image/png", "target": "zh-TW"})
check("img cache: cache_hit true", r.get("cache_hit") is True, r)
check("img cache: regions preserved", r.get("regions") == VALID_REGIONS, r)
check("img cache: no extra stub call", stub_calls() == 1, stub_calls())

# 8.3 fence-wrapped result
set_scenario("img_fence")
r = http_json("POST", "/translate-image", {"image_b64": img_b64("two"), "target": "zh-TW"})
check("img fence: stripped and parsed", r.get("regions") == VALID_REGIONS, r)

# 8.4 bad JSON -> one retry -> failed:true; failed result must NOT be cached
set_scenario("img_bad_json")
open(LOG_PATH, "w").close()
B3 = img_b64("three")
r = http_json("POST", "/translate-image", {"image_b64": B3, "target": "zh-TW"})
check("img bad_json: failed true", r.get("failed") is True, r)
check("img bad_json: regions empty", r.get("regions") == [], r)
check("img bad_json: error message present", bool(r.get("error")), r)
check("img bad_json: exactly 2 stub calls (1 + 1 retry)", stub_calls() == 2, stub_calls())

set_scenario("img_normal")
r = http_json("POST", "/translate-image", {"image_b64": B3, "target": "zh-TW"})
check("img failed not cached: cache_hit false on retry", r.get("cache_hit") is False, r)
check("img failed not cached: retry succeeds", r.get("regions") == VALID_REGIONS and r.get("failed") is False, r)

# 8.5 flaky: 1st call bad, retry succeeds -> success in one request
set_scenario("img_flaky")
counter_path = CONTROL_PATH + ".counter"
if os.path.exists(counter_path):
    os.remove(counter_path)
open(LOG_PATH, "w").close()
r = http_json("POST", "/translate-image", {"image_b64": img_b64("four"), "target": "zh-TW"})
check("img flaky: retry rescues the request", r.get("regions") == VALID_REGIONS and r.get("failed") is False, r)
check("img flaky: exactly 2 stub calls", stub_calls() == 2, stub_calls())

# 8.6 per-region validation: malformed regions dropped, valid one kept
set_scenario("img_bad_regions")
r = http_json("POST", "/translate-image", {"image_b64": img_b64("five"), "target": "zh-TW"})
check("img validation: only the valid region survives", r.get("regions") == [VALID_REGIONS[0]], r)
check("img validation: not a batch failure", r.get("failed") is False, r)

# 8.7 history write: url given -> regions land in the shared history table
set_scenario("img_normal")
IMG_URL = "http://example.com/manga-page-1"
r = http_json(
    "POST",
    "/translate-image",
    {"image_b64": img_b64("six"), "target": "zh-TW", "url": IMG_URL, "title": "Manga P1"},
)
check("img history: request ok", r.get("failed") is False, r)
entries_img = http_json("GET", f"/history/entries?url={q(IMG_URL)}")["entries"]
check("img history: 2 entries", len(entries_img) == 2, entries_img)
if len(entries_img) == 2:
    check("img history: seq 0/1", [e["seq"] for e in entries_img] == [0, 1], entries_img)
    check(
        "img history: src/dst from regions",
        entries_img[0]["src"] == "こんにちは" and entries_img[0]["dst"] == "你好",
        entries_img[0],
    )
pages_img = http_json("GET", "/history/pages")["pages"]
check("img history: page card present", any(p["url"] == IMG_URL and p["title"] == "Manga P1" for p in pages_img), pages_img)

# 8.8 invalid base64 -> 400
r = http_json("POST", "/translate-image", {"image_b64": "!!!not-base64!!!", "target": "zh-TW"})
check("img bad b64: 400 error surfaced", "error" in r and "regions" not in r, r)

# 8.9 non-PNG bytes -> 400 "unsupported image format" (contract 14)
r = http_json(
    "POST",
    "/translate-image",
    {"image_b64": base64.b64encode(b"GIF89a definitely not a png").decode(), "target": "zh-TW"},
)
check("img non-png: 400", "regions" not in r, r)
check("img non-png: unsupported image format message", r.get("error") == "unsupported image format", r)

# 8.10 normalization really uses the image's own dimensions: same stub pixel
# bboxes against a 400x600 image must normalize differently ([80,240,240,96]
# -> [200,400,600,160]) and the second stub region ([40,720,...], y=720 >
# H=600) must be dropped by the pixel-bounds check.
set_scenario("img_normal")
r = http_json("POST", "/translate-image", {"image_b64": img_b64("seven", w=400, h=600), "target": "zh-TW"})
check(
    "img normalization: scales by actual WxH",
    r.get("regions") == [{"text": "こんにちは", "translation": "你好", "bbox": [200, 400, 600, 160]}],
    r,
)
check("img normalization: out-of-bounds pixel region dropped", len(r.get("regions", [])) == 1, r)

# ---------------------------------------------------------------------------
# 9. Local detector mode (contract sec. 15): stub sidecar, full local flow,
#    fallback ladder, cache namespace isolation, engine-keyed image cache.
# ---------------------------------------------------------------------------
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer  # noqa: E402

SIDECAR = {"scenario": "normal", "detect_calls": 0}

# Pixel blocks authored for the 800x1200 fake PNG; the sfx block must be
# filtered out, bubbles normalized to 0-1000.
SIDECAR_BLOCKS = [
    {"text_bbox": [100, 100, 80, 160], "bubble_bbox": [80, 80, 160, 220], "text": "こんにちは", "is_sfx": False},
    {"text_bbox": [500, 300, 60, 120], "bubble_bbox": [480, 280, 120, 180], "text": "さようなら", "is_sfx": False},
    {"text_bbox": [300, 900, 50, 50], "bubble_bbox": [290, 890, 70, 70], "text": "ドカーン", "is_sfx": True},
]
EXPECTED_LOCAL_REGIONS = [
    {"text": "こんにちは", "translation": "TR:こんにちは", "bbox": [100, 67, 200, 183]},
    {"text": "さようなら", "translation": "TR:さようなら", "bbox": [600, 233, 150, 150]},
]

# "partial" scenario blocks: one sentence that will be an img-ns text-cache
# hit (succeeds even under the bad_json claude stub) plus one fresh sentence
# that the bad_json stub fails on -> partial translation failure.
SIDECAR_BLOCKS_PARTIAL = [
    {"text_bbox": [100, 100, 80, 160], "bubble_bbox": [80, 80, 160, 220], "text": "こんにちは", "is_sfx": False},
    {"text_bbox": [500, 300, 60, 120], "bubble_bbox": [480, 280, 120, 180], "text": "はじめまして", "is_sfx": False},
]


class StubSidecarHandler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            if SIDECAR["scenario"] == "unhealthy":
                self._send(200, {"ok": False, "model_loaded": False})
            else:
                self._send(200, {"ok": True, "model_loaded": True})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/detect":
            return self._send(404, {"error": "not found"})
        SIDECAR["detect_calls"] += 1
        if SIDECAR["scenario"] == "error500":
            return self._send(500, {"error": "boom"})
        if SIDECAR["scenario"] == "empty":
            return self._send(200, {"blocks": []})
        if SIDECAR["scenario"] == "partial":
            return self._send(200, {"blocks": SIDECAR_BLOCKS_PARTIAL})
        self._send(200, {"blocks": SIDECAR_BLOCKS})

    def log_message(self, fmt, *args):
        pass


sidecar_httpd = ThreadingHTTPServer(("127.0.0.1", SIDECAR_PORT), StubSidecarHandler)
threading.Thread(target=sidecar_httpd.serve_forever, daemon=True).start()

server.IMAGE_MODE = "local"
set_scenario("normal")  # stub claude TEXT mode for the batch translation

# 9.1 full local flow
open(LOG_PATH, "w").close()
L1 = img_b64("local-one")
L1_URL = "http://example.com/manga-local-1"
r = http_json(
    "POST", "/translate-image",
    {"image_b64": L1, "target": "zh-TW", "url": L1_URL, "title": "Local P1"},
)
check("local: engine=detector", r.get("engine") == "detector", r)
check("local: failed false", r.get("failed") is False, r)
check("local: cache_hit false", r.get("cache_hit") is False, r)
check("local: sfx filtered + bubble bbox normalized", r.get("regions") == EXPECTED_LOCAL_REGIONS, r)
check("local: 1 sidecar detect call", SIDECAR["detect_calls"] == 1, SIDECAR)
check("local: 1 claude text call for the whole page", stub_calls() == 1, stub_calls())
entries_l = http_json("GET", f"/history/entries?url={q(L1_URL)}")["entries"]
check("local: history written from OCR texts", len(entries_l) == 2 and entries_l[0]["src"] == "こんにちは"
      and entries_l[0]["dst"] == "TR:こんにちは", entries_l)

# 9.2 image_cache hit (engine-keyed): repeat -> no sidecar, no claude
r = http_json("POST", "/translate-image", {"image_b64": L1, "target": "zh-TW"})
check("local cache: cache_hit true", r.get("cache_hit") is True, r)
check("local cache: engine=detector", r.get("engine") == "detector", r)
check("local cache: regions preserved", r.get("regions") == EXPECTED_LOCAL_REGIONS, r)
check("local cache: no extra sidecar call", SIDECAR["detect_calls"] == 1, SIDECAR)
check("local cache: no extra claude call", stub_calls() == 1, stub_calls())

# 9.3a namespace isolation, img -> DOM: "こんにちは" is cached in the img
# namespace only; the DOM pipeline must MISS and call claude itself.
r = http_json("POST", "/translate", {"texts": ["こんにちは"], "target": "zh-TW"})
check("ns isolation: DOM /translate does not hit img-ns cache", r.get("cache_hits") == 0, r)
check("ns isolation: DOM still translates fine", r.get("translations") == ["TR:こんにちは"], r)

# 9.3b namespace isolation, DOM -> img: new image, same OCR texts -> img-ns
# text cache (written in 9.1) serves both without any claude call.
calls_before = stub_calls()
L2 = img_b64("local-two")
r = http_json("POST", "/translate-image", {"image_b64": L2, "target": "zh-TW"})
check("ns isolation: img text-cache reused (no claude call)", stub_calls() == calls_before, stub_calls())
check("ns isolation: img regions still complete", r.get("regions") == EXPECTED_LOCAL_REGIONS, r)
check("ns isolation: fresh image not image-cache hit", r.get("cache_hit") is False, r)

# 9.4 DELETE /history?url= purges the text cache in BOTH namespaces:
# 2 img-ns rows (from 9.1) + 1 plain-ns row ("こんにちは" cached by the DOM
# call in 9.3a) = 3.
d = http_json("DELETE", f"/history?url={q(L1_URL)}")
check("local delete: history rows", d.get("deleted_history") == 2, d)
check("local delete: cache purged in both namespaces", d.get("deleted_cache") == 3, d)

# 9.5 fallback ladder
SIDECAR["scenario"] = "unhealthy"
r = http_json("POST", "/translate-image", {"image_b64": img_b64("fb-unhealthy"), "target": "zh-TW"})
check("fallback unhealthy: engine=vision", r.get("engine") == "vision", r)
check("fallback unhealthy: vision regions served", r.get("regions") == VALID_REGIONS, r)

SIDECAR["scenario"] = "error500"
r = http_json("POST", "/translate-image", {"image_b64": img_b64("fb-500"), "target": "zh-TW"})
check("fallback 500: engine=vision", r.get("engine") == "vision", r)

SIDECAR["scenario"] = "empty"
r = http_json("POST", "/translate-image", {"image_b64": img_b64("fb-empty"), "target": "zh-TW"})
check("fallback 0 blocks: engine=vision", r.get("engine") == "vision", r)

# 9.6 mode switch never serves the other engine's cached result: L1 is
# cached under the detector engine; vision mode must recompute.
SIDECAR["scenario"] = "normal"
server.IMAGE_MODE = "vision"
r = http_json("POST", "/translate-image", {"image_b64": L1, "target": "zh-TW"})
check("engine key: vision mode misses detector cache", r.get("cache_hit") is False, r)
check("engine key: engine=vision after switch", r.get("engine") == "vision", r)
check("engine key: vision result, not detector regions", r.get("regions") == VALID_REGIONS, r)
server.IMAGE_MODE = "local"

# 9.7 detector path, ALL sentences fail to translate -> failed:true, nothing
# cached, retry heals. (Both texts were purged from the img-ns cache in 9.4,
# so the bad_json claude stub fails every sentence.)
set_scenario("bad_json")
F1 = img_b64("fail-all")
r = http_json("POST", "/translate-image", {"image_b64": F1, "target": "zh-TW"})
check("local all-fail: failed true", r.get("failed") is True, r)
check("local all-fail: regions empty", r.get("regions") == [], r)
check("local all-fail: error message", r.get("error") == "translation failed", r)
check("local all-fail: engine=detector", r.get("engine") == "detector", r)

set_scenario("normal")
r = http_json("POST", "/translate-image", {"image_b64": F1, "target": "zh-TW"})
check("local all-fail: not image-cached (retry recomputes)", r.get("cache_hit") is False, r)
check("local all-fail: retry heals fully", r.get("regions") == EXPECTED_LOCAL_REGIONS
      and r.get("failed") is False, r)

# 9.8 detector path, PARTIAL failure: "こんにちは" hits the img-ns text cache
# (written by the 9.7 retry), "はじめまして" fails under bad_json -> the
# failed sentence is dropped from regions, response stays failed:false.
SIDECAR["scenario"] = "partial"
set_scenario("bad_json")
P1 = img_b64("fail-partial")
r = http_json("POST", "/translate-image", {"image_b64": P1, "target": "zh-TW"})
check("local partial: failed false", r.get("failed") is False, r)
check("local partial: only the successful sentence in regions",
      r.get("regions") == [EXPECTED_LOCAL_REGIONS[0]], r)
check("local partial: region count correct", len(r.get("regions", [])) == 1, r)

r = http_json("POST", "/translate-image", {"image_b64": P1, "target": "zh-TW"})
check("local partial: not image-cached (retry possible)", r.get("cache_hit") is False, r)

SIDECAR["scenario"] = "normal"
set_scenario("normal")

# 9.9 sidecar connection refused (process gone) -> vision fallback
sidecar_httpd.shutdown()
r = http_json("POST", "/translate-image", {"image_b64": img_b64("fb-refused"), "target": "zh-TW"})
check("fallback conn-refused: engine=vision", r.get("engine") == "vision", r)
check("fallback conn-refused: failed false", r.get("failed") is False, r)

# ---------------------------------------------------------------------------
httpd.shutdown()
print(f"\n{_pass} passed, {_fail} failed")
sys.exit(1 if _fail else 0)
