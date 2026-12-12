#!/usr/bin/env python3
"""
检查 Unicode 版本差异（Python `regex` 更新 vs Node ICU 较旧）是否影响分词结果。

做法：
  1. 全码点求出 \\p{L} / \\p{N} 的差集；
  2. 折叠成区间（range），看规模是否可控；
  3. 用差集里的真实字符做端到端分词比对，确认是否真的产生不同 token。

用法：
  python3 tools/check_unicode_delta.py
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

JS_SCRIPT = r"""
const classes = { L: /^\p{L}$/u, N: /^\p{N}$/u };
const out = {};
for (const [k, re] of Object.entries(classes)) {
  const hit = [];
  for (let cp = 0; cp <= 0x10FFFF; cp++) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue;
    if (re.test(String.fromCodePoint(cp))) hit.push(cp);
  }
  out[k] = hit;
}
console.log(JSON.stringify(out));
"""

JS_ENCODE = """
import { getTokenizer } from 'SRC/tiktoken.mjs';
console.log(JSON.stringify(getTokenizer().encode(JSON.parse(process.argv[1]))));
"""


def collapse(codepoints):
    """把码点集合折叠成 [start, end] 区间列表。"""
    ranges = []
    for cp in sorted(codepoints):
        if ranges and cp == ranges[-1][1] + 1:
            ranges[-1][1] = cp
        else:
            ranges.append([cp, cp])
    return ranges


def js_encode(text):
    out = subprocess.run(
        ["node", "--input-type=module", "-e", JS_ENCODE.replace("SRC", str(ROOT / "src")), json.dumps(text)],
        capture_output=True, text=True, cwd=ROOT,
    )
    if out.returncode != 0:
        raise RuntimeError(out.stderr)
    return json.loads(out.stdout)


def main():
    import regex
    import tiktoken

    enc = tiktoken.get_encoding("cl100k_base")

    py = {}
    for key, pat in (("L", r"\p{L}"), ("N", r"\p{N}")):
        py[key] = {
            cp for cp in range(0x110000)
            if not (0xD800 <= cp <= 0xDFFF) and regex.match(pat, chr(cp))
        }

    out = subprocess.run(
        ["node", "--input-type=module", "-e", JS_SCRIPT],
        capture_output=True, text=True, cwd=ROOT,
    )
    if out.returncode != 0:
        print(out.stderr)
        raise SystemExit(1)
    js = {k: set(v) for k, v in json.loads(out.stdout).items()}

    broken = []
    for key in ("L", "N"):
        delta = py[key] - js[key]
        ranges = collapse(delta)
        print(f"=== \\p{{{key}}} 差集: {len(delta)} 个码点 → {len(ranges)} 个区间")
        if ranges:
            preview = ", ".join(
                f"U+{a:04X}" if a == b else f"U+{a:04X}-U+{b:04X}" for a, b in ranges[:12]
            )
            print(f"    {preview}{' ...' if len(ranges) > 12 else ''}")

        # 端到端验证：把差集里的字符混进文本，看是否影响 token
        sample = [cp for cp in sorted(delta)][:200]
        if sample:
            text = "".join(chr(c) for c in sample)
            expected = enc.encode(text)
            got = js_encode(text)
            same = expected == got
            print(f"    端到端（{len(sample)} 个差集字符连成串）: {'一致 ✓' if same else '不一致 ✗'}")
            if not same:
                broken.append((key, sample))

            # 再测字符混在正常文本中间
            text2 = "hello" + chr(sample[0]) + "world" + chr(sample[len(sample) // 2]) + "end"
            same2 = enc.encode(text2) == js_encode(text2)
            print(f"    端到端（混入普通文本）      : {'一致 ✓' if same2 else '不一致 ✗'}")
            if not same2:
                broken.append((key + "-mixed", sample[:2]))

    print()
    if broken:
        print("结论: Unicode 版本差异会影响分词 ✗")
        sys.exit(1)
    print("结论: Unicode 版本差异不影响实际分词结果 ✓")


if __name__ == "__main__":
    main()
