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

/**
 * 显示宽度对齐 —— CJK 字符占 2 列，padEnd/padStart 按码元算会把表格排歪。
 *
 * 注意：这里不能图省事写 `${'语料':<16}`。模板字面量的 `${}` 里是**表达式**，
 * `:` 会被当成三元运算符，`'语料' : <16` 直接抛
 * "SyntaxError: Missing } in template expression" —— 而且这个错误只在
 * 真正执行到这一行时才炸，所以 bench 脚本此前从来没跑过。
 */
const isWide = (cp) =>
  (cp >= 0x1100 && cp <= 0x115f) ||
  (cp >= 0x2e80 && cp <= 0x303e) ||
  (cp >= 0x3041 && cp <= 0x33ff) ||
  (cp >= 0x3400 && cp <= 0x4dbf) ||
  (cp >= 0x4e00 && cp <= 0x9fff) ||
  (cp >= 0xa000 && cp <= 0xa4cf) ||
  (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xfe30 && cp <= 0xfe6f) ||
  (cp >= 0xff00 && cp <= 0xff60) ||
  (cp >= 0xffe0 && cp <= 0xffe6) ||
  (cp >= 0x20000 && cp <= 0x3fffd);

const width = (s) => {
  let w = 0;
  for (const ch of String(s)) w += isWide(ch.codePointAt(0)) ? 2 : 1;
  return w;
};
const padR = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));
const padL = (s, n) => ' '.repeat(Math.max(0, n - width(s))) + String(s);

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
console.log(`  ${padR('语料', 16)}${padL('大小', 10)}${padL('token', 9)}${padL('耗时', 10)}${padL('吞吐', 12)}`);
line();

const tokenStats = [];
for (const [name, text] of Object.entries(CORPUS)) {
  const bytes = Buffer.byteLength(text, 'utf8');
  const tokens = countTokens(text, { mode: 'exact' });
  const ms = time(() => countTokens(text, { mode: 'exact' }), Math.max(3, Math.min(ITER, 20)));
  const mbps = bytes / 1024 / 1024 / (ms / 1000);
  tokenStats.push({ name, bytes, tokens, ms, mbps });
  console.log(
    `  ${padR(name, 16)}${padL(`${(bytes / 1024).toFixed(0)} KB`, 10)}${padL(String(tokens), 9)}` +
    `${padL(`${ms.toFixed(1)}ms`, 10)}${padL(`${mbps.toFixed(1)} MB/s`, 12)}`,
  );
}
line();
const avgMbps = tokenStats.reduce((a, b) => a + b.mbps, 0) / tokenStats.length;
// 这句里的毫秒数**必须从实测值取**，不能写死。
// 写死过一版"500KB 日志 ≈ 56ms"，换台机器跑出来是 33.9ms ——
// 输出里印着一个和实测不符的数字，比不印更糟。
const logEntry = tokenStats.find((s) => s.name.includes('日志'));
console.log(
  `  平均吞吐 ${avgMbps.toFixed(1)} MB/s —— 工具输出的热路径上完全够用` +
  `（日志语料实测 ${logEntry ? logEntry.ms.toFixed(1) : '—'}ms）。`,
);
line();

// ─────────────────────────────────────────────────────────────
// 2. 精确 vs 启发式
// ─────────────────────────────────────────────────────────────

hr('2. 精确计数 vs 启发式估算');

console.log(`  ${padR('语料', 16)}${padL('精确', 10)}${padL('估算', 10)}${padL('误差', 10)}${padL('MAPE贡献', 12)}`);
line();

let sumAbsPct = 0;
for (const [name, text] of Object.entries(CORPUS)) {
  const exact = countTokens(text, { mode: 'exact' });
  const est = countTokens(text, { mode: 'heuristic' });
  const errPct = ((est - exact) / exact) * 100;
  const mape = (Math.abs(errPct) / 100) * (exact / Object.values(CORPUS).reduce((a, t) => a + countTokens(t, { mode: 'exact' }), 0));
  sumAbsPct += mape;
  console.log(
    `  ${padR(name, 16)}${padL(String(exact), 10)}${padL(String(est), 10)}` +
    `${padL(`${errPct > 0 ? '+' : ''}${errPct.toFixed(1)}%`, 10)}${padL(`${(mape * 100).toFixed(2)}pp`, 12)}`,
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

console.log(`  ${padR('类型', 10)}${padL('原始 tok', 10)}${padL('输出 tok', 10)}${padL('压缩比', 9)}${padL('压缩耗时', 11)}${padL('分块耗时', 11)}`);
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
    `  ${padR(kind, 10)}${padL(String(r.rawTokens), 10)}${padL(String(r.outTokens), 10)}` +
    `${padL(`${ratio}%`, 9)}${padL(`${cMs.toFixed(1)}ms`, 11)}${padL(`${chMs.toFixed(1)}ms`, 11)}`,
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
console.log(`  ${padR('查询', 24)}${padL('命中', 6)}${padL('耗时', 10)}`);
line();
for (const q of queries) {
  const ms = time(() => store.search(q, { limit: 5 }), 20);
  const n = store.search(q, { limit: 5 }).length;
  console.log(`  ${padR(q, 24)}${padL(String(n), 6)}${padL(`${ms.toFixed(2)}ms`, 10)}`);
}
line();
store.close();

console.log();
console.log('  注：SQLite FTS5 使用 Node 22 内置的 node:sqlite，无原生编译依赖。');
console.log('  本机 Node 版本:', process.version);
console.log();
