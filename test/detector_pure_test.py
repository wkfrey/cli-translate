#!/usr/bin/env python3
"""Unit tests for sidecar/detector.py's pure geometry helpers.

Runs with the repo's plain python (no cv2/torch/models needed):
    python test/detector_pure_test.py
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sidecar"))
import detector  # noqa: E402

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


# --- bbox_iou -------------------------------------------------------------
check("iou: identical boxes = 1", detector.bbox_iou([0, 0, 10, 10], [0, 0, 10, 10]) == 1.0)
check("iou: disjoint boxes = 0", detector.bbox_iou([0, 0, 10, 10], [20, 20, 5, 5]) == 0.0)
iou = detector.bbox_iou([0, 0, 10, 10], [5, 0, 10, 10])
check("iou: half overlap = 1/3", abs(iou - 1 / 3) < 1e-9, iou)
check("iou: zero-area box = 0", detector.bbox_iou([0, 0, 0, 0], [0, 0, 10, 10]) == 0.0)

# --- bbox_union / contains --------------------------------------------------
check("union: covers both", detector.bbox_union([0, 0, 10, 10], [20, 5, 10, 10]) == [0, 0, 30, 15])
check("contains: inner yes", detector.bbox_contains([0, 0, 100, 100], [10, 10, 20, 20]))
check("contains: overlap-not-contain no", not detector.bbox_contains([0, 0, 100, 100], [90, 90, 20, 20]))
check("contains: equal boxes yes", detector.bbox_contains([1, 2, 3, 4], [1, 2, 3, 4]))

# --- expand_bbox / clamp ----------------------------------------------------
e = detector.expand_bbox([100, 100, 100, 50], 0.2, 1000, 1000)
check("expand: 20% each side", e == [80, 90, 140, 70], e)
e = detector.expand_bbox([0, 0, 100, 100], 0.2, 1000, 1000)
check("expand: clamps at origin", e == [0, 0, 120, 120], e)
e = detector.expand_bbox([950, 950, 100, 100], 0.2, 1000, 1000)
check("expand: clamps at image edge", e == [930, 930, 70, 70], e)

# --- accept_flood gate ------------------------------------------------------
# text box 100x50 (area 5000) in a 1000x1000 image (area 1e6, 15% = 150000)
TB = [400, 400, 100, 50]
ok = detector.accept_flood([350, 350, 250, 160], TB, 1000, 1000, [], text_mult=20)
check("gate: reasonable bubble accepted (40000 < 20x5000)", ok)
ok = detector.accept_flood([0, 0, 500, 400], TB, 1000, 1000, [], text_mult=20)
check("gate: flood > 20x text area rejected", not ok)
ok = detector.accept_flood([0, 0, 450, 400], TB, 1000, 1000, [], text_mult=100)
check("gate: flood > 15% of image rejected even with huge mult", not ok)
ok = detector.accept_flood([350, 350, 250, 160], TB, 1000, 1000, [(360, 360)], text_mult=20)
check("gate: swallowing another text center rejected", not ok)
ok = detector.accept_flood([350, 350, 250, 160], TB, 1000, 1000, [(50, 50)], text_mult=20)
check("gate: distant other center still accepted", ok)

# --- merge_blocks -----------------------------------------------------------
def blk(tb, bb, text, sfx=False):
    return {"text_bbox": tb, "bubble_bbox": bb, "text": text, "is_sfx": sfx}

# high-IoU pair merges; text concatenated right column first
a = blk([120, 10, 20, 80], [100, 0, 100, 100], "うそ")
b = blk([60, 10, 20, 80], [95, 5, 100, 100], "でしょ")
m = detector.merge_blocks([a, b])
check("merge: IoU>0.6 pair merged", len(m) == 1, m)
if len(m) == 1:
    check("merge: union bubble", m[0]["bubble_bbox"] == [95, 0, 105, 105], m[0])
    check("merge: text right-column-first", m[0]["text"] == "うそでしょ", m[0]["text"])
    check("merge: non-sfx wins", m[0]["is_sfx"] is False)

# containment merges even at low IoU
big = blk([10, 10, 30, 30], [0, 0, 200, 200], "外")
small = blk([50, 50, 10, 10], [40, 40, 30, 30], "内")
m = detector.merge_blocks([big, small])
check("merge: containment merged", len(m) == 1 and m[0]["bubble_bbox"] == [0, 0, 200, 200], m)

# disjoint blocks stay separate
c = blk([500, 500, 20, 20], [490, 490, 60, 60], "別")
m = detector.merge_blocks([a, c])
check("merge: disjoint untouched", len(m) == 2, m)

# chain merge terminates and collapses transitively
x1 = blk([0, 0, 10, 10], [0, 0, 100, 100], "一")
x2 = blk([1, 1, 10, 10], [10, 0, 100, 100], "二")
x3 = blk([2, 2, 10, 10], [20, 0, 100, 100], "三")
m = detector.merge_blocks([x1, x2, x3])
check("merge: transitive chain collapses to one", len(m) == 1, m)

# --- reading_order ----------------------------------------------------------
# manga: right-to-left within a row band, bands top-to-bottom (img_h=1000,
# band=100)
r1 = blk([0, 0, 1, 1], [700, 20, 100, 60], "右上")
r2 = blk([0, 0, 1, 1], [100, 30, 100, 60], "左上")
r3 = blk([0, 0, 1, 1], [650, 500, 100, 60], "右中")
r4 = blk([0, 0, 1, 1], [80, 520, 100, 60], "左中")
r5 = blk([0, 0, 1, 1], [400, 900, 100, 60], "下")
ordered = detector.reading_order([r4, r5, r1, r3, r2], 1000)
seq = [blk_["text"] for blk_ in ordered]
check("reading order: right-to-left, top-to-bottom", seq == ["右上", "左上", "右中", "左中", "下"], seq)

# --- has_kanji (sfx gate override: kanji => dialogue, never sfx) -------------
check("kanji: dialogue with kanji", detector.has_kanji("いつもの鳴き声と違う"))
check("kanji: pure hiragana sfx", not detector.has_kanji("ばらばら"))
check("kanji: pure katakana sfx", not detector.has_kanji("ゴゴゴ"))
check("kanji: quoted onomatopoeia stays kana", not detector.has_kanji("「ごぉぉ」じゃない"))
check("kanji: single kanji", detector.has_kanji("竜"))
check("kanji: empty string", not detector.has_kanji(""))
check("kanji: punctuation only", not detector.has_kanji("．．．！？"))

print(f"\n{_pass} passed, {_fail} failed")
sys.exit(1 if _fail else 0)
