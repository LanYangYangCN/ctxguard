#!/usr/bin/env python3
"""
校验 src/tiktoken.mjs（纯 JS BPE）与官方 tiktoken 是否**逐 token 一致**。

不是比较数量，而是比较 token id 序列本身 —— 这是最强的一致性判据。

用法：
  python3 tools/verify_tokenizer.py
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def build_corpus():
    return {
        "english": "The quick brown fox jumps over the lazy dog. " * 30,
        "chinese": "用户认证模块在处理登录请求时出现超时，重试机制正常工作。" * 30,
        "mixed": "用户 login 提交请求后返回 500 error，connection refused to db:5432\n" * 20,
        "code": "export class Foo {\n  async bar(x) { return await this.db.query('SELECT * FROM t', [x]); }\n}\n" * 20,
        "python": "def f(x):\n    # comment\n    return {'id': x, 'ok': True}\n" * 20,
        "json": json.dumps([{"id": i, "v": i * 1.5} for i in range(100)]),
        "logs": "2026-12-10T10:00:00.123Z INFO handled req-100001 in 37ms\n" * 40,
        "punct": "!!!???...---___+++===<<>>()[]{}<>/\\|@#$%^&*",
        "whitespace": "   \t\n\n   \n  ",
        "contractions": "I'm sure it's John's don't won't can't they've I'd we've",
        "unicode": "café naïve über 中文测试 日本語テスト 한국어 😀🎉",
        "numbers": "3.14159 2.71828 1e10 0x1F 0b1010 1_000_000",
        "urls": "https://example.com/path?q=1&x=2#frag",
        "mixed_ws": "a\tb\nc\r\nd  e   f",
    }


def main():
    try:
        import tiktoken
    except ImportError:
        print("需要 tiktoken：pip install tiktoken", file=sys.stderr)
        sys.exit(1)

    enc = tiktoken.get_encoding("cl100k_base")
    corpus = build_corpus()

    script = """
import { getTokenizer } from 'SRC/tiktoken.mjs';
const text = JSON.parse(process.argv[1]);
console.log(JSON.stringify(getTokenizer().encode(text)));
"""

    ok = True
    total_tokens = 0
    mismatches = []

    print(f"{'语料':<14}{'真实':>8}{'JS实现':>9}{'一致':>7}")
    print("-" * 40)

    for name, text in corpus.items():
        expected = enc.encode(text)
        out = subprocess.run(
            ["node", "--input-type=module", "-e",
             script.replace("SRC", str(ROOT / "src")), json.dumps(text)],
            capture_output=True, text=True, cwd=ROOT,
        )
        if out.returncode != 0:
            print(f"{name:<14}  JS 运行失败: {out.stderr.strip()[:200]}")
            ok = False
            continue

        got = json.loads(out.stdout)
        same = got == expected
        if not same:
            ok = False
            # 找到第一个不同的位置
            for i, (a, b) in enumerate(zip(expected, got)):
                if a != b:
                    mismatches.append((name, i, a, b))
                    break
            else:
                mismatches.append((name, min(len(expected), len(got)), "len", f"{len(expected)} vs {len(got)}"))

        total_tokens += len(expected)
        print(f"{name:<14}{len(expected):>8}{len(got):>9}{'  ✓' if same else '  ✗':>7}")

    print(f"\n总 token 数: {total_tokens}")
    if mismatches:
        print("\n首个差异位置:")
        for name, idx, exp, got in mismatches[:10]:
            print(f"  {name}[{idx}]: 期望 {exp}, 实际 {got}")

    print("\n结论: " + ("全部逐 token 一致 ✓" if ok else "存在差异 ✗"))
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
