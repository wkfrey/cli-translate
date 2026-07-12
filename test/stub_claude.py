#!/usr/bin/env python3
"""Stand-in for the real `claude` CLI, used only by test/server_test.py.

Two modes, selected by the argv the server passes:

1. Text mode (default; server uses `--output-format json`): reads the
   numbered {"1": "...", ...} JSON object from stdin and writes a
   claude-CLI-shaped envelope {"result": "...", "is_error": false} to
   stdout, exactly like `claude -p --output-format json` would.

2. Image mode (argv contains `--input-format` `stream-json`): reads the
   single stream-json user line (with the base64 image content block) from
   stdin and writes stream-json lines to stdout, ending with a
   {"type": "result", "result": <regions JSON string>, ...} line, exactly
   like `claude -p --input-format stream-json --output-format stream-json
   --verbose` would.

Command-line flags are otherwise accepted but ignored -- only stdin content
and the CLI_TRANSLATE_STUB_CONTROL file (a plain-text scenario name)
determine behavior. Scenarios are read fresh from the control file on every
invocation, since each call is a new subprocess.

Text-mode scenarios:
  normal        -> full, unfenced JSON translation ("TR:" + source)
  fence         -> same, but wrapped in a ```json ... ``` fence
  missing_key   -> drops the first key when the batch has >1 entries
                   (so a 1-entry backfill call still succeeds)
  bad_json      -> always emits unparseable garbage

Image-mode scenarios:
  img_normal      -> two valid regions
  img_fence       -> same, wrapped in a ```json ... ``` fence
  img_bad_json    -> unparseable garbage in the result field (every call)
  img_flaky       -> garbage on the 1st call, valid regions from the 2nd on
                     (call counter persisted in <control file>.counter)
  img_bad_regions -> one valid region plus several malformed ones (empty
                     text, missing translation, 3-element bbox, bbox out of
                     0-1000 range) that the server must drop

If CLI_TRANSLATE_STUB_LOG is set, one line is appended per invocation so
tests can count how many subprocess calls a request actually made (to
verify the retry-budget cap / image retry).
"""
import json
import os
import sys

# PIXEL coordinates (contract sec. 14), authored for an 800x1200 test image:
# the server normalizes them to 0-1000 ([100,200,300,80] / [50,600,400,100]).
VALID_REGIONS_PX = [
    {"text": "こんにちは", "translation": "你好", "bbox": [80, 240, 240, 96]},
    {"text": "ありがとう", "translation": "謝謝", "bbox": [40, 720, 320, 120]},
]

BAD_REGIONS_PAYLOAD = [
    {"text": "こんにちは", "translation": "你好", "bbox": [80, 240, 240, 96]},  # valid
    {"text": "", "translation": "x", "bbox": [1, 2, 3, 4]},           # empty text
    {"text": "a", "bbox": [1, 2, 3, 4]},                               # no translation
    {"text": "b", "translation": "c", "bbox": [1, 2, 3]},              # 3-element bbox
    {"text": "d", "translation": "e", "bbox": [0, 0, 2000, 10]},       # w > image width
    {"text": "f", "translation": "g", "bbox": [10, 1300, 10, 10]},     # y > image height
    {"text": "i", "translation": "j", "bbox": [-5, 0, 10, 10]},        # negative coord
    "not even a dict",                                                   # wrong type
]


def bump_counter(control_path: str) -> int:
    """Per-scenario call counter for img_flaky; returns the pre-increment value."""
    counter_path = control_path + ".counter"
    n = 0
    if os.path.exists(counter_path):
        with open(counter_path, "r", encoding="utf-8") as f:
            try:
                n = int(f.read().strip() or "0")
            except ValueError:
                n = 0
    with open(counter_path, "w", encoding="utf-8") as f:
        f.write(str(n + 1))
    return n


def image_mode(scenario: str, control_path: str) -> None:
    sys.stdin.read()  # consume the stream-json user line (content unused)
    if scenario == "img_bad_json":
        result = "definitely not json [[[ nope"
    elif scenario == "img_flaky":
        if bump_counter(control_path) == 0:
            result = "definitely not json [[[ nope"
        else:
            result = json.dumps(VALID_REGIONS_PX, ensure_ascii=False)
    elif scenario == "img_bad_regions":
        result = json.dumps(BAD_REGIONS_PAYLOAD, ensure_ascii=False)
    else:
        result = json.dumps(VALID_REGIONS_PX, ensure_ascii=False)
        if scenario == "img_fence":
            result = "```json\n" + result + "\n```"
    # Mimic the real CLI's stream-json output: init line, assistant line,
    # then the result line the server actually consumes.
    lines = [
        {"type": "system", "subtype": "init", "model": "stub"},
        {"type": "assistant", "message": {"role": "assistant", "content": []}},
        {"type": "result", "result": result, "is_error": False},
    ]
    sys.stdout.write("\n".join(json.dumps(l, ensure_ascii=False) for l in lines) + "\n")


def text_mode(scenario: str) -> None:
    raw_in = sys.stdin.read()
    try:
        data = json.loads(raw_in)
    except Exception:
        data = {}

    if scenario == "bad_json":
        result = "definitely not json {{{ nope"
    else:
        keys = list(data.keys())
        out = {k: "TR:" + v for k, v in data.items()}
        if scenario == "missing_key" and len(keys) > 1:
            out.pop(keys[0], None)
        result = json.dumps(out, ensure_ascii=False)
        if scenario == "fence":
            result = "```json\n" + result + "\n```"

    envelope = {"result": result, "is_error": False}
    sys.stdout.write(json.dumps(envelope, ensure_ascii=False))


def main():
    control_path = os.environ.get("CLI_TRANSLATE_STUB_CONTROL", "")
    scenario = "normal"
    if control_path and os.path.exists(control_path):
        with open(control_path, "r", encoding="utf-8") as f:
            scenario = f.read().strip() or "normal"

    log_path = os.environ.get("CLI_TRANSLATE_STUB_LOG")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(f"{scenario}\n")

    if "stream-json" in sys.argv:
        image_mode(scenario, control_path)
    else:
        text_mode(scenario)


if __name__ == "__main__":
    main()
