import test from 'node:test';
import assert from 'node:assert/strict';
import { compress } from '../src/compress/index.mjs';
import { summarizeJson, commonSchema } from '../src/compress/json.mjs';
import { summarizeLog, normalizeTemplate } from '../src/compress/log.mjs';
import { summarizeCode } from '../src/compress/code.mjs';
import { summarizeDiff } from '../src/compress/diff.mjs';

function makeLog(lines = 300) {
  const out = [];
  for (let i = 0; i < lines; i += 1) {
    if (i % 30 === 0) {
      out.push(`2026-12-10T10:00:00.${i}Z ERROR connection refused to db-primary:5432 attempt ${i}`);
    } else {
      out.push(`2026-12-10T10:00:00.${i}Z INFO handled request req-${100000 + i}`);
    }
  }
  return out.join('\n');
}

test('compress: 小输出不压缩', () => {
  const r = compress('hello', { thresholdTokens: 100 });
  assert.equal(r.compressed, false);
  assert.equal(r.text, 'hello');
  assert.equal(r.savedTokens, 0);
});

test('compress: 大日志被压缩且 token 显著下降', () => {
  const log = makeLog(400);
  const r = compress(log, { thresholdTokens: 200, maxTokens: 300 });
  assert.equal(r.compressed, true);
  assert.equal(r.kind, 'log');
  assert.ok(r.outTokens < r.rawTokens / 5, `压缩率不足: ${r.rawTokens} → ${r.outTokens}`);
  assert.ok(r.savedTokens > 0);
});

test('compress: 输出带回源提示', () => {
  const r = compress(makeLog(300), { thresholdTokens: 200, toolName: 'echo_file', source: 'mcp:echo_file' });
  assert.ok(r.text.includes('ctxguard'));
  assert.ok(r.text.includes('ctxguard_search'));
  assert.ok(r.text.includes('mcp:echo_file'));
});

test('compress: 大 JSON 走结构化摘要', () => {
  const arr = Array.from({ length: 500 }, (_, i) => ({
    id: i,
    name: `n-${i}`,
    amount: i * 1.5,
    status: ['a', 'b', 'c'][i % 3],
  }));
  const r = compress(JSON.stringify(arr), { thresholdTokens: 200, maxTokens: 300 });
  assert.equal(r.kind, 'json');
  assert.ok(r.text.includes('array'));
  assert.ok(r.outTokens < r.rawTokens / 5);
});

test('compress: 大代码走骨架提取', () => {
  const code = Array.from(
    { length: 60 },
    (_, i) => `export function handler${i}(a, b) {\n  return a + b + ${i};\n}`,
  ).join('\n');
  const r = compress(code, { thresholdTokens: 200, maxTokens: 300 });
  assert.equal(r.kind, 'code');
  assert.ok(r.text.includes('handler0'));
  assert.ok(r.outTokens < r.rawTokens);
});

test('compress: 大 diff 走汇总', () => {
  const diff = Array.from(
    { length: 30 },
    (_, i) => `diff --git a/f${i}.ts b/f${i}.ts\n--- a/f${i}.ts\n+++ b/f${i}.ts\n@@ -1,2 +1,3 @@\n ctx\n+added ${i}\n-removed ${i}`,
  ).join('\n');
  const r = compress(diff, { thresholdTokens: 200, maxTokens: 300 });
  assert.equal(r.kind, 'diff');
  assert.ok(r.outTokens < r.rawTokens / 2);
});

test('compress: 极端情况下不产生比原文更大的输出', () => {
  const weird = '\x00\x01\x02'.repeat(10000);
  const r = compress(weird, { thresholdTokens: 50, maxTokens: 20 });
  assert.ok(r.outTokens <= r.rawTokens + 5, `${r.outTokens} vs ${r.rawTokens}`);
});

test('compress: 阈值边界 —— 等于阈值不压缩', () => {
  const text = 'x'.repeat(400);
  const r = compress(text, { thresholdTokens: 10000 });
  assert.equal(r.compressed, false);
});

test('summarizeJson: 同构数组提取统一 schema', () => {
  const arr = Array.from({ length: 10 }, (_, i) => ({ id: i, tag: 'x', ok: true }));
  const s = summarizeJson(JSON.stringify(arr));
  assert.ok(s.text.includes('id'));
  assert.ok(s.text.includes('统一字段 schema'));
  assert.ok(s.stats.maxArrayLen === 10);
});

test('commonSchema: 覆盖度统计', () => {
  const objs = [{ a: 1, b: 2 }, { a: 2, b: 3 }, { a: 4 }];
  const schema = Object.fromEntries(commonSchema(objs));
  assert.ok(schema.a.includes('number'));
  // b 出现在 2/3 个对象里 → 覆盖度 66.67% 四舍五入为 67%
  assert.ok(schema.b.includes('67%'), `期望覆盖度标注，实际 ${schema.b}`);
  // a 出现在全部对象里 → 无覆盖度后缀
  assert.ok(!schema.a.includes('%'), `全覆盖不应带百分比，实际 ${schema.a}`);
});

test('summarizeLog: 错误行被保留', () => {
  const log = makeLog(200);
  const s = summarizeLog(log);
  assert.ok(s.text.includes('ERROR'));
  assert.ok(s.text.includes('connection refused'));
  assert.ok(s.stats.errorLines > 0);
});

test('normalizeTemplate: 数字与 uuid 被归一', () => {
  const t = normalizeTemplate('req 12345 uuid 550e8400-e29b-41d4-a716-446655440000 at /a/b/c.ts');
  assert.ok(t.includes('<n>'));
  assert.ok(t.includes('<uuid>'));
  assert.ok(t.includes('<path>'));
});

test('summarizeCode: 提取符号与 imports', () => {
  const code = `import x from 'y';
export class Foo {
  bar() {}
}
function baz() {}`;
  const s = summarizeCode(code);
  assert.ok(s.text.includes('import'));
  assert.ok(s.text.includes('Foo'));
  assert.ok(s.text.includes('baz'));
});

test('summarizeDiff: 统计文件与增删行', () => {
  const diff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,3 @@
 ctx
+added
+added2
-removed`;
  const s = summarizeDiff(diff);
  assert.equal(s.stats.files, 1);
  assert.equal(s.stats.added, 2);
  assert.equal(s.stats.removed, 1);
});
