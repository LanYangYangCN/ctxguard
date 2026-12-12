import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COVERAGE_MODES,
  MIN_FINGERPRINT_CHARS,
  FINGERPRINT_CHARS,
  coverageMode,
  lineFingerprint,
  buildCoverage,
  toRanges,
  expandRanges,
  coveredInRange,
} from '../src/coverage.mjs';

test('coverageMode：只有 log / text 可做逐字覆盖核算', () => {
  assert.equal(coverageMode('log'), COVERAGE_MODES.SUBSET);
  assert.equal(coverageMode('text'), COVERAGE_MODES.SUBSET);
  assert.equal(coverageMode('LOG'), COVERAGE_MODES.SUBSET);
  assert.equal(coverageMode('json'), COVERAGE_MODES.STRUCTURAL);
  assert.equal(coverageMode('code'), COVERAGE_MODES.STRUCTURAL);
  assert.equal(coverageMode('diff'), COVERAGE_MODES.STRUCTURAL);
  assert.equal(coverageMode(undefined), COVERAGE_MODES.STRUCTURAL);
});

test('lineFingerprint：短行不可判定，长行截到固定长度', () => {
  assert.equal(lineFingerprint('ok'), null);
  assert.equal(lineFingerprint('}'), null);
  assert.equal(lineFingerprint('   short   '), null);
  assert.equal(lineFingerprint(''), null);
  assert.equal(lineFingerprint(null), null);

  // 刚好到阈值的行可判定
  const exact = 'x'.repeat(MIN_FINGERPRINT_CHARS);
  assert.equal(lineFingerprint(exact), exact);

  const long = 'y'.repeat(FINGERPRINT_CHARS + 50);
  const fp = lineFingerprint(long);
  assert.equal(fp.length, FINGERPRINT_CHARS);
  assert.equal(fp, long.slice(0, FINGERPRINT_CHARS));

  // 指纹取的是去空白后的内容
  assert.equal(lineFingerprint('   2026-12-10 ERROR boom'), '2026-12-10 ERROR boom');
});

test('buildCoverage：逐字命中的行才算投递', () => {
  const raw = [
    '2026-12-10T10:00:00Z ERROR connection refused to db-primary:5432',
    '2026-12-10T10:00:01Z INFO  handled request req-100001 in 12ms',
    '2026-12-10T10:00:02Z INFO  handled request req-100002 in 13ms',
    '2026-12-10T10:00:03Z ERROR timeout after 30s on shard-7',
  ].join('\n');

  // 摘要逐字保留了第 1、4 行，第 2、3 行被折叠成计数
  const summary = [
    '[log] 4 行',
    '  2026-12-10T10:00:00Z ERROR connection refused to db-primary:5432',
    '  2026-12-10T10:00:03Z ERROR timeout after 30s on shard-7',
  ].join('\n');

  const cov = buildCoverage(raw, summary);
  assert.equal(cov.mode, COVERAGE_MODES.SUBSET);
  assert.equal(cov.totalLines, 4);
  assert.equal(cov.evaluableLines, 4);
  assert.equal(cov.coveredLines, 2);
  assert.deepEqual(cov.coveredRanges, [[1, 1], [4, 4]]);
  assert.equal(cov.ratio, 0.5);
});

test('buildCoverage：语义改写不算覆盖（保守方向）', () => {
  const raw = [
    '2026-12-10T10:00:01Z INFO  handled request req-100001 in 12ms',
    '2026-12-10T10:00:02Z INFO  handled request req-100002 in 13ms',
  ].join('\n');
  // 摘要只说了"重复 2 次"，没有逐字保留任何一行
  const summary = '[log] 2 行\n重复模式 1 种:\n  ×2  2026-12-10T10:00:01Z INFO handled request req-<n> in <n>ms';
  const cov = buildCoverage(raw, summary);
  assert.equal(cov.coveredLines, 0, '被归一化成模板的行不算逐字投递');
  assert.equal(cov.ratio, 0);
});

test('buildCoverage：短行不进分母', () => {
  const raw = ['a', 'bb', '2026-12-10 ERROR connection refused to db', '}'].join('\n');
  const summary = 'a\nbb\n}\n2026-12-10 ERROR connection refused to db';
  const cov = buildCoverage(raw, summary);
  assert.equal(cov.totalLines, 4);
  assert.equal(cov.evaluableLines, 1, '只有长度达标的那一行可判定');
  assert.equal(cov.coveredLines, 1);
  assert.equal(cov.ratio, 1);
});

test('buildCoverage：structural 模式不产生覆盖映射', () => {
  const cov = buildCoverage('{"a":1}\n{"a":2}', 'schema: a: number', {
    mode: COVERAGE_MODES.STRUCTURAL,
  });
  assert.equal(cov.mode, COVERAGE_MODES.STRUCTURAL);
  assert.deepEqual(cov.coveredRanges, []);
  assert.equal(cov.coveredLines, 0);
  assert.equal(cov.evaluableLines, 0);
  assert.equal(cov.ratio, 0);
});

test('buildCoverage：空输入不崩', () => {
  const cov = buildCoverage('', '');
  assert.equal(cov.totalLines, 1);
  assert.equal(cov.evaluableLines, 0);
  assert.equal(cov.ratio, 0);
  const cov2 = buildCoverage(null, null);
  assert.equal(cov2.coveredLines, 0);
});

test('toRanges / expandRanges：区间往返一致', () => {
  assert.deepEqual(toRanges([]), []);
  assert.deepEqual(toRanges([3]), [[3, 3]]);
  assert.deepEqual(toRanges([1, 2, 3, 7, 9, 10]), [[1, 3], [7, 7], [9, 10]]);
  const nums = [1, 2, 3, 7, 9, 10];
  assert.deepEqual(expandRanges(toRanges(nums)), nums);
});

test('coveredInRange：区间相交计数，不可判定返回 null', () => {
  const ranges = [[1, 3], [10, 12]];
  assert.equal(coveredInRange(ranges, 1, 3), 3);
  assert.equal(coveredInRange(ranges, 2, 4), 2);
  assert.equal(coveredInRange(ranges, 4, 9), 0);
  assert.equal(coveredInRange(ranges, 9, 13), 3);
  assert.equal(coveredInRange(ranges, 12, 10), 3, '起止反了要自动交换');
  assert.equal(coveredInRange(ranges, null, 5), null);
  assert.equal(coveredInRange(ranges, 5, undefined), null);
  assert.equal(coveredInRange([], 1, 5), 0);
});
