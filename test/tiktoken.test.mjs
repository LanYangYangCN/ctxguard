/**
 * 精确分词器测试 —— 与官方 tiktoken cl100k_base **逐 token id 一致**。
 *
 * 基准值由官方 tiktoken 生成：
 *   python3 -c "import tiktoken; print(tiktoken.get_encoding('cl100k_base').encode('hello'))"
 *
 * 完整的一致性校验（随机语料 + 全码点字符类比对）见：
 *   tools/verify_tokenizer.py   14 类真实语料逐 token 对比
 *   tools/fuzz_tokenizer.py     随机生成文本逐 token 对比
 *   tools/diff_charset.py       \s / \p{L} / \p{N} 全码点字符集比对
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { getTokenizer, tokenizerAvailable } from '../src/tiktoken.mjs';
import { countTokens, truncateToTokens, tokenizerMode, trimIncompleteUtf8 } from '../src/tokens.mjs';

const tok = getTokenizer();

/** 官方 tiktoken 的基准结果（由 tiktoken 0.14.0 / cl100k_base 生成）。 */
const BASELINE = [
  { name: 'hello', text: 'hello', ids: [15339] },
  { name: 'hello world', text: 'hello world', ids: [15339, 1917] },
  {
    name: '英文句子',
    text: 'The quick brown fox jumps over the lazy dog.',
    ids: [791, 4062, 14198, 39935, 35308, 927, 279, 16053, 5679, 13],
  },
  {
    name: '中文句子',
    text: '用户认证模块在处理登录请求时出现超时。',
    ids: [20600, 30051, 34577, 54872, 28638, 245, 19000, 55642, 36515, 35959, 13646, 20834, 47551, 72404, 13646, 1811],
  },
  {
    name: '缩写',
    text: "I'm sure it's John's don't won't can't",
    ids: [40, 2846, 2771, 433, 596, 3842, 596, 1541, 956, 2834, 956, 649, 956],
  },
  {
    name: 'Unicode 混合',
    text: 'café naïve über 中文测试 😀🎉',
    ids: [936, 59958, 95980, 588, 14104, 73958, 17161, 82805, 91416, 9468, 236, 231],
  },
  {
    name: '数字',
    text: '3.14159 2.71828 1e10 0x1F',
    ids: [18, 13, 9335, 2946, 220, 17, 13, 21982, 1591, 220, 16, 68, 605, 220, 15, 87, 16, 37],
  },
  {
    name: '纯符号',
    text: '!!!???...---___+++===<<>>()[]{}',
    ids: [12340, 34115, 1131, 4521, 6101, 63830, 8880, 2501, 62686, 1318, 6390],
  },
  {
    name: '带 BOM',
    text: '﻿hello',
    ids: [3305, 15339],
  },
];

test('tokenizer: 词表可用', () => {
  assert.equal(tokenizerAvailable(), true);
  assert.equal(tok.nVocab, 100256);
});

test('tokenizer: 与官方 tiktoken 逐 token id 一致', () => {
  for (const c of BASELINE) {
    assert.deepEqual(tok.encode(c.text), c.ids, `用例「${c.name}」的 token id 不一致`);
    assert.equal(tok.count(c.text), c.ids.length, `用例「${c.name}」的 token 数不一致`);
  }
});

test('tokenizer: 编码解码可逆', () => {
  for (const c of BASELINE) {
    const ids = tok.encode(c.text);
    assert.equal(tok.decode(ids), c.text, `用例「${c.name}」解码后与原文不符`);
  }
});

test('tokenizer: 空输入与非法输入', () => {
  assert.deepEqual(tok.encode(''), []);
  assert.deepEqual(tok.encode(null), []);
  assert.deepEqual(tok.encode(undefined), []);
  assert.equal(tok.count(''), 0);
  assert.equal(tok.count(null), 0);
});

test('tokenizer: BOM 不被当作空白切开（JS \\s 与 Python \\s 的差异点）', () => {
  // Python 的 \s 不含 U+FEFF，JS 的 \s 含 —— 必须以 Python 为准
  assert.equal(tok.count('﻿hello'), 2);
  assert.equal(tok.count('hello'), 1);
});

test('tokens: 精确模式计数', () => {
  assert.equal(tokenizerMode(), 'exact');
  assert.equal(countTokens('hello'), 1);
  assert.equal(countTokens('The quick brown fox jumps over the lazy dog.'), 10);
  assert.equal(countTokens(''), 0);
  assert.equal(countTokens(null), 0);
});

test('tokens: 启发式降级模式仍然可用', () => {
  assert.equal(tokenizerMode({ mode: 'heuristic' }), 'heuristic');
  const est = countTokens('hello world', { mode: 'heuristic' });
  assert.ok(est > 0);
});

test('tokens: 截断到预算内', () => {
  const log = '2026-12-10T10:00:00.123Z INFO handled req-100001 in 37ms\n'.repeat(200);
  const r = truncateToTokens(log, 100);
  assert.equal(r.truncated, true);
  assert.ok(r.tokens <= 100, `实际 ${r.tokens} tok 超出预算 100`);
  assert.ok(r.text.includes('[ctxguard]'));
  assert.ok(log.startsWith(r.text.slice(0, 50)));
});

test('tokens: 未超预算时原样返回', () => {
  const r = truncateToTokens('hello', 100);
  assert.equal(r.truncated, false);
  assert.equal(r.text, 'hello');
  assert.equal(r.tokens, 1);
});

test('tokens: 截断中文不产生 U+FFFD 替换字符', () => {
  const cjk = '用户认证模块在处理登录请求时出现超时，重试机制正常工作。'.repeat(200);
  const r = truncateToTokens(cjk, 30);
  assert.equal(r.truncated, true);
  assert.ok(!r.text.includes('�'), '截断处出现了 UTF-8 替换字符');
  assert.ok(r.tokens <= 30, `实际 ${r.tokens} tok 超出预算 30`);
});

test('tokens: trimIncompleteUtf8 裁掉不完整的多字节序列', () => {
  const buf = Buffer.from('中', 'utf8'); // 3 字节
  assert.equal(buf.length, 3);
  assert.equal(trimIncompleteUtf8(buf.subarray(0, 2)).length, 0);
  assert.equal(trimIncompleteUtf8(buf.subarray(0, 3)).length, 3);
  assert.equal(trimIncompleteUtf8(Buffer.from('ab', 'utf8')).length, 2);
});
