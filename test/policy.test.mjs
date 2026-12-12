import test from 'node:test';
import assert from 'node:assert/strict';

import {
  POLICY_ACTIONS,
  POLICY_DEFAULTS,
  deriveBudgetPolicy,
  policyFingerprint,
  verifyPolicy,
  renderPolicy,
} from '../src/policy.mjs';

/** 造一条 byKind 记录。 */
function kindRec(over = {}) {
  return {
    kind: 'log',
    budget: 400,
    hits: 20,
    returnedLines: 100,
    newLines: 0,
    coveredLines: 100,
    gapRate: 0,
    redundantRate: 1,
    ...over,
  };
}

/** 造一份 analysis。 */
function analysis(byKind) {
  return { byKind };
}

test('空 analysis：不产生条目，并明确说"没测过"', () => {
  const p = deriveBudgetPolicy(analysis([]));
  assert.deepEqual(p.entries, []);
  assert.ok(p.notes.some((n) => n.includes('没测过')));
  assert.equal(p.fingerprint, policyFingerprint([]));
});

test('样本不足 → no-data，预算原样不动', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ hits: 3, gapRate: 0.9 })]));
  assert.equal(p.entries[0].action, POLICY_ACTIONS.NO_DATA);
  assert.equal(p.entries[0].nextBudget, 400);
  assert.notEqual(p.entries[0].action, POLICY_ACTIONS.HOLD, 'no-data 必须与 hold 区分');
});

test('漏投递率超阈值且样本足够 → 加预算', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ hits: 20, gapRate: 0.3 })]));
  assert.equal(p.entries[0].action, POLICY_ACTIONS.RAISE);
  assert.equal(p.entries[0].nextBudget, Math.round(400 * POLICY_DEFAULTS.raiseFactor));
  assert.ok(p.entries[0].nextBudget > 400);
});

test('漏投递率很低 → 减预算', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ hits: 20, gapRate: 0 })]));
  assert.equal(p.entries[0].action, POLICY_ACTIONS.LOWER);
  assert.equal(p.entries[0].nextBudget, Math.round(400 * POLICY_DEFAULTS.lowerFactor));
  assert.ok(p.entries[0].nextBudget < 400);
});

test('漏投递率在带内 → hold', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ hits: 20, gapRate: 0.08 })]));
  assert.equal(p.entries[0].action, POLICY_ACTIONS.HOLD);
  assert.equal(p.entries[0].nextBudget, 400);
});

test('加预算触顶 → 降级为 hold 并说明原因', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ hits: 20, gapRate: 0.9, budget: 1600 })]));
  assert.equal(p.entries[0].action, POLICY_ACTIONS.HOLD);
  assert.equal(p.entries[0].nextBudget, 1600);
  assert.match(p.entries[0].reason, /上限/);
});

test('减预算触底 → 降级为 hold 并说明原因', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ hits: 20, gapRate: 0, budget: 120 })]));
  assert.equal(p.entries[0].action, POLICY_ACTIONS.HOLD);
  assert.equal(p.entries[0].nextBudget, 120);
  assert.match(p.entries[0].reason, /下限/);
});

test('预算缺失（0）→ no-data，不猜', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ budget: 0, hits: 30, gapRate: 0.5 })]));
  assert.equal(p.entries[0].action, POLICY_ACTIONS.NO_DATA);
  assert.equal(p.entries[0].nextBudget, 0);
});

test('确定性：同样输入两次得到同样指纹', () => {
  const a1 = deriveBudgetPolicy(analysis([kindRec({ kind: 'log', gapRate: 0.4 }), kindRec({ kind: 'text', gapRate: 0 })]));
  const a2 = deriveBudgetPolicy(analysis([kindRec({ kind: 'log', gapRate: 0.4 }), kindRec({ kind: 'text', gapRate: 0 })]));
  assert.equal(a1.fingerprint, a2.fingerprint);
  assert.deepEqual(a1.entries, a2.entries);
});

test('条目按类型名排序，与输入顺序无关', () => {
  const a = deriveBudgetPolicy(analysis([kindRec({ kind: 'text' }), kindRec({ kind: 'log' })]));
  assert.deepEqual(a.entries.map((e) => e.kind), ['log', 'text']);
  const b = deriveBudgetPolicy(analysis([kindRec({ kind: 'log' }), kindRec({ kind: 'text' })]));
  assert.equal(a.fingerprint, b.fingerprint);
});

test('指纹只覆盖「类型 → 预算」，不受样本数影响', () => {
  const a = deriveBudgetPolicy(analysis([kindRec({ hits: 10, gapRate: 0.08 })]));
  const b = deriveBudgetPolicy(analysis([kindRec({ hits: 999, gapRate: 0.081 })]));
  assert.equal(a.fingerprint, b.fingerprint, '样本量不同但预算相同 → 指纹必须相同');
  assert.notEqual(a.entries[0].samples, b.entries[0].samples);
});

test('预算变了指纹就变', () => {
  const a = deriveBudgetPolicy(analysis([kindRec({ gapRate: 0.08 })]));
  const b = deriveBudgetPolicy(analysis([kindRec({ gapRate: 0.4 })]));
  assert.notEqual(a.fingerprint, b.fingerprint);
});

test('policyFingerprint：忽略非法条目，输出 64 位十六进制', () => {
  const fp = policyFingerprint([{ kind: 'log', nextBudget: 400 }, null, { nextBudget: 1 }, 'x']);
  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.equal(fp, policyFingerprint([{ kind: 'log', nextBudget: 400 }]));
});

test('verifyPolicy：一致 / 不一致 / 空期望', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ gapRate: 0.4 })]));
  assert.equal(verifyPolicy(p, p.fingerprint).ok, true);
  assert.equal(verifyPolicy(p, p.fingerprint.toUpperCase()).ok, true, '大小写不敏感');
  assert.equal(verifyPolicy(p, 'deadbeef').ok, false);
  assert.equal(verifyPolicy(p, '').ok, false, '空期望不能被当成通过');
  assert.equal(verifyPolicy({}, '').ok, false);

  const tampered = { entries: [{ kind: 'log', nextBudget: 401 }] };
  const res = verifyPolicy(tampered, p.fingerprint);
  assert.equal(res.ok, false);
  assert.match(res.actual, /^[0-9a-f]{64}$/);
});

test('显式传 undefined 不会抹掉默认值（回归：静默失效）', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ hits: 20, gapRate: 0.3 })]), {
    minSamples: undefined,
    highGapRate: undefined,
  });
  assert.equal(p.params.minSamples, POLICY_DEFAULTS.minSamples);
  assert.equal(p.params.highGapRate, POLICY_DEFAULTS.highGapRate);
  // 默认 minSamples=8 且样本 20 → 仍然要能加预算
  assert.equal(p.entries[0].action, POLICY_ACTIONS.RAISE);
});

test('自定义 minSamples 生效', () => {
  const a = deriveBudgetPolicy(analysis([kindRec({ hits: 3, gapRate: 0.9 })]), { minSamples: 3 });
  assert.equal(a.entries[0].action, POLICY_ACTIONS.RAISE);
  assert.equal(a.params.minSamples, 3);
});

test('renderPolicy：动作、预算变化与指纹都在文本里', () => {
  const p = deriveBudgetPolicy(analysis([kindRec({ gapRate: 0.4 })]));
  const text = renderPolicy(p);
  assert.match(text, /fingerprint/);
  assert.match(text, /raise/);
  assert.match(text, /400\s+→\s+600/);
  assert.match(text, /漏投递/);
});
