import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StdioTransport } from '../src/transport.mjs';
import { readRefetchLog } from '../src/refetch-log.mjs';
import { REFETCH_VERDICTS } from '../src/refetch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const BIN = path.join(ROOT, 'bin', 'ctxguard.mjs');
const MOCK = path.join(ROOT, 'fixtures', 'mock-mcp-server.mjs');

const tmp = mkdtempSync(path.join(tmpdir(), 'ctxguard-cli-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

/** 写一份 JSONL 日志。 */
function writeLog(name, events) {
  const p = path.join(tmp, name);
  writeFileSync(p, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return p;
}

const DELIVER_LOG = {
  v: 1,
  t: 'deliver',
  session: 's1',
  docId: 1,
  kind: 'log',
  source: 'mcp:read_file',
  compressed: true,
  mode: 'subset',
  coveredRanges: [[1, 2]],
  totalLines: 100,
  evaluableLines: 100,
  rawTokens: 2000,
  outTokens: 200,
  summaryTokens: 180,
  budget: 400,
};

function runCli(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
}

test('refetch：命中已投递行 → healthy，退出码 0', () => {
  const log = writeLog('ok.jsonl', [
    DELIVER_LOG,
    { t: 'search', query: 'boom', hits: [{ docId: 1, chunkId: 1, ord: 0, startLine: 1, endLine: 2, matchedLines: [1, 2], tokens: 30 }] },
  ]);
  const r = runCli(['refetch', '--log', log]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /结论: healthy/);
  assert.match(r.stdout, /漏投递率\s+:\s+0\.0%/);
});

test('refetch：命中未投递行 → gap，退出码 1', () => {
  const log = writeLog('gap.jsonl', [
    DELIVER_LOG,
    { t: 'search', query: 'boom', hits: [{ docId: 1, chunkId: 1, ord: 0, startLine: 50, endLine: 51, matchedLines: [50, 51], tokens: 30 }] },
  ]);
  const r = runCli(['refetch', '--log', log]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /结论: gap/);
  assert.match(r.stdout, /漏投递率\s+:\s+100\.0%/);
});

test('refetch：只有结构化回源 → 证据不足，退出码 3', () => {
  const log = writeLog('structural.jsonl', [
    { ...DELIVER_LOG, docId: 2, kind: 'json', mode: 'structural', coveredRanges: [] },
    { t: 'search', query: 'order', hits: [{ docId: 2, chunkId: 9, ord: 0, startLine: 1, endLine: 1, matchedLines: [1], tokens: 40 }] },
  ]);
  const r = runCli(['refetch', '--log', log]);
  assert.equal(r.status, 3, '证据不足必须与"发现问题"分开');
  assert.match(r.stdout, /结论: insufficient-evidence/);
});

test('refetch：空日志 → 证据不足，退出码 3', () => {
  const log = writeLog('empty.jsonl', []);
  const r = runCli(['refetch', '--log', log]);
  assert.equal(r.status, 3);
});

test('refetch：坏行不影响退出码判定，但会写进报告', () => {
  const p = path.join(tmp, 'broken.jsonl');
  writeFileSync(
    p,
    `${JSON.stringify(DELIVER_LOG)}\n{not json}\n${JSON.stringify({
      t: 'search',
      query: 'boom',
      hits: [{ docId: 1, chunkId: 1, ord: 0, startLine: 1, endLine: 1, matchedLines: [1], tokens: 10 }],
    })}\n`,
    'utf8',
  );
  const r = runCli(['refetch', '--log', p]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /日志坏行\s+:\s+1/);
});

test('refetch：参数缺失 / 文件不存在 → 退出码 2', () => {
  assert.equal(runCli(['refetch']).status, 2);
  assert.equal(runCli(['refetch', '--log', path.join(tmp, 'nope.jsonl')]).status, 2);
});

test('refetch：--policy-out 落盘，内容与指纹可校验', () => {
  const log = writeLog('policy.jsonl', [
    DELIVER_LOG,
    { t: 'search', query: 'boom', hits: [{ docId: 1, chunkId: 1, ord: 0, startLine: 50, endLine: 51, matchedLines: [50, 51], tokens: 30 }] },
  ]);
  const out = path.join(tmp, 'policy-out.json');
  const r = runCli(['refetch', '--log', log, '--min-samples', '1', '--policy-out', out]);
  assert.equal(r.status, 1);
  assert.ok(existsSync(out), '策略文件必须真的写出来');

  const policy = JSON.parse(readFileSync(out, 'utf8'));
  assert.match(policy.fingerprint, /^[0-9a-f]{64}$/);
  const entry = policy.entries.find((e) => e.kind === 'log');
  assert.equal(entry.action, 'raise');
  assert.equal(entry.currentBudget, 400);
  assert.equal(entry.nextBudget, 600);

  // 指纹必须与落盘内容自洽
  const verify = runCli(['policy', 'verify', '--file', out, '--fingerprint', policy.fingerprint]);
  assert.equal(verify.status, 0);

  // 改一个预算 → 漂移必须被抓住
  const tampered = path.join(tmp, 'policy-tampered.json');
  const copy = JSON.parse(readFileSync(out, 'utf8'));
  copy.entries[0].nextBudget += 1;
  writeFileSync(tampered, `${JSON.stringify(copy, null, 2)}\n`, 'utf8');
  const bad = runCli(['policy', 'verify', '--file', tampered, '--fingerprint', policy.fingerprint]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /漂移/);
});

test('policy：show 能读出条目，参数错误退出 2', () => {
  const p = path.join(tmp, 'show.json');
  writeFileSync(
    p,
    `${JSON.stringify({ fingerprint: 'f'.repeat(64), params: {}, entries: [{ kind: 'log', action: 'hold', currentBudget: 400, nextBudget: 400, reason: 'x' }] }, null, 2)}\n`,
    'utf8',
  );
  const r = runCli(['policy', 'show', '--file', p]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /log/);
  assert.match(r.stdout, /hold/);

  assert.equal(runCli(['policy']).status, 2);
  assert.equal(runCli(['policy', 'show']).status, 2);
  assert.equal(runCli(['policy', 'nope', '--file', p]).status, 2);
  assert.equal(runCli(['policy', 'verify', '--file', p]).status, 2);
});

test('refetch：--json 输出可被程序消费', () => {
  const log = writeLog('jsonout.jsonl', [
    DELIVER_LOG,
    { t: 'search', query: 'boom', hits: [{ docId: 1, chunkId: 1, ord: 0, startLine: 50, endLine: 51, matchedLines: [50, 51], tokens: 30 }] },
  ]);
  const r = runCli(['refetch', '--log', log, '--json']);
  assert.equal(r.status, 1);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.analysis.outcome, 'gap');
  assert.equal(parsed.analysis.counts.search, 1);
  assert.match(parsed.policy.fingerprint, /^[0-9a-f]{64}$/);
});

test('serve --refetch-log：真实代理会话产出可分析的日志', async (t) => {
  const logPath = path.join(tmp, 'session.jsonl');
  const child = spawn(
    process.execPath,
    [
      BIN,
      'serve',
      '--command',
      process.execPath,
      '--args',
      JSON.stringify([MOCK]),
      '--threshold',
      '300',
      '--max-tokens',
      '250',
      '--refetch-log',
      logPath,
      '--session',
      'e2e',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  t.after(() => child.kill());

  const client = new StdioTransport(child.stdout, child.stdin);
  const pending = new Map();
  let nextId = 1;
  client.on('message', (msg) => {
    if (msg.id === undefined || !pending.has(msg.id)) return;
    const rec = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) rec.reject(new Error(msg.error.message));
    else rec.resolve(msg.result);
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      client.send(msg);
    });

  await request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const call = await request('tools/call', { name: 'echo_file', arguments: {} });
  assert.equal(call._meta.ctxguard.kind, 'log');
  await request('tools/call', { name: 'ctxguard_search', arguments: { query: 'attempt 0' } });

  // 等日志落盘（appendFileSync 是同步的，这里只是给子进程一点时间）
  await new Promise((r) => setTimeout(r, 150));
  child.kill();

  const { events, malformed } = readRefetchLog(logPath);
  assert.equal(malformed, 0);
  const deliver = events.find((e) => e.t === 'deliver');
  const search = events.find((e) => e.t === 'search');
  assert.ok(deliver, '必须记到投递事件');
  assert.ok(search, '必须记到回源事件');
  assert.equal(deliver.session, 'e2e');
  assert.equal(deliver.kind, 'log');
  assert.equal(deliver.mode, 'subset');
  assert.ok(deliver.coveredRanges.length > 0, '摘要覆盖映射不能是空的');
  assert.ok(search.hits[0].matchedLines.length > 0, '命中行必须被定位出来');

  // 端到端：这份真实日志必须判成 covered（搜的是摘要保留的第 1 行）
  const r = runCli(['refetch', '--log', logPath]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /结论: healthy/);
  assert.match(r.stdout, new RegExp(REFETCH_VERDICTS.COVERED));
});
