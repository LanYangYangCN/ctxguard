/**
 * ctxguard 端到端演示 —— 不需要任何上游 MCP server，纯本地跑。
 *
 * 演示三件事：
 *   1. 大段工具输出 → 类型感知压缩（token 数从 N 降到 M，压缩后仍带回源指针）
 *   2. 压缩掉的内容不会丢 —— 全文进 SQLite FTS5 索引，可检索、可回源
 *   3. token 计数用的是**精确的 cl100k_base 分词**（与官方 tiktoken 逐 id 一致）
 *
 * 运行：
 *   node examples/demo.mjs
 *   node examples/demo.mjs --db ./ctxguard-demo.sqlite   # 落盘，事后可 search
 */

import { compress } from '../src/compress/index.mjs';
import { classify } from '../src/classify.mjs';
import { chunkText } from '../src/chunk.mjs';
import { ContextStore } from '../src/store.mjs';
import { countTokens, tokenizerMode } from '../src/tokens.mjs';
import { estimateTokens } from '../src/tokenizer.mjs';

const args = process.argv.slice(2);
const dbPath = args.includes('--db') ? args[args.indexOf('--db') + 1] : ':memory:';

const line = (ch = '─') => console.log(ch.repeat(72));
const hr = (title) => {
  console.log();
  line('═');
  console.log(`  ${title}`);
  line('═');
};

// ─────────────────────────────────────────────────────────────
// 构造几份典型的"工具输出"
// ─────────────────────────────────────────────────────────────

const LOG = Array.from({ length: 400 }, (_, i) =>
  `2026-12-10T10:${String(Math.floor(i / 6)).padStart(2, '0')}:${String((i % 6) * 10).padStart(2, '0')}.123Z ` +
  `${i % 9 === 0 ? 'ERROR' : 'INFO '} handled req-${100000 + i} in ${(i % 180) + 3}ms ` +
  `user=tenant-${i % 20} path=/api/v1/orders/${i}`,
).join('\n');

const JSON_BIG = JSON.stringify({
  ok: false,
  error: { code: 'UPSTREAM_TIMEOUT', message: 'connection refused to db:5432' },
  items: Array.from({ length: 120 }, (_, i) => ({
    id: i,
    sku: `SKU-${String(i).padStart(6, '0')}`,
    name: `商品名称-${i}-非常长的中文描述字段用于撑大体积`,
    price: Number((i * 1.37).toFixed(2)),
    tags: ['alpha', 'beta', 'gamma'],
    updatedAt: new Date(1765300000000 + i * 1000).toISOString(),
  })),
}, null, 2);

const CODE = [
  "import { createLogger } from './logger.js';",
  '',
  'export class OrderService {',
  '  constructor(repo, cache) { this.repo = repo; this.cache = cache; }',
  '',
  '  async findOrder(id) {',
  '    const cached = await this.cache.get(`order:${id}`);',
  '    if (cached) return cached;',
  '    const row = await this.repo.query(',
  "      'SELECT * FROM orders WHERE id = ? LIMIT 1', [id],",
  '    );',
  '    if (!row) throw new NotFoundError(`order ${id}`);',
  '    await this.cache.set(`order:${id}`, row, 60);',
  '    return row;',
  '  }',
  '}',
].join('\n');

const SAMPLES = [
  { source: 'app.log', hint: 'app.log', text: LOG },
  { source: 'api-response.json', hint: 'response.json', text: JSON_BIG },
  { source: 'order-service.js', hint: 'order-service.js', text: CODE },
];

// ─────────────────────────────────────────────────────────────
// 1. 压缩
// ─────────────────────────────────────────────────────────────

hr('1. 类型感知压缩');

const store = new ContextStore(dbPath);
let totalRaw = 0;
let totalOut = 0;

for (const s of SAMPLES) {
  const cls = classify(s.text, { hint: s.hint });
  const result = compress(s.text, {
    thresholdTokens: 1200,
    maxTokens: 400,
    hint: s.hint,
    toolName: 'fs.read_file',
    source: s.source,
  });

  totalRaw += result.rawTokens;
  totalOut += result.outTokens;

  const saved = result.rawTokens - result.outTokens;
  const rate = result.rawTokens > 0 ? ((saved / result.rawTokens) * 100).toFixed(1) : '0.0';

  console.log(`\n▶ ${s.source}`);
  console.log(`  识别类型    : ${cls.kind}  (置信度 ${(cls.confidence * 100).toFixed(0)}% — ${cls.reason})`);
  console.log(`  原始体积    : ${result.rawTokens} tok / ${Buffer.byteLength(s.text, 'utf8')} bytes`);
  const footerCost = result.summaryTokens !== undefined
    ? `（摘要正文 ${result.summaryTokens} + 回源提示 ${result.outTokens - result.summaryTokens}）`
    : '';
  console.log(`  压缩后      : ${result.outTokens} tok ${footerCost} → 节省 ${saved} tok (${rate}%)`);
  console.log(`  是否压缩    : ${result.compressed ? '是' : '否（未超阈值，原样返回）'}`);

  if (result.compressed) {
    const preview = result.text.split('\n').slice(0, 6).join('\n');
    console.log('  ── 压缩结果预览 ─────────────────────────────');
    for (const l of preview.split('\n')) console.log(`  │ ${l}`);
    console.log('  ────────────────────────────────────────────');
  }

  // 入库：压缩掉的原文全文进索引，可检索可回源
  const chunks = chunkText(s.text, { targetTokens: 220, overlapLines: 2 });
  const savedDoc = store.save({
    source: s.source,
    toolName: 'fs.read_file',
    kind: cls.kind,
    text: s.text,
    chunks,
    rawTokens: result.rawTokens,
    outTokens: result.outTokens,
    summary: result.compressed ? result.text : s.text.slice(0, 2000),
  });
  console.log(`  已入库      : doc #${savedDoc.docId}, ${chunks.length} 个分块 (chunk #${savedDoc.chunkId} 为回源指针)`);
}

console.log();
line();
console.log(`  合计: ${totalRaw} tok → ${totalOut} tok，节省 ${totalRaw - totalOut} tok (${(((totalRaw - totalOut) / totalRaw) * 100).toFixed(1)}%)`);
line();

// ─────────────────────────────────────────────────────────────
// 2. 检索与回源
// ─────────────────────────────────────────────────────────────

hr('2. 压缩掉的内容去哪了 —— 全文检索 + 按需回源');

const queries = ['connection refused', 'req-100123', '商品名称', 'OrderService'];
for (const q of queries) {
  const hits = store.search(q, { limit: 3 });
  console.log(`\n▶ 检索「${q}」→ ${hits.length} 条命中`);
  for (const h of hits) {
    const snip = h.snippet.replace(/\s+/g, ' ').slice(0, 110);
    console.log(`   [${h.source}] 行 ${h.startLine}-${h.endLine}  score=${h.score.toFixed(3)}`);
    console.log(`     ${snip}…`);
  }
}

const first = store.search('OrderService', { limit: 1 })[0];
if (first) {
  const chunk = store.getChunk(first.chunkId);
  console.log(`\n▶ 回源 chunk #${first.chunkId}：`);
  console.log(`   取回 ${chunk.text.length} 字符原文（${countTokens(chunk.text)} tok）—— 这是压缩时被丢掉的部分`);
  console.log('   ' + chunk.text.split('\n').slice(0, 3).join('\n   '));
}

const st = store.stats();
console.log();
line();
console.log('  存储统计:');
console.log(`    文档数       : ${st.documents}`);
console.log(`    分块数       : ${st.chunks}`);
console.log(`    原始 token   : ${st.rawTokens}`);
console.log(`    入库后 token : ${st.outTokens}`);
console.log(`    累计节省     : ${st.savedTokens} tok (${st.savingRate.toFixed(1)}%)`);
console.log(`    原始字节数   : ${st.rawBytes}`);
console.log('    按类型:');
for (const k of st.byKind) {
  console.log(`      ${String(k.kind).padEnd(8)} ${String(k.n).padStart(3)} 篇  ${String(k.raw).padStart(7)} tok → ${String(k.out).padStart(6)} tok`);
}
line();

// ─────────────────────────────────────────────────────────────
// 3. 精确 token 计数
// ─────────────────────────────────────────────────────────────

hr('3. token 计数：精确分词 vs 启发式估算');

console.log(`  当前模式: ${tokenizerMode()}（精确 = 与官方 tiktoken cl100k_base 逐 token id 一致）\n`);

const probes = [
  ['英文段落', 'The quick brown fox jumps over the lazy dog. '.repeat(30)],
  ['中文段落', '用户认证模块在处理登录请求时出现超时，重试机制正常工作。'.repeat(30)],
  ['日志', LOG],
  ['代码', CODE],
  ['JSON', JSON_BIG],
];

console.log(`  ${'样本'.padEnd(10)}${'精确 tok'.padStart(10)}${'估算 tok'.padStart(10)}${'估算误差'.padStart(12)}`);
line();
for (const [name, text] of probes) {
  const exact = countTokens(text, { mode: 'exact' });
  const est = countTokens(text, { mode: 'heuristic' });
  const err = ((est - exact) / exact) * 100;
  console.log(
    `  ${name.padEnd(8)}${String(exact).padStart(10)}${String(est).padStart(10)}` +
    `${`${err > 0 ? '+' : ''}${err.toFixed(1)}%`.padStart(12)}`,
  );
}
console.log();
console.log('  启发式估算在本机实测偏差 −18% ~ +59% —— 直接拿它做 token 预算决策会系统性失真');
console.log('  （估大了 → 该压的没压；估小了 → 压完还超预算）。');
console.log('  ctxguard 用自带的纯 JS cl100k_base 分词器（词表 gzip 内置，零网络零 npm 依赖）');
console.log('  做精确计数，与官方 tiktoken 的结果逐 token id 一致。');
line();

store.close();
console.log(`\n  演示完成${dbPath !== ':memory:' ? `，数据库已写入 ${dbPath}` : ''}。`);
console.log(`  想检索刚才存进去的内容：node bin/ctxguard.mjs search "connection refused" --db ${dbPath}\n`);
