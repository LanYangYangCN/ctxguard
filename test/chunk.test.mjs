import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkText } from '../src/chunk.mjs';

test('chunkText: 空输入', () => {
  assert.deepEqual(chunkText(''), []);
  assert.deepEqual(chunkText(null), []);
});

test('chunkText: 短文本返回单块', () => {
  const chunks = chunkText('a\nb\nc');
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[0].endLine, 3);
});

test('chunkText: ord 连续且从 0 开始', () => {
  const text = Array.from({ length: 500 }, (_, i) => `line ${i} content here`).join('\n');
  const chunks = chunkText(text, { targetTokens: 50 });
  assert.ok(chunks.length > 1);
  chunks.forEach((c, i) => assert.equal(c.ord, i));
});

test('chunkText: 行号单调递增', () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
  const chunks = chunkText(text, { targetTokens: 40 });
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(chunks[i].startLine > chunks[i - 1].startLine, '块起始行应递增');
  }
});

test('chunkText: 内容不丢失 —— 所有块拼接覆盖原文行', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `unique-line-${i}`);
  const text = lines.join('\n');
  const chunks = chunkText(text, { targetTokens: 30 });
  const joined = chunks.map((c) => c.text).join('\n');
  for (const l of lines) {
    assert.ok(joined.includes(l), `缺失行: ${l}`);
  }
});

test('chunkText: 超长单行被硬切', () => {
  const long = 'x'.repeat(20000);
  const chunks = chunkText(long, { targetTokens: 100 });
  assert.ok(chunks.length > 1);
  const total = chunks.reduce((s, c) => s + c.text.length, 0);
  assert.equal(total, 20000);
});

test('chunkText: 每块 token 数大致受控', () => {
  const text = Array.from({ length: 400 }, (_, i) => `line ${i} with some words`).join('\n');
  const chunks = chunkText(text, { targetTokens: 100 });
  // 允许少量溢出（重叠行会略微超出），但不应离谱
  for (const c of chunks) {
    assert.ok(c.tokens < 400, `块 token ${c.tokens} 过大`);
  }
});
