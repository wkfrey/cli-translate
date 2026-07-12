#!/usr/bin/env python3
"""Real-model smoke test for sidecar/detector.py (local, free, no quota).

Starts the sidecar with the dt_ocr venv python, waits for the models to load
(cold load can take up to ~120s on first HF download), POSTs one image to
/detect and asserts the contract's smoke conditions: blocks > 0, every text
non-empty, bubble_bbox covers text_bbox.

Usage:
    python test/sidecar_smoke_test.py [image_path]
Env: DT_OCR_VENV_PY (default C:\\dt_ocr\\venv\\Scripts\\python.exe)
"""
import base64
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request

TEST_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_DIR = os.path.dirname(TEST_DIR)
DETECTOR = os.path.join(REPO_DIR, "sidecar", "detector.py")
VENV_PY = os.environ.get("DT_OCR_VENV_PY", r"C:\dt_ocr\venv\Scripts\python.exe")

sys.path.insert(0, os.path.join(REPO_DIR, "sidecar"))
import detector as det_mod  # noqa: E402  (pure helpers for the coverage check)

if len(sys.argv) > 1:
    IMG = sys.argv[1]
else:
    print("usage: python test/sidecar_smoke_test.py <image_path>")
    sys.exit(2)

if not os.path.exists(VENV_PY):
    print(f"SKIP: {VENV_PY} not found (run scripts/setup_dt_ocr.ps1 first)")
    sys.exit(2)

_pass = 0
_fail = 0


def check(name, cond, detail=""):
    global _pass, _fail
    if cond:
        _pass += 1
        print(f"PASS: {name}")
    else:
        _fail += 1
        print(f"FAIL: {name}  {detail}")


s = socket.socket()
s.bind(("127.0.0.1", 0))
port = s.getsockname()[1]
s.close()

env = dict(os.environ)
env["DT_OCR_PORT"] = str(port)
# transformers dumps very large config blobs during load; piping stdout
# without draining it would fill the pipe buffer and deadlock the child,
# so send the log to a file instead.
LOG_FILE = os.path.join(TEST_DIR, "sidecar_smoke.log")
_logf = open(LOG_FILE, "w", encoding="utf-8")
proc = subprocess.Popen(
    [VENV_PY, DETECTOR], env=env, stdout=_logf, stderr=subprocess.STDOUT,
)
base = f"http://127.0.0.1:{port}"
try:
    deadline = time.monotonic() + 180
    ready = False
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            break
        try:
            with urllib.request.urlopen(base + "/health", timeout=2) as r:
                h = json.loads(r.read().decode())
            if h.get("ok") and h.get("model_loaded"):
                ready = True
                break
        except Exception:
            time.sleep(1)
    check("sidecar: became healthy with models loaded", ready)
    if not ready:
        raise SystemExit(1)

    with open(IMG, "rb") as f:
        b64 = base64.b64encode(f.read()).decode()
    req = urllib.request.Request(
        base + "/detect",
        data=json.dumps({"image_b64": b64}).encode(),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    t0 = time.monotonic()
    with urllib.request.urlopen(req, timeout=120) as r:
        body = json.loads(r.read().decode())
    dt = time.monotonic() - t0
    blocks = body.get("blocks", [])
    print(f"/detect returned {len(blocks)} block(s) in {dt:.2f}s")
    for blk in blocks:
        print(
            f"  text_bbox={blk['text_bbox']} bubble_bbox={blk['bubble_bbox']} "
            f"is_sfx={blk['is_sfx']} text={blk['text']!r}"
        )
    check("smoke: blocks > 0", len(blocks) > 0, body)
    check("smoke: all text non-empty", all(b.get("text", "").strip() for b in blocks))
    check(
        "smoke: bubble_bbox covers text_bbox",
        all(det_mod.bbox_contains(b["bubble_bbox"], b["text_bbox"]) for b in blocks),
    )
    check(
        "smoke: bubble area >= text area",
        all(
            det_mod.bbox_area(b["bubble_bbox"]) >= det_mod.bbox_area(b["text_bbox"])
            for b in blocks
        ),
    )
    n_bubbles = sum(1 for b in blocks if not b["is_sfx"])
    print(f"non-sfx bubbles: {n_bubbles}/{len(blocks)}")
finally:
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    _logf.close()
    if _fail:
        with open(LOG_FILE, encoding="utf-8", errors="replace") as f:
            tail = f.read()[-1500:]
        print("--- sidecar log (tail) ---")
        print(tail)

print(f"\n{_pass} passed, {_fail} failed")
sys.exit(1 if _fail else 0)
