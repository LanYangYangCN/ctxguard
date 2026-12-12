#!/usr/bin/env node
/**
 * 启发式 token 估算器的校准工具 —— 零外部依赖。
 *
 * 为什么不用 tools/calibrate.py（需要 Python + tiktoken）：
 *   ctxguard 自带精确的 cl100k_base 分词器（src/tiktoken.mjs），本身就是
 *   "官方 tiktoken 的等价物"（测试里逐 token id 校验过）。用它当基准，
 *   就不需要额外装 Python 环境、不需要联网下载 tiktoken，
 *   在任何能跑 Node 的机器上都能复现同样的数字。
 *
 * 用法：
 *   node tools/calibrate.mjs            # 打印误差表
 *   node tools/calibrate.mjs --write    # 同时更新 docs/tokenizer-calibration.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countTokens, tokenizerMode } from '../src/tokens.mjs';
import { estimateTokens, COEFF } from '../src/tokenizer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'docs', 'tokenizer-calibration.json');

const ENGLISH = `The Model Context Protocol (MCP) is an open protocol that standardizes how
applications provide context to large language models. It separates the concept of tools,
resources, and prompts from the host application, enabling a single implementation to be
reused across many different clients. An MCP server exposes a set of primitives that a
client can invoke over a JSON-RPC transport. Because the protocol is implemented over
standard input and output, it integrates cleanly with existing developer tooling and
does not require any network connectivity whatsoever.`;

const CHINESE = `模型上下文协议是一种开放协议，用于标准化应用程序如何为大语言模型提供上下文。
它将工具、资源与提示词的概念从宿主应用中分离出来，使得同一份实现可以在多个不同的客户端之间复用。
一个 MCP 服务端暴露一组原语，客户端可以通过 JSON-RPC 传输层调用它们。由于该协议基于标准输入输出实现，
它能够与现有的开发工具无缝集成，并且完全不需要任何网络连接。`;

const MIXED = `${ENGLISH.slice(0, 400)}\n${CHINESE.slice(0, 400)}\nconst x = compute(1, 2, 3);`;

const CODE = `import { readFile } from 'node:fs/promises';

export async function loadConfig(path, options = {}) {
  const raw = await readFile(path, 'utf8');
  const parsed = JSON.parse(raw);
  const merged = { ...defaults, ...parsed, ...(options.overrides ?? {}) };
  if (!merged.retries || merged.retries < 0) {
    throw new TypeError('retries must be a non-negative integer');
  }
  return Object.freeze(merged);
}

const defaults = { retries: 3, timeoutMs: 30_000, backoff: 'exponential' };
`;

const LOG = Array.from({ length: 60 }, (_, i) => {
  const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  return `${ts} INFO  [worker-${i % 4}] connection established to db-primary (pool=8, wait=0ms) status=200 duration=${(i * 7) % 130}ms`;
}).join('\n');

const JSON_BIG = JSON.stringify({
  items: Array.from({ length: 40 }, (_, i) => ({
    id: `item-${i}`,
    name: `Sample Record ${i}`,
    tags: ['alpha', 'beta', 'gamma'],
    score: Math.round(Math.sin(i) * 1000) / 1000,
    active: i % 3 !== 0,
    meta: { createdAt: 1735689600000 + i * 86400000, owner: `team-${i % 5}` },
  })),
  pagination: { page: 1, size: 40, total: 1280 },
});

const NUMBERS = '1024 2048 4096 8192 16384 32768 65536 1048576 2147483648 3.14159 2.71828 1.41421';

const CORPORA = [
  ['english_prose', ENGLISH],
  ['chinese_prose', CHINESE],
  ['mixed', MIXED],
  ['code_js', CODE],
  ['logs', LOG],
  ['json', JSON_BIG],
  ['numbers', NUMBERS],
];

function pctError(real, est) {
  if (real === 0) return 0;
  return ((est - real) / real) * 100;
}

function main() {
  const mode = tokenizerMode();
  if (mode !== 'exact') {
    console.error('警告：精确分词器不可用，无法做有意义的校准（当前模式 heuristic）');
    process.exitCode = 1;
    return;
  }

  console.log(`精确分词器：cl100k_base（内置词表）\n`);
  console.log(`${'语料'.padEnd(16)}${'真实 tok'.padStart(10)}${'估算 tok'.padStart(10)}${'误差'.padStart(10)}`);
  console.log('─'.repeat(46));

  const perCorpus = {};
  const errors = [];

  for (const [name, text] of CORPORA) {
    const real = countTokens(text, { mode: 'exact' });
    const est = estimateTokens(text);
    const err = pctError(real, est);
    errors.push(Math.abs(err));
    perCorpus[name] = { real, estimated: est, errorPct: Number(err.toFixed(2)) };
    console.log(
      `${name.padEnd(16)}${String(real).padStart(10)}${String(est).padStart(10)}${`${err >= 0 ? '+' : ''}${err.toFixed(1)}%`.padStart(10)}`
    );
  }

  const mape = errors.reduce((a, b) => a + b, 0) / errors.length;
  const maxAbs = Math.max(...errors);

  console.log('─'.repeat(46));
  console.log(`MAPE（平均绝对百分比误差）: ${mape.toFixed(2)}%   最大偏差: ${maxAbs.toFixed(1)}%`);
  console.log('\n注意：启发式估算只是"精确分词器不可用"时的降级路径，');
  console.log('默认模式（exact）不走这里，预算决策用的是精确 token 数。');

  if (process.argv.includes('--write')) {
    const payload = {
      encoder: 'cl100k_base',
      measuredBy: 'tools/calibrate.mjs（使用项目内置的精确 cl100k_base 分词器作基准）',
      note:
        'MAPE 是启发式估算器相对精确分词的平均绝对百分比误差。启发式仅在词表缺失时启用；' +
        '默认 exact 模式下不影响预算决策精度。',
      tuned_mape: Number(mape.toFixed(2)),
      max_abs_error_pct: Number(maxAbs.toFixed(2)),
      coeff: COEFF,
      perCorpus,
    };
    fs.writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`\n已更新 ${path.relative(ROOT, OUT)}`);
  }
}

main();
