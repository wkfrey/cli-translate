#!/usr/bin/env python3
"""Local detection sidecar: comic-text-detector (onnx) + manga-ocr.

Run with the dedicated venv (see scripts/setup_dt_ocr.ps1 / run_detector.ps1):
    C:\\dt_ocr\\venv\\Scripts\\python.exe sidecar\\detector.py

API (contract design-image-final.md sec. 15):
  GET  /health -> {"ok": true, "model_loaded": bool}
  POST /detect {"image_b64": <base64 png/jpg>} ->
       {"blocks": [{"text_bbox": [x,y,w,h], "bubble_bbox": [x,y,w,h],
                    "text": <japanese>, "is_sfx": bool}, ...]}
       blocks sorted in manga reading order (right-to-left, top-to-bottom),
       all bboxes in PIXELS.

Design:
- Models load once at startup and stay resident (cold load 5-20s, paid once).
- Requests are serialized with a single lock (models are not thread-safe and
  CPU inference gains nothing from concurrency).
- Bubble expansion: floodfill outward from a light seed inside each detected
  text box; gated (area/swallow rules below) and merged (IoU/containment).
- The geometry helpers below are pure stdlib functions so the unit tests
  (test/detector_pure_test.py) can import this module without cv2/torch.

Env knobs: DT_OCR_PORT (8792), DT_OCR_HOME (C:\\dt_ocr), DT_OCR_MODEL,
DT_OCR_CTD_REPO, DT_OCR_GATE_MULT.
"""
import base64
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("DT_OCR_PORT", "8792"))
HOME = os.environ.get("DT_OCR_HOME", r"C:\dt_ocr")
MODEL_PATH = os.environ.get(
    "DT_OCR_MODEL", os.path.join(HOME, "models", "comictextdetector.pt.onnx")
)
CTD_REPO = os.environ.get("DT_OCR_CTD_REPO", os.path.join(HOME, "comic-text-detector"))

OCR_PAD = 10          # px padding around a text box before OCR crop
FLOOD_TOL = 24        # floodfill per-channel tolerance
GATE_IMG_FRAC = 0.15  # flood larger than 15% of the image -> reject
# Contract sec. 15 says 6x the text box; detector text boxes are tight
# vertical text columns (~8-12% of the real bubble area per detector_test
# RESULTS.md), so 6x rejects legitimate bubbles. Tunable; the effective
# default is calibrated by the real-model smoke test and reported.
GATE_TEXT_MULT = float(os.environ.get("DT_OCR_GATE_MULT", "20"))
MERGE_IOU = 0.6       # bubble IoU above this -> merge
EXPAND_PCT = 0.20     # fallback: expand text box by 20% when flood rejected


# ---------------------------------------------------------------------------
# Pure geometry helpers (stdlib only -- unit-testable without models/cv2).
# All bboxes are [x, y, w, h] in pixels.
# ---------------------------------------------------------------------------

def has_kanji(text: str) -> bool:
    """True if the text contains any CJK ideograph. Japanese SFX/onomatopoeia
    are written almost exclusively in kana; dialogue almost always carries
    kanji. Used to override the floodfill sfx gate: a jagged shouting bubble
    whose flood escapes must NOT be dropped as sfx if it reads as dialogue."""
    for ch in text:
        o = ord(ch)
        if 0x4E00 <= o <= 0x9FFF or 0x3400 <= o <= 0x4DBF or 0xF900 <= o <= 0xFAFF:
            return True
    return False


def bbox_area(b) -> float:
    return max(0, b[2]) * max(0, b[3])


def bbox_center(b):
    return (b[0] + b[2] / 2.0, b[1] + b[3] / 2.0)


def bbox_iou(a, b) -> float:
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[0] + a[2], b[0] + b[2]), min(a[1] + a[3], b[1] + b[3])
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    union = bbox_area(a) + bbox_area(b) - inter
    return inter / union if union > 0 else 0.0


def bbox_union(a, b):
    x1, y1 = min(a[0], b[0]), min(a[1], b[1])
    x2 = max(a[0] + a[2], b[0] + b[2])
    y2 = max(a[1] + a[3], b[1] + b[3])
    return [x1, y1, x2 - x1, y2 - y1]


def bbox_contains(outer, inner) -> bool:
    return (
        outer[0] <= inner[0]
        and outer[1] <= inner[1]
        and outer[0] + outer[2] >= inner[0] + inner[2]
        and outer[1] + outer[3] >= inner[1] + inner[3]
    )


def point_in_bbox(pt, b) -> bool:
    return b[0] <= pt[0] <= b[0] + b[2] and b[1] <= pt[1] <= b[1] + b[3]


def clamp_bbox(b, img_w: int, img_h: int):
    x1 = min(max(b[0], 0), img_w)
    y1 = min(max(b[1], 0), img_h)
    x2 = min(max(b[0] + b[2], 0), img_w)
    y2 = min(max(b[1] + b[3], 0), img_h)
    return [x1, y1, max(0, x2 - x1), max(0, y2 - y1)]


def expand_bbox(b, pct: float, img_w: int, img_h: int):
    """Grow a bbox by pct of its own w/h on each side, clamped to the image."""
    dx, dy = b[2] * pct, b[3] * pct
    return clamp_bbox([b[0] - dx, b[1] - dy, b[2] + 2 * dx, b[3] + 2 * dy], img_w, img_h)


def accept_flood(flood_bbox, text_bbox, img_w: int, img_h: int, other_text_centers,
                 img_frac: float = GATE_IMG_FRAC, text_mult: float = None) -> bool:
    """Gate for a floodfill bubble candidate (contract sec. 15):
    reject when the flood grew beyond min(img_frac of the image, text_mult x
    the text box) or when it swallowed another text box's center -- both are
    signals of an unframed/sfx text whose flood escaped into the page."""
    if text_mult is None:
        text_mult = GATE_TEXT_MULT
    limit = min(img_frac * img_w * img_h, text_mult * bbox_area(text_bbox))
    if bbox_area(flood_bbox) > limit:
        return False
    for c in other_text_centers:
        if point_in_bbox(c, flood_bbox):
            return False
    return True


def _reading_key(b, band: int):
    cx, cy = bbox_center(b)
    return (int(cy // band), -cx)


def reading_order(blocks, img_h: int):
    """Manga reading order: row bands top-to-bottom, right-to-left within a
    band. Band height is 1/10 of the image (bubbles in the same visual row
    land in the same band). Sorts by the bubble bbox."""
    band = max(1, img_h // 10)
    return sorted(blocks, key=lambda blk: _reading_key(blk["bubble_bbox"], band))


def merge_blocks(blocks, iou_thr: float = MERGE_IOU):
    """Merge blocks whose bubble bboxes overlap (IoU > iou_thr) or contain
    each other: union both bboxes, concatenate text in reading order within
    the pair (right column first -- vertical Japanese). Repeats until stable."""
    blocks = [dict(b) for b in blocks]
    changed = True
    while changed:
        changed = False
        for i in range(len(blocks)):
            for j in range(i + 1, len(blocks)):
                a, b = blocks[i], blocks[j]
                ab, bb = a["bubble_bbox"], b["bubble_bbox"]
                if (
                    bbox_iou(ab, bb) > iou_thr
                    or bbox_contains(ab, bb)
                    or bbox_contains(bb, ab)
                ):
                    first, second = sorted(
                        (a, b),
                        key=lambda blk: (
                            -bbox_center(blk["text_bbox"])[0],
                            bbox_center(blk["text_bbox"])[1],
                        ),
                    )
                    merged = {
                        "text_bbox": bbox_union(a["text_bbox"], b["text_bbox"]),
                        "bubble_bbox": bbox_union(ab, bb),
                        "text": first["text"] + second["text"],
                        "is_sfx": a["is_sfx"] and b["is_sfx"],
                    }
                    blocks[i] = merged
                    del blocks[j]
                    changed = True
                    break
            if changed:
                break
    return blocks


# ---------------------------------------------------------------------------
# Model-backed pipeline (heavy imports deferred so the pure helpers above
# stay importable from the repo's plain python).
# ---------------------------------------------------------------------------

_lock = threading.Lock()  # serialize /detect: models are not thread-safe
_models = {"loaded": False, "detector": None, "ocr": None, "cv2": None, "np": None}


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def load_models() -> None:
    import sys
    sys.path.insert(0, CTD_REPO)
    import cv2
    import numpy as np
    from inference import TextDetector
    from manga_ocr import MangaOcr
    from PIL import Image

    t0 = time.time()
    _models["detector"] = TextDetector(
        model_path=MODEL_PATH, input_size=1024, device="cpu", act="leaky"
    )
    log(f"comic-text-detector loaded in {time.time() - t0:.1f}s")
    t0 = time.time()
    _models["ocr"] = MangaOcr()
    log(f"manga-ocr loaded in {time.time() - t0:.1f}s")
    _models["cv2"] = cv2
    _models["np"] = np
    _models["Image"] = Image
    _models["loaded"] = True


def _pick_seed(gray, text_bbox):
    """Brightest pixel on a small grid inside the text box -- lands on the
    bubble background between strokes rather than on a dark stroke."""
    x, y, w, h = [int(v) for v in text_bbox]
    best, best_val = (x + w // 2, y + h // 2), -1
    for fy in (0.25, 0.5, 0.75):
        for fx in (0.2, 0.35, 0.5, 0.65, 0.8):
            px = min(max(x + int(w * fx), 0), gray.shape[1] - 1)
            py = min(max(y + int(h * fy), 0), gray.shape[0] - 1)
            v = int(gray[py, px])
            if v > best_val:
                best_val = v
                best = (px, py)
    return best


def _flood_bubble(img, gray, text_bbox):
    """Floodfill from a light seed inside the text box; returns the flooded
    region's bbox (pixels) or None if the fill failed."""
    cv2 = _models["cv2"]
    np = _models["np"]
    h, w = img.shape[:2]
    seed = _pick_seed(gray, text_bbox)
    mask = np.zeros((h + 2, w + 2), np.uint8)
    flags = 4 | cv2.FLOODFILL_MASK_ONLY | (255 << 8)
    try:
        cv2.floodFill(
            img, mask, seed, 0,
            (FLOOD_TOL,) * 3, (FLOOD_TOL,) * 3, flags,
        )
    except cv2.error:
        return None
    m = mask[1:-1, 1:-1]
    ys, xs = np.nonzero(m)
    if len(xs) == 0:
        return None
    x1, y1 = int(xs.min()), int(ys.min())
    return [x1, y1, int(xs.max()) + 1 - x1, int(ys.max()) + 1 - y1]


def detect_blocks(image_bytes: bytes) -> list:
    cv2 = _models["cv2"]
    np = _models["np"]
    Image = _models["Image"]
    img = cv2.imdecode(np.frombuffer(image_bytes, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("could not decode image")
    img_h, img_w = img.shape[:2]
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)

    _, _, blk_list = _models["detector"](img, refine_mode=0, keep_undetected_mask=True)
    text_boxes = []
    for blk in blk_list:
        x1, y1, x2, y2 = [int(v) for v in blk.xyxy]
        text_boxes.append([x1, y1, x2 - x1, y2 - y1])

    # OCR each text box (crop with padding, drop empties)
    raw = []
    for tb in text_boxes:
        x, y, w, h = tb
        cx1, cy1 = max(0, x - OCR_PAD), max(0, y - OCR_PAD)
        cx2, cy2 = min(img_w, x + w + OCR_PAD), min(img_h, y + h + OCR_PAD)
        crop = img[cy1:cy2, cx1:cx2]
        if crop.size == 0:
            continue
        text = _models["ocr"](Image.fromarray(cv2.cvtColor(crop, cv2.COLOR_BGR2RGB)))
        if not (text and text.strip()):
            continue
        raw.append({"text_bbox": tb, "text": text.strip()})

    # Bubble expansion + gate
    centers = [bbox_center(r["text_bbox"]) for r in raw]
    blocks = []
    for i, r in enumerate(raw):
        tb = r["text_bbox"]
        others = centers[:i] + centers[i + 1:]
        flood = _flood_bubble(img, gray, tb)
        if flood is not None and accept_flood(flood, tb, img_w, img_h, others):
            bubble = bbox_union(flood, tb)  # bubble always covers its text
            is_sfx = False
        else:
            # flood escaped (no clean bubble found): treat as sfx UNLESS the
            # OCR text reads as dialogue (has kanji) -- jagged shouting bubbles
            # leak the flood but are still speech, not onomatopoeia.
            bubble = expand_bbox(tb, EXPAND_PCT, img_w, img_h)
            is_sfx = not has_kanji(r["text"])
        blocks.append(
            {"text_bbox": tb, "bubble_bbox": bubble, "text": r["text"], "is_sfx": is_sfx}
        )

    blocks = merge_blocks(blocks)
    blocks = reading_order(blocks, img_h)
    # plain python ints for JSON
    for blk in blocks:
        blk["text_bbox"] = [int(v) for v in blk["text_bbox"]]
        blk["bubble_bbox"] = [int(v) for v in blk["bubble_bbox"]]
    return blocks


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "model_loaded": _models["loaded"]})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/detect":
            return self._send(404, {"error": "not found"})
        if not _models["loaded"]:
            return self._send(503, {"error": "models not loaded"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(length))
            image_bytes = base64.b64decode(req["image_b64"], validate=True)
            t0 = time.monotonic()
            with _lock:  # serialize inference
                blocks = detect_blocks(image_bytes)
            log(f"/detect: {len(blocks)} block(s) in {time.monotonic() - t0:.2f}s")
            self._send(200, {"blocks": blocks})
        except Exception as e:
            log(f"/detect FAILED: {type(e).__name__}: {str(e)[:300]}")
            self._send(500, {"error": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt, *args):
        pass  # quiet; we log detect results explicitly


if __name__ == "__main__":
    log(f"dt-ocr sidecar starting on http://127.0.0.1:{PORT} (loading models...)")
    load_models()
    log(f"dt-ocr sidecar ready on http://127.0.0.1:{PORT}")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
