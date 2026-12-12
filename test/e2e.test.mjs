import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { StdioTransport } from '../src/transport.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MOCK = path.join(here, '..', 'fixtures', 'mock-mcp-server.mjs');

/**
 * 启动一个 ctxguard 代理进程（真实 stdio 管道），返回客户端传输。
 */
function startProxy(env = {}) {
  const child = spawn(
    process.execPath,
    [
      path.join(here, '..', 'bin', 'ctxguard.mjs'),
      'serve',
      '--command',
      process.execPath,
      '--args',
      JSON.stringify([MOCK]),
      '--threshold',
      '300',
      '--max-tokens',
      '250',
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    },
  );

  const client = new StdioTransport(child.stdout, child.stdin);
  client.child = child;

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const pending = new Map();
  let nextId = 1;
  client.on('message', (msg) => {
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  client.request = (method, params, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`请求超时: ${method}\nstderr: ${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      client.send(msg);
    });

  client.getStderr = () => stderr;
  return client;
}

test('e2e: initialize 握手', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  const res = await c.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(res.serverInfo.name, 'ctxguard');
  assert.ok(res.capabilities.tools);
});

test('e2e: tools/list 透传上游工具并注入 ctxguard 工具', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const res = await c.request('tools/list');
  const names = res.tools.map((x) => x.name);
  assert.ok(names.includes('echo_file'), '上游工具应透传');
  assert.ok(names.includes('ctxguard_search'), '应注入搜索工具');
  assert.ok(names.includes('ctxguard_stats'), '应注入统计工具');
});

test('e2e: 小输出原样返回', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const res = await c.request('tools/call', { name: 'echo_small', arguments: {} });
  assert.equal(res.content[0].text, 'ok');
  assert.equal(res._meta?.ctxguard, undefined, '小输出不应有压缩元数据');
});

test('e2e: 大日志被压缩并附带回源信息', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const res = await c.request('tools/call', {
    name: 'echo_file',
    arguments: { lines: 400 },
  });
  const text = res.content[0].text;
  assert.ok(res._meta.ctxguard.compressed, '应标记为已压缩');
  assert.ok(res._meta.ctxguard.rawTokens > res._meta.ctxguard.outTokens, 'token 应下降');
  assert.ok(text.includes('ctxguard_search'), '应提示回源');
  assert.ok(text.includes('ERROR'), '错误行应保留在摘要里');
});

test('e2e: 大 JSON 被结构化压缩', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const res = await c.request('tools/call', { name: 'echo_json', arguments: { n: 500 } });
  const text = res.content[0].text;
  assert.equal(res._meta.ctxguard.kind, 'json');
  assert.ok(text.includes('array'));
  assert.ok(text.includes('500'), '应报告元素数量');
  assert.ok(res._meta.ctxguard.savedTokens > 5000, `节省应显著，实际 ${res._meta.ctxguard.savedTokens}`);
});

test('e2e: ctxguard_search 能从被压缩内容中回源', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  await c.request('tools/call', { name: 'echo_file', arguments: { lines: 400 } });

  const res = await c.request('tools/call', {
    name: 'ctxguard_search',
    arguments: { query: 'connection refused' },
  });
  const text = res.content[0].text;
  assert.ok(text.includes('命中'), `应命中，实际输出: ${text.slice(0, 200)}`);
  assert.ok(text.includes('connection refused'), '应回源到原文片段');
});

test('e2e: ctxguard_search 支持中文检索', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  await c.request('tools/call', { name: 'echo_chinese', arguments: {} });
  const res = await c.request('tools/call', {
    name: 'ctxguard_search',
    arguments: { query: '用户认证模块' },
  });
  const text = res.content[0].text;
  assert.ok(text.includes('命中'), `中文应命中，实际: ${text.slice(0, 200)}`);
});

test('e2e: ctxguard_stats 报告累计节省', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  await c.request('tools/call', { name: 'echo_json', arguments: { n: 300 } });
  const res = await c.request('tools/call', { name: 'ctxguard_stats', arguments: {} });
  const report = JSON.parse(res.content[0].text);
  assert.ok(report.inSession.savedTokens > 0, '应记录节省 token');
  assert.ok(report.stored.documents > 0);
});

test('e2e: 上游工具报错时原样透传', async (t) => {
  const c = startProxy();
  t.after(() => c.child.kill());
  await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const res = await c.request('tools/call', { name: 'no_such_tool', arguments: {} });
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes('未知工具'));
});
