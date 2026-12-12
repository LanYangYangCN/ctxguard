#!/usr/bin/env python3
"""
短文本逐 token 对比：Python tiktoken vs 纯 JS 实现。

用法：
  python3 tools/diff_tokens.py "some text"
  python3 tools/diff_tokens.py --corpus english
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

JS_SCRIPT = """
import { getTokenizer } from 'SRC/tiktoken.mjs';
const text = JSON.parse(process.argv[1]);
const t = getTokenizer();
const ids = t.encode(text);
console.log(JSON.stringify({
  ids,
  pieces: t.pretokenize(text),
  decoded: ids.map((id) => t.decode([id])),
}));
"""


def build_corpus():
    return {
        "english": "The quick brown fox jumps over the lazy dog. " * 3,
        "chinese": "用户认证模块在处理登录请求时出现超时。",
        "mixed": "用户 login 提交请求后返回 500 error\n",
        "code": "export class Foo {\n  async bar(x) { return 1; }\n}\n",
        "contractions": "I'm sure it's John's don't won't can't they've I'd we've",
        "unicode": "café naïve über 中文测试 日本語테스트 한국어 😀🎉",
        "numbers": "3.14159 2.71828 1e10 0x1F",
        "punct": "!!!???...---___+++===<<>>()[]{}",
        "mixed_ws": "a\tb\nc\r\nd  e   f",
    }


def js_run(text):
    out = subprocess.run(
        ["node", "--input-type=module", "-e", JS_SCRIPT.replace("SRC", str(ROOT / "src")), json.dumps(text)],
        capture_output=True, text=True, cwd=ROOT,
    )
    if out.returncode != 0:
        raise RuntimeError(out.stderr)
    return json.loads(out.stdout)


def main():
    import tiktoken

    enc = tiktoken.get_encoding("cl100k_base")

    if len(sys.argv) > 1 and sys.argv[1] == "--corpus":
        corpus = build_corpus()
        name = sys.argv[2]
        text = corpus[name]
    elif len(sys.argv) > 1:
        text = sys.argv[1]
    else:
        text = build_corpus()["english"]

    py_ids = enc.encode(text)
    js = js_run(text)

    print(f"文本: {text!r}")
    print(f"python tokens={len(py_ids)}  js tokens={len(js['ids'])}")
    print()

    py_dec = [enc.decode([i]) for i in py_ids]
    js_dec = js["decoded"]

    # 找到第一处分歧
    diff_at = None
    for i in range(max(len(py_ids), len(js["ids"]))):
        a = py_ids[i] if i < len(py_ids) else None
        b = js["ids"][i] if i < len(js["ids"]) else None
        if a != b:
            diff_at = i
            break

    if diff_at is None:
        print("逐 token 完全一致 ✓")
        print("pieces:", json.dumps(js["pieces"], ensure_ascii=False))
        return

    lo = max(0, diff_at - 4)
    hi = diff_at + 5
    print(f"第一处分歧 @ token {diff_at}")
    print(f"  {'idx':>4} {'python id':>10} {'py 解码':>14} | {'js id':>10} {'js 解码':>14}")
    for i in range(lo, hi):
        a = py_ids[i] if i < len(py_ids) else None
        b = js["ids"][i] if i < len(js["ids"]) else None
        mark = "  <<<" if i == diff_at else ""
        print(f"  {i:>4} {str(a):>10} {repr(py_dec[i]) if a is not None else '-':>14} | "
              f"{str(b):>10} {repr(js_dec[i]) if b is not None else '-':>14}{mark}")

    print()
    print("JS 预分词 pieces:")
    print(json.dumps(js["pieces"], ensure_ascii=False))


if __name__ == "__main__":
    main()
