import test from 'node:test';
import assert from 'node:assert/strict';
import { ContextStore } from '../src/store.mjs';
import { chunkText } from '../src/chunk.mjs';

function seed(store, text, source = 'mcp:test') {
  return store.save({
    source,
    toolName: 'test',
    kind: 'text',
    text,
    chunks: chunkText(text, { targetTokens: 100 }),
  });
}

test('store: 保存与统计', () => {
  const store = new ContextStore(':memory:');
  const text = Array.from({ length: 100 }, (_, i) => `line ${i} content`).join('\n');
  const { docId } = seed(store, text);
  assert.ok(docId > 0);
  const s = store.stats();
  assert.equal(s.documents, 1);
  assert.ok(s.chunks > 0);
  assert.ok(s.rawTokens > 0);
  store.close();
});

test('store: 英文全文检索', () => {
  const store = new ContextStore(':memory:');
  seed(store, 'the quick brown fox jumps over the lazy dog\nsome other content here');
  const hits = store.search('brown fox');
  assert.ok(hits.length > 0, '应命中');
  assert.ok(hits[0].snippet.includes('brown'));
  store.close();
});

test('store: 中文全文检索（trigram 分词）', () => {
  const store = new ContextStore(':memory:');
  seed(store, '用户认证模块在处理登录请求时出现超时，重试机制正常工作。');
  const hits = store.search('用户认证');
  assert.ok(hits.length > 0, '中文应能命中');
  store.close();
});

test('store: 短查询走 LIKE 回退（<3 字符）', () => {
  const store = new ContextStore(':memory:');
  seed(store, 'alpha beta gamma delta epsilon');
  const hits = store.search('ab');
  assert.ok(Array.isArray(hits));
  store.close();
});

test('store: 按 docId 限定检索', () => {
  const store = new ContextStore(':memory:');
  const a = seed(store, 'shared keyword alpha here', 'mcp:a');
  seed(store, 'shared keyword beta here', 'mcp:b');
  const hits = store.search('shared keyword', { docId: a.docId });
  assert.ok(hits.length > 0);
  assert.ok(hits.every((h) => h.docId === a.docId));
  store.close();
});

test('store: 按 source 限定检索', () => {
  const store = new ContextStore(':memory:');
  seed(store, 'findme token alpha', 'mcp:aaa');
  seed(store, 'findme token beta', 'mcp:bbb');
  const hits = store.search('findme token', { source: 'mcp:bbb' });
  assert.ok(hits.length > 0);
  assert.ok(hits.every((h) => h.source === 'mcp:bbb'));
  store.close();
});

test('store: getChunk 回源取回原文', () => {
  const store = new ContextStore(':memory:');
  const marker = 'UNIQUE_MARKER_STRING_XYZ';
  const { chunkIds } = seed(store, `first\n${marker}\nlast`);
  const found = chunkIds.map((id) => store.getChunk(id)).find((c) => c?.text.includes(marker));
  assert.ok(found, '应能取回包含标记的块');
  assert.ok(found.text.includes(marker));
  store.close();
});

test('store: getDocument 拼回完整原文', () => {
  const store = new ContextStore(':memory:');
  const text = Array.from({ length: 60 }, (_, i) => `row ${i}`).join('\n');
  const { docId } = seed(store, text);
  const doc = store.getDocument(docId);
  assert.ok(doc.includes('row 0'));
  assert.ok(doc.includes('row 59'));
  store.close();
});

test('store: 无命中返回空数组', () => {
  const store = new ContextStore(':memory:');
  seed(store, 'some content');
  assert.deepEqual(store.search('zzzznotexistzzzz'), []);
  store.close();
});

test('store: 空查询返回空数组', () => {
  const store = new ContextStore(':memory:');
  seed(store, 'some content');
  assert.deepEqual(store.search('   '), []);
  store.close();
});

test('store: 重复入库互不干扰', () => {
  const store = new ContextStore(':memory:');
  seed(store, 'doc one unique alpha');
  seed(store, 'doc two unique beta');
  const s = store.stats();
  assert.equal(s.documents, 2);
  const hits = store.search('unique alpha');
  assert.ok(hits.length > 0);
  store.close();
});
