#!/usr/bin/env node
/**
 * 回源闭环 demo —— 真跑三个代理会话，不是手写日志。
 *
 * 每个场景都启动一个真实的 ctxguard 代理进程（stdio JSON-RPC），
 * 让它代理 fixtures/mock-mcp-server.mjs，产生真实的压缩与回源事件，
 * 落成 JSONL，再用 refetch / policy 两个子命令分析。
 *
 * 断言口径：**断到枚举值**（verdict / outcome / exit code），
 * 不是"非空"或"length > 0"—— 后者会让结论降级的 bug 照样绿。
 *
 * 运行：npm run demo:refetch
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { StdioTransport } from '../src/transport.mjs';
import { readRefetchLog } from '../src/refetch-log.mjs';
import {
  analyzeRefetch,
  renderRefetchReport,
  REFETCH_VERDICTS,
  REFETCH_OUTCOMES,
} from '../src/refetch.mjs';
import { deriveBudgetPolicy, POLICY_ACTIONS } from '../src/policy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const BIN = path.join(ROOT, 'bin', 'ctxguard.mjs');
const MOCK = path.join(ROOT, 'fixtures', 'mock-mcp-server.mjs');

const tmp = mkdtempSync(path.join(tmpdir(), 'ctxguard-refetch-'));
let passed = 0;

/**
 * 起一个真实代理会话，按脚本调用工具，返回日志分析结果。
 *
 * @param {{name: string, tools?: string[], queries: string[]}} plan
 */
async function runSession(plan) {
  const logPath = path.join(tmp, `${plan.name}.jsonl`);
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
      plan.name,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const client = new StdioTransport(child.stdout, child.stdin);
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    stderr += d;
  });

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
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`请求超时: ${method}\n${stderr}`));
      }, 20000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined) msg.params = params;
      client.send(msg);
    });

  await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'demo', version: '1' },
  });

  const deliveries = [];
  for (const tool of plan.tools ?? []) {
    const res = await request('tools/call', { name: tool, arguments: {} });
    deliveries.push({ tool, meta: res?._meta?.ctxguard ?? null });
  }
  for (const q of plan.queries) {
    await request('tools/call', { name: 'ctxguard_search', arguments: { query: q } });
  }

  child.kill();
  await new Promise((r) => child.once('exit', r));

  const { events, malformed } = readRefetchLog(logPath);
  const analysis = analyzeRefetch(events, { malformed });
  return { logPath, analysis, deliveries };
}

function ok(label) {
  passed += 1;
  console.log(`  ✓ ${label}`);
}

function section(title) {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`);
}

async function main() {
  console.log('ctxguard v0.3.0 · 回源闭环 demo');
  console.log(`临时目录: ${tmp}`);

  // ── 场景 A：Agent 回源要的正是摘要里已经有的 ───────────────────────────
  section('场景 A · 摘要够用（回源命中已投递行）');
  // 这两个查询串只在"被摘要保留的那几行"里出现：
  //   attempt 0              → 第 1 行的 ERROR
  //   slow query took 1211ms → 第 12 行的 WARN（摘要只展示前 12 条异常行）
  const a = await runSession({
    name: 'a-covered',
    tools: ['echo_file'],
    queries: ['attempt 0', 'slow query took 1211ms'],
  });
  console.log(renderRefetchReport(a.analysis));
  assert.ok(
    a.analysis.verdictCounts[REFETCH_VERDICTS.COVERED] > 0,
    '场景 A 应至少有一次 covered 归因',
  );
  assert.equal(
    a.analysis.verdictCounts[REFETCH_VERDICTS.GAP],
    0,
    '场景 A 不应出现 gap —— 搜的是摘要里保留的 WARN 行',
  );
  assert.equal(a.analysis.outcome, REFETCH_OUTCOMES.HEALTHY, '场景 A 结论应为 healthy');
  ok('归因 covered 且无 gap，结论 healthy');

  // ── 场景 B：Agent 回源要的是被折叠掉的行 ──────────────────────────────
  section('场景 B · 摘要漏了（回源命中被折叠的 INFO 行）');
  const b = await runSession({
    name: 'b-gap',
    tools: ['echo_file'],
    queries: ['req-100012', 'req-100013', 'req-100014'],
  });
  console.log(renderRefetchReport(b.analysis));
  assert.ok(
    b.analysis.verdictCounts[REFETCH_VERDICTS.GAP] > 0,
    '场景 B 应出现 gap —— INFO 行被折叠成模板计数',
  );
  assert.equal(b.analysis.outcome, REFETCH_OUTCOMES.GAP, '场景 B 结论应为 gap');
  assert.ok(b.analysis.fidelity.gapLineRate > 0.15, '场景 B 漏投递率应超过阈值');
  ok(`归因 gap，漏投递率 ${(b.analysis.fidelity.gapLineRate * 100).toFixed(1)}%，结论 gap`);

  // ── 场景 C：结构化摘要不该被判"漏投递" ────────────────────────────────
  section('场景 C · 结构化摘要（json）—— 回源是设计使然');
  const c = await runSession({
    name: 'c-structural',
    tools: ['echo_json'],
    queries: ['order-item-137'],
  });
  console.log(renderRefetchReport(c.analysis));
  assert.ok(
    c.analysis.verdictCounts[REFETCH_VERDICTS.STRUCTURAL] > 0,
    '场景 C 应出现 structural 归因',
  );
  assert.equal(
    c.analysis.fidelity.returnedLines,
    0,
    '结构化回源不得计入保真核算的分母',
  );
  assert.equal(
    c.analysis.outcome,
    REFETCH_OUTCOMES.INSUFFICIENT,
    '只有结构化回源时结论应为证据不足，而不是"健康"',
  );
  ok('归因 structural，保真层无样本，结论 insufficient-evidence');

  // ── CLI：refetch 的退出码与策略推导 ──────────────────────────────────
  section('CLI · refetch 退出码 + 策略推导（--min-samples 3）');
  const policyPath = path.join(tmp, 'policy.json');
  const cli = spawnSync(
    process.execPath,
    [BIN, 'refetch', '--log', b.logPath, '--min-samples', '3', '--policy-out', policyPath],
    { encoding: 'utf8' },
  );
  process.stdout.write(cli.stdout);
  if (cli.stderr) process.stderr.write(cli.stderr);

  assert.equal(cli.status, 1, 'refetch 对 gap 会话应退出 1');
  ok('refetch 退出码 = 1（发现问题）');

  const policy = JSON.parse(readFileSync(policyPath, 'utf8'));
  const logEntry = policy.entries.find((e) => e.kind === 'log');
  assert.ok(logEntry, '策略里应有 log 类型条目');
  assert.equal(logEntry.action, POLICY_ACTIONS.RAISE, '样本足够且漏投递偏高时应加预算');
  assert.ok(logEntry.nextBudget > logEntry.currentBudget, '加预算必须真的变大');
  ok(`策略动作 ${logEntry.action}：${logEntry.currentBudget} → ${logEntry.nextBudget}`);

  // 冷启动：同一份日志用默认 minSamples=8 时应当"不调"
  const cold = deriveBudgetPolicy(b.analysis, { minSamples: 8 });
  const coldLog = cold.entries.find((e) => e.kind === 'log');
  assert.equal(coldLog.action, POLICY_ACTIONS.NO_DATA, '样本不足时应为 no-data 而不是 hold');
  ok('冷启动（样本 3 < 8）动作为 no-data，与 hold 严格区分');

  // ── CLI：策略指纹锁定 ────────────────────────────────────────────────
  section('CLI · policy verify（指纹锁定）');
  const verifyOk = spawnSync(
    process.execPath,
    [BIN, 'policy', 'verify', '--file', policyPath, '--fingerprint', policy.fingerprint],
    { encoding: 'utf8' },
  );
  assert.equal(verifyOk.status, 0, '指纹一致时应退出 0');
  ok('指纹一致 → 退出码 0');

  const tampered = JSON.parse(readFileSync(policyPath, 'utf8'));
  tampered.entries[0].nextBudget += 100;
  const tamperedPath = path.join(tmp, 'policy-tampered.json');
  writeFileSync(tamperedPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
  const verifyBad = spawnSync(
    process.execPath,
    [BIN, 'policy', 'verify', '--file', tamperedPath, '--fingerprint', policy.fingerprint],
    { encoding: 'utf8' },
  );
  assert.equal(verifyBad.status, 1, '策略被改动后应退出 1');
  ok('策略被改 → 退出码 1（漂移被抓住）');

  // ── 优化前后对比 ────────────────────────────────────────────────────
  section('优化前后对比：同一份会话日志，两种口径');
  const e = b.analysis.economics;
  const c2 = b.analysis.counts;
  console.log('  v0.2.0 口径（只有输入指标）');
  console.log(`    节省 token      : ${e.savedTokens} / ${e.rawTokens}`);
  console.log(`    压缩率          : ${(e.compressionRate * 100).toFixed(1)}%（看起来很好）`);
  console.log('  v0.3.0 口径（投递之后发生了什么）');
  console.log(`    回源 ${c2.search} 次，命中 ${c2.hits} 块`);
  console.log(`    漏投递率        : ${(b.analysis.fidelity.gapLineRate * 100).toFixed(1)}%`);
  console.log(`    白压率          : ${(b.analysis.fidelity.redundantLineRate * 100).toFixed(1)}%`);
  console.log(`    净节省          : ${e.netTokens} tok（占节省额 ${(e.netRate * 100).toFixed(1)}%）`);
  console.log('  结论：v0.2.0 只能看到"省了 97%"，v0.3.0 才看出"其中有一部分是白省的"。');

  console.log(`\n全部通过：${passed} 项断言`);
  rmSync(tmp, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(`\n✗ demo 失败: ${err.message}`);
  console.error(err.stack);
  process.exitCode = 1;
});
