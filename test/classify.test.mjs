import test from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../src/classify.mjs';

test('classify: JSON', () => {
  const r = classify(JSON.stringify({ a: 1, b: [1, 2, 3] }));
  assert.equal(r.kind, 'json');
  assert.equal(r.confidence, 1);
});

test('classify: 非法 JSON 不误判为 json', () => {
  const r = classify('{ this is not json ');
  assert.notEqual(r.kind, 'json');
});

test('classify: 日志', () => {
  const log = Array.from(
    { length: 20 },
    (_, i) => `2026-12-10T10:00:0${i % 10} INFO message number ${i}`,
  ).join('\n');
  const r = classify(log);
  assert.equal(r.kind, 'log');
});

test('classify: diff', () => {
  const diff = [
    'diff --git a/x.ts b/x.ts',
    '--- a/x.ts',
    '+++ b/x.ts',
    '@@ -1,3 +1,4 @@',
    ' ctx',
    '+added',
    '-removed',
  ].join('\n');
  const r = classify(diff);
  assert.equal(r.kind, 'diff');
});

test('classify: 栈追踪', () => {
  const trace = [
    'Traceback (most recent call last):',
    '  File "a.py", line 10, in foo',
    '  File "b.py", line 20, in bar',
    'ValueError: boom',
  ].join('\n');
  const r = classify(trace);
  assert.equal(r.kind, 'stacktrace');
});

test('classify: 代码', () => {
  const code = `export function hello() {
  const x = 1;
  return x;
}`;
  const r = classify(code);
  assert.equal(r.kind, 'code');
});

test('classify: CSV', () => {
  const csv = 'id,name,value\n1,alpha,10\n2,beta,20\n3,gamma,30';
  const r = classify(csv);
  assert.equal(r.kind, 'csv');
});

test('classify: 纯文本兜底', () => {
  const r = classify('这是一段没有任何特征标记的普通文字内容。');
  assert.ok(['text', 'code'].includes(r.kind));
});

test('classify: 空内容', () => {
  const r = classify('');
  assert.equal(r.kind, 'text');
  assert.equal(r.confidence, 0);
});

test('classify: 文件名后缀提示兜底', () => {
  const r = classify('some random content', { hint: 'data.json' });
  assert.equal(r.kind, 'json');
});
