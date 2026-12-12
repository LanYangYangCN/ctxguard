import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, truncateToBudget, savingRate } from '../src/tokenizer.mjs';

test('estimateTokens: 空与非法输入', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens(12345), 0);
});

test('estimateTokens: 单调性 —— 文本越长 token 越多', () => {
  const base = 'hello world this is a test of the tokenizer ';
  let prev = 0;
  for (let i = 1; i <= 20; i += 1) {
    const t = estimateTokens(base.repeat(i));
    assert.ok(t > prev, `第 ${i} 次应严格大于上一次`);
    prev = t;
  }
});

test('estimateTokens: CJK 密度高于同长度 ASCII', () => {
  const cjk = '用户认证模块错误处理'.repeat(10);
  const ascii = 'abcdefghij'.repeat(10);
  const cjkTokens = estimateTokens(cjk);
  const asciiTokens = estimateTokens(ascii);
  assert.ok(cjkTokens > asciiTokens, 'CJK 同字节数应产生更多 token');
});

test('estimateTokens: 混合中英文合理落在区间内', () => {
  const mixed = '用户认证 login failed 连接超时 timeout';
  const t = estimateTokens(mixed);
  assert.ok(t > 3 && t < 40, `期望 3..40，实际 ${t}`);
});

test('truncateToBudget: 未超预算时原样返回', () => {
  const text = 'short text';
  const r = truncateToBudget(text, 1000);
  assert.equal(r.truncated, false);
  assert.equal(r.text, text);
  assert.equal(r.keptRatio, 1);
});

test('truncateToBudget: 超预算时截断且带标记', () => {
  const text = 'line of content\n'.repeat(500);
  const r = truncateToBudget(text, 50);
  assert.equal(r.truncated, true);
  assert.ok(r.text.includes('ctxguard'));
  assert.ok(r.tokens <= 50, `实际 ${r.tokens} 应 <= 50`);
  assert.ok(r.keptRatio < 1);
});

test('truncateToBudget: 极小预算也不崩', () => {
  const text = 'x'.repeat(10000);
  const r = truncateToBudget(text, 1);
  assert.equal(r.truncated, true);
  assert.ok(typeof r.text === 'string');
  assert.ok(r.tokens <= Math.max(1, 1 + 10));
});

test('truncateToBudget: 保留内容是原文前缀', () => {
  const text = 'ABCDEFGHIJ'.repeat(100);
  const r = truncateToBudget(text, 20);
  assert.ok(text.startsWith(r.text.slice(0, 20)));
});

test('savingRate', () => {
  assert.equal(savingRate(100, 25), '75.0%');
  assert.equal(savingRate(0, 0), '0.0%');
  assert.equal(savingRate(100, 100), '0.0%');
});
