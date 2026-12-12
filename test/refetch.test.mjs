import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REFETCH_VERDICTS,
  REFETCH_OUTCOMES,
  matchLineNumbers,
  attributeHit,
  buildDocIndex,
  analyzeRefetch,
  renderRefetchReport,
} from '../src/refetch.mjs';
import { COVERAGE_MODES } from '../src/coverage.mjs';

/** 造一份投递记录。 */
function deliver(over = {}) {
  return {
    t: 'deliver',
    docId: 1,
    kind: 'log',
    source: 'mcp:read_file',
    compressed: true,
    mode: COVERAGE_MODES.SUBSET,
    coveredRanges: [[1, 2], [10, 10]],
    rawTokens: 1000,
    outTokens: 100,
    summaryTokens: 90,
    budget: 400,
    totalLines: 40,
    evaluableLines: 40,
    ...over,
  };
}

/** 造一份搜索事件。 */
function search(hits, over = {}) {
  return { t: 'search', query: 'boom', hits, ...over };
}

test('matchLineNumbers：短语命中优先，返回 1-based 行号', () => {
  const text = [
    'alpha line one',
    'beta connection refused here',
    'gamma line three',
  ].join('\n');
  const r = matchLineNumbers(text, 7, 'connection refused');
  assert.equal(r.mode, 'phrase');
  assert.deepEqual(r.lines, [8]);
});

test('matchLineNumbers：短语没命中时退化为 token 命中', () => {
  const text = ['alpha boom', 'beta silence', 'gamma nothing'].join('\n');
  const r = matchLineNumbers(text, 1, 'boom quiet');
  assert.equal(r.mode, 'token');
  assert.deepEqual(r.lines, [1]);
});

test('matchLineNumbers：都不命中返回 none，且空输入不崩', () => {
  assert.deepEqual(matchLineNumbers('aaa\nbbb', 1, 'zzz'), { lines: [], mode: 'none' });
  assert.deepEqual(matchLineNumbers('', 1, 'zzz'), { lines: [], mode: 'none' });
  assert.deepEqual(matchLineNumbers('aaa', 1, ''), { lines: [], mode: 'none' });
  assert.deepEqual(matchLineNumbers(null, null, 'x'), { lines: [], mode: 'none' });
});

test('matchLineNumbers：startLine 缺失时按 1 起算', () => {
  const r = matchLineNumbers('x\nboom here', null, 'boom');
  assert.deepEqual(r.lines, [2]);
});

test('attributeHit：covered —— 命中行全部在摘要里', () => {
  const docs = buildDocIndex([deliver()]);
  const a = attributeHit({ docId: 1, chunkId: 5, startLine: 1, endLine: 3, matchedLines: [1, 2] }, docs);
  assert.equal(a.verdict, REFETCH_VERDICTS.COVERED);
  assert.equal(a.granularity, 'line');
  assert.equal(a.totalLines, 2);
  assert.equal(a.newLines, 0);
});

test('attributeHit：gap —— 命中行一行都不在摘要里', () => {
  const docs = buildDocIndex([deliver()]);
  const a = attributeHit({ docId: 1, chunkId: 5, startLine: 20, endLine: 25, matchedLines: [20, 21] }, docs);
  assert.equal(a.verdict, REFETCH_VERDICTS.GAP);
  assert.equal(a.newLines, 2);
});

test('attributeHit：partial —— 部分命中行在摘要里', () => {
  const docs = buildDocIndex([deliver()]);
  const a = attributeHit({ docId: 1, chunkId: 5, startLine: 1, endLine: 20, matchedLines: [1, 20] }, docs);
  assert.equal(a.verdict, REFETCH_VERDICTS.PARTIAL);
  assert.equal(a.coveredLines, 1);
  assert.equal(a.newLines, 1);
});

test('attributeHit：无命中行时退化到块区间，并标明口径', () => {
  const docs = buildDocIndex([deliver()]);
  const a = attributeHit({ docId: 1, chunkId: 5, startLine: 10, endLine: 10 }, docs);
  assert.equal(a.granularity, 'range');
  assert.equal(a.verdict, REFETCH_VERDICTS.COVERED);
  assert.equal(a.totalLines, 1);
});

test('attributeHit：structural —— json 回源不计保真', () => {
  const docs = buildDocIndex([
    deliver({ docId: 2, kind: 'json', mode: COVERAGE_MODES.STRUCTURAL, coveredRanges: [] }),
  ]);
  const a = attributeHit({ docId: 2, chunkId: 9, startLine: 1, endLine: 5, matchedLines: [1] }, docs);
  assert.equal(a.verdict, REFETCH_VERDICTS.STRUCTURAL);
  assert.equal(a.totalLines, 0);
});

test('attributeHit：uncompressed / echo / unlocated / foreign 各走各的分支', () => {
  const docs = buildDocIndex([
    deliver({ docId: 3, compressed: false, mode: COVERAGE_MODES.STRUCTURAL }),
    deliver({ docId: 4 }),
  ]);
  assert.equal(
    attributeHit({ docId: 3, chunkId: 1, startLine: 1, endLine: 2 }, docs).verdict,
    REFETCH_VERDICTS.UNCOMPRESSED,
  );
  assert.equal(
    attributeHit({ docId: 4, chunkId: 1, ord: -1, startLine: null, endLine: null }, docs).verdict,
    REFETCH_VERDICTS.ECHO,
  );
  assert.equal(
    attributeHit({ docId: 4, chunkId: 1, startLine: null, endLine: null }, docs).verdict,
    REFETCH_VERDICTS.UNLOCATED,
  );
  assert.equal(
    attributeHit({ docId: 99, chunkId: 1, startLine: 1, endLine: 2 }, docs).verdict,
    REFETCH_VERDICTS.FOREIGN,
  );
});

test('attributeHit：docs 不是 Map 时不崩，判 foreign', () => {
  const a = attributeHit({ docId: 1, chunkId: 1, startLine: 1, endLine: 1 }, null);
  assert.equal(a.verdict, REFETCH_VERDICTS.FOREIGN);
});

test('buildDocIndex：跳过 docId 非法的投递记录', () => {
  const docs = buildDocIndex([deliver({ docId: -1 }), deliver({ docId: 'x' }), deliver({ docId: 7 })]);
  assert.equal(docs.size, 1);
  assert.ok(docs.has(7));
});

test('analyzeRefetch：空日志 → 证据不足，不是"健康"', () => {
  const r = analyzeRefetch([]);
  assert.equal(r.outcome, REFETCH_OUTCOMES.INSUFFICIENT);
  assert.equal(r.fidelity.evaluable, false);
  assert.equal(r.economics.netTokens, 0);
});

test('analyzeRefetch：只有投递没有回源 → no-refetch', () => {
  const r = analyzeRefetch([deliver()]);
  assert.equal(r.outcome, REFETCH_OUTCOMES.NO_REFETCH);
  assert.equal(r.counts.search, 0);
});

test('analyzeRefetch：漏投递率与净收益算对', () => {
  const r = analyzeRefetch([
    deliver({ docId: 1 }),
    search([{ docId: 1, chunkId: 1, startLine: 1, endLine: 5, matchedLines: [1, 2], tokens: 50 }]),
    search([{ docId: 1, chunkId: 2, startLine: 20, endLine: 30, matchedLines: [20, 21, 22], tokens: 80 }]),
  ], { failOnGap: 0.5, searchOverheadTokens: 100 });

  assert.equal(r.counts.search, 2);
  assert.equal(r.counts.hits, 2);
  assert.equal(r.fidelity.returnedLines, 5, '分母是命中行数，不是整块行数');
  assert.equal(r.fidelity.newLines, 3);
  assert.equal(r.fidelity.coveredLines, 2);
  assert.equal(r.fidelity.gapLineRate, 3 / 5);
  assert.equal(r.fidelity.redundantLineRate, 2 / 5);

  assert.equal(r.economics.savedTokens, 900);
  assert.equal(r.economics.refetchTokens, 130);
  assert.equal(r.economics.measuredNetTokens, 770);
  assert.equal(r.economics.searchOverheadTokens, 200);
  assert.equal(r.economics.netTokens, 570);
  assert.equal(r.economics.hasEstimatedComponent, true);
  assert.equal(r.outcome, REFETCH_OUTCOMES.GAP);
});

test('analyzeRefetch：净收益可以为负（压缩亏了）', () => {
  const r = analyzeRefetch([
    deliver({ rawTokens: 500, outTokens: 450 }),
    search([{ docId: 1, chunkId: 1, startLine: 20, endLine: 21, matchedLines: [20, 21], tokens: 400 }]),
  ], { searchOverheadTokens: 200 });
  // 省 50，回源取回 400，往返估算 200 → 50 - 400 - 200
  assert.equal(r.economics.measuredNetTokens, -350);
  assert.equal(r.economics.netTokens, -550);
  assert.ok(r.economics.netRate < 0);
});

test('analyzeRefetch：结构化回源不进保真分母，但进经济学', () => {
  const r = analyzeRefetch([
    deliver({ docId: 2, kind: 'json', mode: COVERAGE_MODES.STRUCTURAL, coveredRanges: [], rawTokens: 9000, outTokens: 300 }),
    search([{ docId: 2, chunkId: 4, startLine: 1, endLine: 1, matchedLines: [1], tokens: 120 }]),
  ]);
  assert.equal(r.fidelity.returnedLines, 0);
  assert.equal(r.fidelity.evaluable, false);
  assert.equal(r.economics.refetchTokens, 120);
  assert.equal(r.outcome, REFETCH_OUTCOMES.INSUFFICIENT);
});

test('analyzeRefetch：命中摘要块自身（echo）不算回源成功', () => {
  const r = analyzeRefetch([
    deliver({ docId: 1 }),
    search([{ docId: 1, chunkId: 9, ord: -1, startLine: null, endLine: null, tokens: 30 }]),
  ]);
  assert.equal(r.verdictCounts[REFETCH_VERDICTS.ECHO], 1);
  assert.equal(r.fidelity.returnedLines, 0);
  assert.equal(r.outcome, REFETCH_OUTCOMES.INSUFFICIENT);
});

test('analyzeRefetch：无投递记录的命中判 foreign，且不参与核算', () => {
  const r = analyzeRefetch([
    deliver({ docId: 1 }),
    search([{ docId: 42, chunkId: 1, startLine: 1, endLine: 2, matchedLines: [1], tokens: 10 }]),
  ]);
  assert.equal(r.verdictCounts[REFETCH_VERDICTS.FOREIGN], 1);
  assert.equal(r.fidelity.returnedLines, 0);
});

test('analyzeRefetch：byKind 汇总按类型分开算', () => {
  const r = analyzeRefetch([
    deliver({ docId: 1, kind: 'log' }),
    deliver({ docId: 2, kind: 'text' }),
    search([{ docId: 1, chunkId: 1, startLine: 1, endLine: 1, matchedLines: [1], tokens: 10 }]),
    search([{ docId: 2, chunkId: 2, startLine: 30, endLine: 31, matchedLines: [30, 31], tokens: 20 }]),
  ]);
  const log = r.byKind.find((k) => k.kind === 'log');
  const text = r.byKind.find((k) => k.kind === 'text');
  assert.equal(log.gapRate, 0);
  assert.equal(log.redundantRate, 1);
  assert.equal(text.gapRate, 1);
  assert.equal(text.redundantRate, 0);
});

test('analyzeRefetch：空命中计入 emptySearch，不污染漏投递率', () => {
  const r = analyzeRefetch([deliver(), search([])], { failOnGap: 0.5 });
  assert.equal(r.counts.emptySearch, 1);
  assert.equal(r.fidelity.returnedLines, 0);
  assert.equal(r.outcome, REFETCH_OUTCOMES.INSUFFICIENT);
});

test('analyzeRefetch：坏行数透传到报告里', () => {
  const r = analyzeRefetch([deliver()], { malformed: 3 });
  assert.equal(r.malformed, 3);
});

test('renderRefetchReport：结论与关键口径都出现在文本里', () => {
  const r = analyzeRefetch([
    deliver({ docId: 1 }),
    search([{ docId: 1, chunkId: 1, startLine: 30, endLine: 31, matchedLines: [30, 31], tokens: 40 }]),
  ], { failOnGap: 0.1 });
  const text = renderRefetchReport(r);
  assert.match(text, /漏投递率/);
  assert.match(text, /白压率/);
  assert.match(text, /结论: gap/);
  assert.match(text, /measured/);
  assert.match(text, /estimated/);
  // 枚举值本身要出现，不能只有一句"有问题"
  assert.match(text, /gap\s+未投递/);
});
