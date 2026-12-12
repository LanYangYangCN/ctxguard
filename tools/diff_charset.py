#!/usr/bin/env python3
"""
比对 JS 的正则字符类 与 Python `regex` 模块的字符类，在**全码点**范围找出差异。

关注三类：
  \\s   —— 空白（JS 额外包含 U+FEFF，疑似与 Python 不一致）
  \\p{L} —— 字母
  \\p{N} —— 数字

用法：
  python3 tools/diff_charset.py
"""

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

JS_SCRIPT = r"""
const classes = { s: /^\s$/u, L: /^\p{L}$/u, N: /^\p{N}$/u };
const out = {};
for (const [k, re] of Object.entries(classes)) {
  const hit = [];
  for (let cp = 0; cp <= 0x10FFFF; cp++) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue;
    const ch = String.fromCodePoint(cp);
    if (re.test(ch)) hit.push(cp);
  }
  out[k] = hit;
}
console.log(JSON.stringify(out));
"""


def main():
    import regex

    py = {}
    for key, pat in (("s", r"\s"), ("L", r"\p{L}"), ("N", r"\p{N}")):
        hits = []
        for cp in range(0x110000):
            if 0xD800 <= cp <= 0xDFFF:
                continue
            ch = chr(cp)
            if regex.match(pat, ch):
                hits.append(cp)
        py[key] = set(hits)

    out = subprocess.run(
        ["node", "--input-type=module", "-e", JS_SCRIPT],
        capture_output=True, text=True, cwd=ROOT,
    )
    if out.returncode != 0:
        print(out.stderr)
        raise SystemExit(1)
    js = {k: set(v) for k, v in json.loads(out.stdout).items()}

    for key in ("s", "L", "N"):
        only_py = sorted(py[key] - js[key])
        only_js = sorted(js[key] - py[key])
        print(f"=== \\{key}  ({'space' if key == 's' else key}) ===")
        print(f"  仅 Python 命中: {len(only_py)}")
        if only_py:
            show = ", ".join(f"U+{c:04X}" for c in only_py[:40])
            print(f"    {show}{' ...' if len(only_py) > 40 else ''}")
        print(f"  仅 JS 命中    : {len(only_js)}")
        if only_js:
            show = ", ".join(f"U+{c:04X}" for c in only_js[:40])
            print(f"    {show}{' ...' if len(only_js) > 40 else ''}")
        if not only_py and not only_js:
            print("    完全一致 ✓")
        print()


if __name__ == "__main__":
    main()
