#!/usr/bin/env python3
"""
逐 piece 对比 Python `regex` 预分词 与 JS `PAT_REGEX` 预分词，定位第一处分歧。

用法：
  python3 tools/diff_pretokenize.py [语料名...]
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PY = sys.executable

PAT_STR = r"""'(?i:[sdmt]|ll|ve|re)|[^\r\n\p{L}\p{N}]?+\p{L}++|\p{N}{1,3}+| ?[^\s\p{L}\p{N}]++[\r\n]*+|\s++$|\s*[\r\n]|\s+(?!\S)|\s"""


def build_corpus():
    return {
        "english": "The quick brown fox jumps over the lazy dog. " * 30,
        "chinese": "用户认证模块在处理登录请求时出现超时，重试机制正常工作。" * 30,
        "mixed": "用户 login 提交请求后返回 500 error，connection refused to db:5432\n" * 20,
        "code": "export class Foo {\n  async bar(x) { return await this.db.query('SELECT * FROM t', [x]); }\n}\n" * 20,
        "contractions": "I'm sure it's John's don't won't can't they've I'd we've",
        "unicode": "café naïve über 中文测试 日本語テスト 한국어 😀🎉",
        "punct": "!!!???...---___+++===<<>>()[]{}<>/\\|@#$%^&*",
        "numbers": "3.14159 2.71828 1e10 0x1F 0b1010 1_000_000",
        "mixed_ws": "a\tb\nc\r\nd  e   f",
    }


JS_SCRIPT = """
import { getTokenizer } from 'SRC/tiktoken.mjs';
const text = JSON.parse(process.argv[1]);
const t = getTokenizer();
console.log(JSON.stringify(t.pretokenize(text)));
"""


def js_pieces(text):
    out = subprocess.run(
        ["node", "--input-type=module", "-e", JS_SCRIPT.replace("SRC", str(ROOT / "src")), json.dumps(text)],
        capture_output=True, text=True, cwd=ROOT,
    )
    if out.returncode != 0:
        raise RuntimeError(out.stderr)
    return json.loads(out.stdout)


def main():
    import regex

    corpus = build_corpus()
    names = sys.argv[1:] or list(corpus)

    for name in names:
        text = corpus[name]
        py = regex.findall(PAT_STR, text)
        js = js_pieces(text)
        if py == js:
            print(f"[{name}] 预分词一致 ✓ ({len(py)} pieces)")
            continue

        print(f"[{name}] 预分词不一致 ✗  python={len(py)} js={len(js)}")
        n = min(len(py), len(js))
        shown = 0
        for i in range(n):
            if py[i] != js[i]:
                print(f"  第一处分歧 @ piece {i}")
                print(f"    python: {py[max(0,i-3):i+4]!r}")
                print(f"    js    : {js[max(0,i-3):i+4]!r}")
                # 打印原文上下文
                # 定位该 piece 在原文中的起始位置
                pos = 0
                for p in py[:i]:
                    pos += len(p)
                print(f"    原文片段: {text[max(0,pos-12):pos+24]!r}")
                break
        else:
            i = n
            print(f"  前 {n} 个 piece 一致，长度不同")
            print(f"    python 尾部: {py[n:n+4]!r}")
            print(f"    js 尾部   : {js[n:n+4]!r}")
            pos = 0
            for p in py[:n]:
                pos += len(p)
            print(f"    原文片段: {text[max(0,pos-12):pos+24]!r}")
        print()


if __name__ == "__main__":
    main()
