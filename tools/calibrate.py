#!/usr/bin/env python3
"""
校准 ctxguard 的启发式 token 估算器。

方法：
  1. 用 tiktoken (cl100k_base) 对若干真实语料统计真实 token 数；
  2. 调用 ctxguard 的 estimateTokens() 得到估算值；
  3. 对 COEFF 里的系数做网格搜索，最小化平均绝对百分比误差 (MAPE)；
  4. 输出最优系数与误差报告。

用法：
  python3 tools/calibrate.py            # 校准并打印报告
  python3 tools/calibrate.py --write    # 校准后写回 src/tokenizer.mjs 的 COEFF

依赖：tiktoken（仅开发期需要；ctxguard 运行时零依赖）
  pip install tiktoken
"""

import json
import math
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

CJK = re.compile(
    r"[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯＀-￯]"
)


def load_corpus():
    """构造覆盖多种字符分布的语料。"""
    corpus = {}

    corpus["english_prose"] = (
        "The quick brown fox jumps over the lazy dog. " * 60
        + "Machine learning models require substantial amounts of training data. " * 40
    )

    corpus["chinese_prose"] = (
        "用户认证模块在处理登录请求时出现超时，重试机制正常工作，系统记录了完整的调用链。"
        * 50
        + "数据库连接池配置需要根据并发量动态调整，否则会导致连接耗尽。"
        * 40
    )

    corpus["mixed"] = (
        "用户在 login 接口提交请求后，服务端返回 500 Internal Server Error，"
        "日志显示 connection refused to db-primary:5432。\n"
        * 50
    )

    corpus["code_js"] = (
        """export class OrderRepository {
  constructor(db) { this.db = db; this.cache = new Map(); }
  async findById(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const row = await this.db.query('SELECT * FROM orders WHERE id = $1', [id]);
    this.cache.set(id, row);
    return row;
  }
}
"""
        * 30
    )

    corpus["logs"] = (
        "2026-12-10T10:00:00.123Z INFO  handled request req-100001 in 37ms\n"
        * 80
        + "2026-12-10T10:00:01.456Z ERROR connection refused to db-primary:5432\n"
        * 20
    )

    corpus["json"] = json.dumps(
        [
            {
                "id": 1000 + i,
                "name": f"order-item-{i}",
                "status": ["pending", "paid", "shipped"][i % 3],
                "amount": round(i * 13.77, 2),
            }
            for i in range(200)
        ],
        indent=2,
    )

    corpus["source_code"] = (
        "def process_record(record):\n"
        "    # validate the incoming payload\n"
        "    if not record.get('id'):\n"
        "        raise ValueError('missing id')\n"
        "    return {'id': record['id'], 'ok': True}\n"
    ) * 40

    corpus["numbers"] = "1234567890 " * 100

    return corpus


def estimate_with_node(text, coeff=None):
    """调用 Node 侧的 estimateTokens()。"""
    script = f"""
import {{ estimateTokens }} from '{ROOT / "src" / "tokenizer.mjs"}';
const text = JSON.parse(process.argv[1]);
const coeff = {json.dumps(coeff) if coeff else "undefined"};
console.log(JSON.stringify(estimateTokens(text, coeff ? {{ coeff }} : {{}})));
"""
    out = subprocess.run(
        ["node", "--input-type=module", "-e", script, json.dumps(text)],
        capture_output=True,
        text=True,
        cwd=ROOT,
    )
    if out.returncode != 0:
        raise RuntimeError(out.stderr)
    return int(out.stdout.strip())


def real_tokens(text, enc):
    return len(enc.encode(text))


def mape(pairs):
    if not pairs:
        return 0.0
    return sum(abs(e - r) / max(1, r) for r, e in pairs) / len(pairs)


def main():
    try:
        import tiktoken
    except ImportError:
        print("需要 tiktoken：pip install tiktoken", file=sys.stderr)
        sys.exit(1)

    enc = tiktoken.get_encoding("cl100k_base")
    corpus = load_corpus()

    print(f"corpus: {len(corpus)} 类\n")
    print(f"{'语料':<16}{'真实':>9}{'估算':>9}{'误差':>9}")
    print("-" * 45)

    baseline_pairs = []
    for name, text in corpus.items():
        real = real_tokens(text, enc)
        est = estimate_with_node(text)
        err = (est - real) / real * 100
        baseline_pairs.append((real, est))
        print(f"{name:<16}{real:>9}{est:>9}{err:>8.1f}%")

    print(f"\n基线 MAPE: {mape(baseline_pairs) * 100:.2f}%\n")

    # 网格搜索
    best = None
    cjk_vals = [0.6, 0.65, 0.7, 0.72, 0.75, 0.8, 0.85, 0.9, 1.0]
    latin_vals = [0.22, 0.25, 0.27, 0.29, 0.3, 0.32, 0.35]
    digit_vals = [0.3, 0.33, 0.36, 0.4, 0.45]
    punct_vals = [0.38, 0.42, 0.45, 0.5, 0.55]

    print("网格搜索中 ...")
    for cjk in cjk_vals:
        for latin in latin_vals:
            for digit in digit_vals:
                for punct in punct_vals:
                    coeff = {
                        "cjk": cjk,
                        "latinPerChar": latin,
                        "digitPerChar": digit,
                        "punctPerChar": punct,
                        "newline": 0.12,
                        "spaceRun": 0.1,
                    }
                    pairs = [
                        (real_tokens(t, enc), estimate_with_node(t, coeff))
                        for t in corpus.values()
                    ]
                    m = mape(pairs)
                    if best is None or m < best[0]:
                        best = (m, dict(coeff))

    m, coeff = best
    print(f"\n最优 MAPE: {m * 100:.2f}%")
    print("最优系数:")
    for k, v in coeff.items():
        print(f"  {k}: {v},")

    print(f"\n{'语料':<16}{'真实':>9}{'估算':>9}{'误差':>9}")
    print("-" * 45)
    final_pairs = []
    for name, text in corpus.items():
        real = real_tokens(text, enc)
        est = estimate_with_node(text, coeff)
        err = (est - real) / real * 100
        final_pairs.append((real, est))
        print(f"{name:<16}{real:>9}{est:>9}{err:>8.1f}%")

    report = {
        "encoder": "cl100k_base",
        "tiktoken_version": getattr(tiktoken, "__version__", "unknown"),
        "baseline_mape": round(mape(baseline_pairs) * 100, 2),
        "tuned_mape": round(mape(final_pairs) * 100, 2),
        "coeff": coeff,
        "per_corpus": {
            name: {
                "real": real_tokens(t, enc),
                "estimated": estimate_with_node(t, coeff),
            }
            for name, t in corpus.items()
        },
    }
    out_path = ROOT / "docs" / "tokenizer-calibration.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n报告已写入 {out_path}")

    if "--write" in sys.argv:
        tok = ROOT / "src" / "tokenizer.mjs"
        src = tok.read_text(encoding="utf-8")
        for key, val in coeff.items():
            src = re.sub(
                rf"(\b{key}: )[0-9.]+", rf"\g<1>{val}", src, count=1
            )
        tok.write_text(src, encoding="utf-8")
        print(f"系数已写回 {tok}")


if __name__ == "__main__":
    main()
