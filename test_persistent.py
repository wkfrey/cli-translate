#!/usr/bin/env python3
"""Experiment: keep one `claude -p --input-format stream-json` process alive
and feed it multiple translation requests. Measure per-request latency."""
import json
import os
import subprocess
import time

SENTENCES = [
    "週囲の変化を全く気にかけない様子で、老人は釣り糸を垂れていた。",
    "彼女は駅の改札を抜けると、雨上がりの街をゆっくり歩き始めた。",
    "この製品は、従来モデルに比べて消費電力を約三割削減しています。",
]

SYSTEM = (
    "你是翻譯引擎。把使用者訊息中的日文翻譯成台灣繁體中文。"
    "只輸出譯文，不要任何解釋、前言或標點以外的內容。"
)

env = {k: v for k, v in os.environ.items() if k != "CLAUDECODE"}

proc = subprocess.Popen(
    [
        "claude", "-p",
        "--model", "haiku",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--system-prompt", SYSTEM,
        "--no-session-persistence",
        "--verbose",
    ],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    env=env,
)

t_spawn = time.monotonic()

def send(text: str) -> None:
    msg = {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": text}]}}
    proc.stdin.write(json.dumps(msg) + "\n")
    proc.stdin.flush()

def wait_result() -> dict:
    while True:
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError("process closed stdout; stderr: " + proc.stderr.read())
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if ev.get("type") == "result":
            return ev

for i, s in enumerate(SENTENCES):
    t0 = time.monotonic()
    send(s)
    ev = wait_result()
    dt = time.monotonic() - t0
    print(f"[{i+1}] {dt:.2f}s  api={ev.get('duration_api_ms')}ms  -> {ev.get('result')!r}")

print(f"total since spawn: {time.monotonic() - t_spawn:.2f}s")
proc.stdin.close()
proc.wait(timeout=10)
