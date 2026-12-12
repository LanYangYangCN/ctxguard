#!/usr/bin/env python3
"""
随机模糊测试：随机生成字符串，逐 token 比对 JS 实现与官方 tiktoken。

用法：
  python3 tools/fuzz_tokenizer.py [轮数] [种子]
"""

import json
import random
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

JS_SCRIPT = """
import { getTokenizer } from 'SRC/tiktoken.mjs';
const text = JSON.parse(process.argv[1]);
const t = getTokenizer();
console.log(JSON.stringify(t.encode(text)));
"""

ALPHABETS = [
    "abcdefghijklmnopqrstuvwxyz",
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "0123456789",
    " \t\n\r",
    ".,;:!?()[]{}<>\"'`~@#$%^&*-+=|\\/_",
    "中文日本語한국어العربيةעברית",
    "áéíóúüñçßøåæΩπλμ√∫≈≤≥≠±×÷",
    "😀🎉🚀🧪💡🔥✨🌈🍜☕🐛",
    "﻿​⁠‍",
]


def rand_text(rng):
    n = rng.randint(0, 400)
    parts = []
    for _ in range(n):
        alpha = rng.choice(ALPHABETS)
        length = rng.randint(1, 12)
        parts.append("".join(rng.choice(alpha) for _ in range(length)))
    return "".join(parts)


def main():
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 60
    seed = int(sys.argv[2]) if len(sys.argv) > 2 else 20261210

    import tiktoken

    enc = tiktoken.get_encoding("cl100k_base")
    rng = random.Random(seed)

    bad = 0
    for r in range(rounds):
        text = rand_text(rng)
        expected = enc.encode(text)
        out = subprocess.run(
            ["node", "--input-type=module", "-e", JS_SCRIPT.replace("SRC", str(ROOT / "src")), json.dumps(text)],
            capture_output=True, text=True, cwd=ROOT,
        )
        if out.returncode != 0:
            print(f"[{r}] JS 运行失败: {out.stderr.strip()[:300]}")
            bad += 1
            continue
        got = json.loads(out.stdout)
        if got != expected:
            bad += 1
            print(f"[{r}] ✗ 不一致  文本={text[:80]!r}")
            print(f"      python={expected[:20]}...")
            print(f"      js    ={got[:20]}...")
    print(f"\n随机模糊测试: {rounds - bad}/{rounds} 通过" + ("" if bad == 0 else "  ✗"))
    sys.exit(0 if bad == 0 else 1)


if __name__ == "__main__":
    main()
