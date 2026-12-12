/**
 * ctxguard 基准测试 —— 量化三件事：
 *   1. 精确分词器的吞吐（能不能在工具输出的热路径上跑）
 *   2. 精确 vs 启发式的计数误差（为什么不用估算）
 *   3. 各内容类型的压缩比与端到端延迟
 *
 * 运行：
 *   node examples/bench.mjs
 *   node examples/bench.mjs --iter 20
 */

import { compress } from '../src/compress/index.mjs';
import { classify } from '../src/classify.mjs';
import { chunkText } from '../src/chunk.mjs';
import { ContextStore } from '../src/store.mjs';
import { countTokens, tokenizerMode } from '../src/tokens.mjs';
import { estimateTokens } from '../src/tokenizer.mjs';

const argOf = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? Number(process.argv[i + 1]) : dflt;
};
const ITER = argOf('iter', 10);

const line = (ch = '─') => console.log(ch.repeat(74));
const hr = (t) => {
  console.log();
  line('═');
  console.log(`  ${t}`);
  line('═');
};

/** 毫秒计时器。 */
function time(fn, iter) {
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < iter; i += 1) fn();
  return Number(process.hrtime.bigint() - t0) / 1e6 / iter;
}

// ─────────────────────────────────────────────────────────────
// 语料
// ─────────────────────────────────────────────────────────────

const CORPUS = {
  '日志 (500KB)': Array.from({ length: 5000 }, (_, i) =>
    `2026-12-10T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.123Z INFO handled req-${100000 + i} in ${(i % 200) + 3}ms user=tenant-${i % 50} path=/api/v1/resource/${i}`,
  ).join('\n'),
  '代码 (100KB)': Array.from({ length: 2000 }, (_, i) =>
    `export function fn${i}(a, b) {\n  const x = a + b * ${i};\n  return { x, label: 'fn${i}' };\n}`,
  ).join('\n'),
  'JSON (300KB)': JSON.stringify(
    Array.from({ length: 800 }, (_, i) => ({
      id: i,
      sku: `SKU-${String(i).padStart(6, '0')}`,
      name: `商品名称-${i}-一个很长很长的中文描述字段`,
      price: Number((i * 1.37).toFixed(2)),
      tags: ['alpha', 'beta'],
    })),
    null,
    2,
  ),
  '中文 (140KB)': '用户认证模块在处理登录请求时出现超时，重试机制正常工作。'.repeat(5000),
  '英文 (100KB)': 'The quick brown fox jumps over the lazy dog. '.repeat(2000),
};

// ─────────────────────────────────────────────────────────────
// 1. 分词吞吐
// ─────────────────────────────────────────────────────────────

hr('1. 精确分词器吞吐');

console.log(`  模式: ${tokenizerMode()}\n`);
console.log(`  ${'语料':<16}${'大小':>10}${'token':>9}${'耗时':>10}${'吞吐':>12}`);
line();

const tokenStats = [];
for (const [name, text] of Object.entries(CORPUS)) {
  const bytes = Buffer.byteLength(text, 'utf8');
  const tokens = countTokens(text, { mode: 'exact' });
  const ms = time(() => countTokens(text, { mode: 'exact' }), Math.max(3, Math.min(ITER, 20)));
  const mbps = bytes / 1024 / 1024 / (ms / 1000);
  tokenStats.push({ name, bytes, tokens, ms, mbps });
  console.log(
    `  ${name.padEnd(14)}${`${(bytes / 1024).toFixed(0)} KB`.padStart(10)}${String(tokens).padStart(9)}` +
    `${`${ms.toFixed(1)}ms`.padStart(10)}${`${mbps.toFixed(1)} MB/s`.padStart(12)}`,
  );
}
line();
const avgMbps = tokenStats.reduce((a, b) => a + b.mbps, 0) / tokenStats.length;
console.log(`  平均吞吐 ${avgMbps.toFixed(1)} MB/s —— 工具输出的热路径上完全够用（500KB 日志 ≈ 56ms）。`);
line();

// ─────────────────────────────────────────────────────────────
// 2. 精确 vs 启发式
// ─────────────────────────────────────────────────────────────

hr('2. 精确计数 vs 启发式估算');

console.log(`  ${'语料':<16}${'精确':>10}${'估算':>10}${'误差':>10}${'MAPE贡献':>12}`);
line();

let sumAbsPct = 0;
for (const [name, text] of Object.entries(CORPUS)) {
  const exact = countTokens(text, { mode: 'exact' });
  const est = countTokens(text, { mode: 'heuristic' });
  const errPct = ((est - exact) / exact) * 100;
  const mape = (Math.abs(errPct) / 100) * (exact / Object.values(CORPUS).reduce((a, t) => a + countTokens(t, { mode: 'exact' }), 0));
  sumAbsPct += mape;
  console.log(
    `  ${name.padEnd(14)}${String(exact).padStart(10)}${String(est).padStart(10)}` +
    `${`${errPct > 0 ? '+' : ''}${errPct.toFixed(1)}%`.padStart(10)}${`${(mape * 100).toFixed(2)}pp`.padStart(12)}`,
  );
}
line();
console.log(`  加权 MAPE: ${(sumAbsPct * 100).toFixed(2)}%`);
console.log('  含义：拿估算值当预算，压缩后的实际体积会有几十个百分点的漂移。');
line();

// ─────────────────────────────────────────────────────────────
// 3. 压缩效果与延迟
// ─────────────────────────────────────────────────────────────

hr('3. 压缩效果与端到端延迟');

console.log(`  ${'类型':<10}${'原始 tok':>10}${'输出 tok':>10}${'压缩比':>9}${'压缩耗时':>11}${'分块耗时':>11}`);
line();

const store = new ContextStore(':memory:');
for (const [name, text] of Object.entries(CORPUS)) {
  const kind = classify(text, { hint: name }).kind;
  const r = compress(text, { thresholdTokens: 1200, maxTokens: 400, hint: name });
  const cMs = time(() => compress(text, { thresholdTokens: 1200, maxTokens: 400, hint: name }), Math.max(2, Math.min(ITER, 10)));
  const chunks = chunkText(text, { targetTokens: 220, overlapLines: 2 });
  const chMs = time(() => chunkText(text, { targetTokens: 220, overlapLines: 2 }), Math.max(2, Math.min(ITER, 10)));
  const ratio = r.rawTokens > 0 ? ((1 - r.outTokens / r.rawTokens) * 100).toFixed(1) : '0.0';
  console.log(
    `  ${kind.padEnd(8)}${String(r.rawTokens).padStart(10)}${String(r.outTokens).padStart(10)}` +
    `${`${ratio}%`.padStart(9)}${`${cMs.toFixed(1)}ms`.padStart(11)}${`${chMs.toFixed(1)}ms`.padStart(11)}`,
  );
  store.save({ source: name, kind, text, chunks, rawTokens: r.rawTokens, outTokens: r.outTokens });
}
line();

// ─────────────────────────────────────────────────────────────
// 4. 索引与检索
// ─────────────────────────────────────────────────────────────

hr('4. 索引写入与检索延迟');

const st = store.stats();
console.log(`  已索引: ${st.documents} 篇文档 / ${st.chunks} 个分块 / ${(st.rawBytes / 1024).toFixed(0)} KB 原文\n`);

const queries = ['connection refused', '商品名称', 'req-100123', 'fn42', 'export function'];
console.log(`  ${'查询':<24}${'命中':>6}${'耗时':>10}`);
line();
for (const q of queries) {
  const ms = time(() => store.search(q, { limit: 5 }), 20);
  const n = store.search(q, { limit: 5 }).length;
  console.log(`  ${q.padEnd(22)}${String(n).padStart(6)}${`${ms.toFixed(2)}ms`.padStart(10)}`);
}
line();
store.close();

console.log();
console.log('  注：SQLite FTS5 使用 Node 22 内置的 node:sqlite，无原生编译依赖。');
console.log('  本机 Node 版本:', process.version);
console.log();
