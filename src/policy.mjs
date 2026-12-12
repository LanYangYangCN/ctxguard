/**
 * 自适应投递预算 —— 用回源归因的结果反过来调"该给多少"。
 *
 * 核心设计决策（最容易做错的地方）：
 *   **控制器只对"漏投递率"响应，不对"回源率"响应。**
 *
 *   回源率高不等于摘要不够。Agent 回源有两种完全不同的动机：
 *     a) 摘要里有答案，但我要引用原文/精确行号  → covered
 *     b) 摘要里没有答案                        → gap
 *   把 a 当 b，预算会无限膨胀，压缩功能等于关掉。
 *   所以驱动量必须是 `gapLineRate`，不是 `search / deliver`。
 *
 * 另外三条：
 *  - **冷启动不调**：样本不足 → `no-data`，预算保持原值。
 *    "没测过" 与 "测过且稳定" 必须严格分开。
 *  - **有界**：`[minBudget, maxBudget]`，触顶/触底时动作降级为 hold 并注明。
 *  - **确定性**：同样的样本必然得出同样的策略；指纹用于 CI 锁定。
 *
 * 纯叶子模块：零内部 import（只依赖 node:crypto）。
 */

import { createHash } from 'node:crypto';

/** 控制器动作。 */
export const POLICY_ACTIONS = {
  RAISE: 'raise',
  LOWER: 'lower',
  HOLD: 'hold',
  NO_DATA: 'no-data',
};

/** 默认参数。 */
export const POLICY_DEFAULTS = {
  /** 低于该样本数不调（一次回源命中算一个样本）。 */
  minSamples: 8,
  /** 漏投递率高于它 → 加预算。 */
  highGapRate: 0.15,
  /** 漏投递率低于它 → 减预算。 */
  lowGapRate: 0.02,
  /** 加预算的倍数。 */
  raiseFactor: 1.5,
  /** 减预算的倍数。 */
  lowerFactor: 0.7,
  /** 摘要预算下限（token）。 */
  minBudget: 120,
  /** 摘要预算上限（token）。 */
  maxBudget: 1600,
};

/**
 * 从回源分析结果推导预算策略。
 *
 * @param {ReturnType<import('./refetch.mjs').analyzeRefetch>} analysis
 * @param {Partial<typeof POLICY_DEFAULTS>} [opts]
 * @returns {{entries: object[], fingerprint: string, params: object, notes: string[]}}
 */
export function deriveBudgetPolicy(analysis, opts = {}) {
  // 只覆盖显式给出的参数：`{...defaults, ...{x: undefined}}` 会把默认值抹成
  // undefined，然后 `samples < undefined` 恒为 false —— 静默失效。
  const p = { ...POLICY_DEFAULTS };
  for (const [k, v] of Object.entries(opts ?? {})) {
    if (v !== undefined && v !== null && k in POLICY_DEFAULTS) p[k] = v;
  }
  const notes = [];
  /** @type {object[]} */
  const entries = [];

  const byKind = Array.isArray(analysis?.byKind) ? analysis.byKind : [];
  if (byKind.length === 0) {
    notes.push('没有任何可核算的回源样本 —— 不产生预算建议（这不是"稳定"，是"没测过"）。');
  }

  for (const k of byKind) {
    const samples = Number.isFinite(k.hits) ? k.hits : 0;
    const currentBudget = Number.isFinite(k.budget) ? k.budget : 0;
    const gapRate = Number.isFinite(k.gapRate) ? k.gapRate : 0;

    const entry = {
      kind: k.kind,
      samples,
      returnedLines: k.returnedLines ?? 0,
      newLines: k.newLines ?? 0,
      gapRate,
      redundantRate: k.redundantRate ?? 0,
      currentBudget,
      nextBudget: currentBudget,
      action: POLICY_ACTIONS.NO_DATA,
      reason: '',
    };

    if (currentBudget <= 0) {
      entry.reason = '日志里没有该类型的预算记录，无法推导';
      entries.push(entry);
      continue;
    }

    if (samples < p.minSamples) {
      entry.reason = `样本 ${samples} < ${p.minSamples}，保持原预算`;
      entries.push(entry);
      continue;
    }

    if (gapRate > p.highGapRate) {
      const raw = Math.round(currentBudget * p.raiseFactor);
      const capped = Math.min(p.maxBudget, Math.max(p.minBudget, raw));
      entry.nextBudget = capped;
      if (capped === currentBudget) {
        entry.action = POLICY_ACTIONS.HOLD;
        entry.reason = `漏投递 ${pct(gapRate)} 偏高，但预算已到上限 ${p.maxBudget}`;
      } else {
        entry.action = POLICY_ACTIONS.RAISE;
        entry.reason = `漏投递 ${pct(gapRate)} > ${pct(p.highGapRate)}，摘要没给到要点`;
      }
      entries.push(entry);
      continue;
    }

    if (gapRate < p.lowGapRate) {
      const raw = Math.round(currentBudget * p.lowerFactor);
      const capped = Math.max(p.minBudget, Math.min(p.maxBudget, raw));
      entry.nextBudget = capped;
      if (capped === currentBudget) {
        entry.action = POLICY_ACTIONS.HOLD;
        entry.reason = `漏投递 ${pct(gapRate)} 很低，但预算已到下限 ${p.minBudget}`;
      } else {
        entry.action = POLICY_ACTIONS.LOWER;
        entry.reason = `漏投递 ${pct(gapRate)} < ${pct(p.lowGapRate)}，可以压得更狠`;
      }
      entries.push(entry);
      continue;
    }

    entry.action = POLICY_ACTIONS.HOLD;
    entry.reason = `漏投递 ${pct(gapRate)} 在 [${pct(p.lowGapRate)}, ${pct(p.highGapRate)}] 内，保持`;
    entries.push(entry);
  }

  entries.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  return { entries, fingerprint: policyFingerprint(entries), params: p, notes };
}

/**
 * 策略指纹 —— 只覆盖"会改变行为"的字段（类型 → 预算）。
 *
 * 刻意**不含**样本数、漏投递率、时间戳：
 * 那些是推导过程的输入，不是策略本身。否则同一份策略在不同会话里指纹不同，
 * CI 锁定就失去意义。
 *
 * @param {object[]} entries
 * @returns {string} 十六进制 sha256
 */
export function policyFingerprint(entries) {
  const canon = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e.kind === 'string')
    .map((e) => ({ kind: e.kind, budget: Number.isFinite(e.nextBudget) ? e.nextBudget : 0 }))
    .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(canon), 'utf8').digest('hex');
}

/**
 * 校验策略文件与期望指纹是否一致。
 * @param {object} policy 策略对象（含 entries 与 fingerprint）
 * @param {string} expected 期望的十六进制指纹
 * @returns {{ok: boolean, actual: string}}
 */
export function verifyPolicy(policy, expected) {
  const entries = Array.isArray(policy?.entries) ? policy.entries : [];
  const actual = policyFingerprint(entries);
  const want = String(expected ?? '').trim().toLowerCase();
  return { ok: want !== '' && actual === want, actual };
}

/**
 * 把策略渲染成稳定文本（便于人读与 diff）。
 * @param {ReturnType<typeof deriveBudgetPolicy>} policy
 */
export function renderPolicy(policy) {
  const lines = ['[ctxguard policy] 投递预算策略'];
  lines.push(`  fingerprint: ${policy.fingerprint}`);
  lines.push(
    `  参数: minSamples=${policy.params.minSamples} high=${pct(policy.params.highGapRate)} ` +
      `low=${pct(policy.params.lowGapRate)} raise=${policy.params.raiseFactor} ` +
      `lower=${policy.params.lowerFactor} bounds=[${policy.params.minBudget},${policy.params.maxBudget}]`,
  );
  lines.push('');
  if (policy.entries.length === 0) {
    lines.push('  无条目。');
  } else {
    for (const e of policy.entries) {
      lines.push(
        `  ${e.kind.padEnd(6)} ${e.action.padEnd(8)} ${String(e.currentBudget).padStart(4)} → ${String(
          e.nextBudget,
        ).padStart(4)}  ${e.reason}`,
      );
    }
  }
  for (const n of policy.notes) lines.push(`\n  note: ${n}`);
  return lines.join('\n');
}

function pct(v) {
  return `${(v * 100).toFixed(1)}%`;
}
