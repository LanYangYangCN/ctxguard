/**
 * 回源归因与净收益核算 —— 回答"这次压缩到底亏不亏"。
 *
 * 背景：所有压缩工具都在优化**投递时**的两个指标（压缩比、保真度）。
 * 但压缩的真实代价发生在**投递之后**：Agent 一旦回源，省下的 token 会被
 * 往返调用吃回去；更糟的是，如果它回源要的正是摘要里**已经有的内容**，
 * 说明这次压缩白压了（不是压错了）。
 *
 * 为什么现有工具做不到：它们大多是无状态 hook，看不到"投递之后"。
 * ctxguard 站在 MCP 代理位置，同时看得见「投递了什么」和「Agent 回来要什么」。
 *
 * 三层输出：
 *  L1 归因  —— 每次回源命中，判定它相对该文档摘要的关系（8 种判定）
 *  L2 经济  —— measured（精确分词器算）与 estimated（往返开销常量）**分开报**
 *  L3 建议  —— 交给 policy.mjs 算预算，本模块只出事实
 *
 * 依赖方向：coverage.mjs（纯叶子） ← refetch.mjs ← policy.mjs，无环。
 */

import { coveredInRange, COVERAGE_MODES } from './coverage.mjs';

/** 事件格式版本。 */
export const REFETCH_LOG_VERSION = 1;

/**
 * 回源命中的归因判定。
 *
 * - covered      命中区间全部在摘要已投递范围内（Agent 只是要原文）
 * - partial      命中区间部分已投递
 * - gap          命中区间完全没投递过（摘要真漏了）
 * - structural   结构化摘要（json/code/diff），回源是设计使然，不参与保真核算
 * - uncompressed 该文档本来就没压缩，回源不算"回源"，只算检索开销
 * - echo         命中的是摘要块本身（ord = -1），Agent 在原地打转
 * - unlocated    命中块没有行号，无法判定
 * - foreign      日志里没有该文档的投递记录（跨会话/日志被截断）
 */
export const REFETCH_VERDICTS = {
  COVERED: 'covered',
  PARTIAL: 'partial',
  GAP: 'gap',
  STRUCTURAL: 'structural',
  UNCOMPRESSED: 'uncompressed',
  ECHO: 'echo',
  UNLOCATED: 'unlocated',
  FOREIGN: 'foreign',
};

/** 参与保真核算的判定。 */
const FIDELITY_VERDICTS = new Set([
  REFETCH_VERDICTS.COVERED,
  REFETCH_VERDICTS.PARTIAL,
  REFETCH_VERDICTS.GAP,
]);

/** 整体结论。 */
export const REFETCH_OUTCOMES = {
  /** 一次回源都没有：摘要够用，或者 Agent 根本没要细节。 */
  NO_REFETCH: 'no-refetch',
  /** 有回源，但漏投递比例在阈值内。 */
  HEALTHY: 'healthy',
  /** 漏投递比例超阈值 —— 摘要确实没给到 Agent 要的东西。 */
  GAP: 'gap',
  /** 证据不足，不下结论。 */
  INSUFFICIENT: 'insufficient-evidence',
};

/**
 * 在一次回源命中里，找出"真正被检索词打中的行"。
 *
 * 为什么不能用整块行数做分母：一个 chunk 有 ~40 行，Agent 搜
 * "connection refused" 只关心其中 1–2 行，其余 38 行是噪声。
 * 按整块算，摘要几乎永远"漏投递 90%"——那是**口径错**，不是摘要差。
 *
 * 分母必须换成"命中行"：Agent 回源要找的那几行，有多少是摘要已经投递过的。
 *
 * @param {string} chunkText
 * @param {number|null} startLine 该块第一行在原文中的 1-based 行号
 * @param {string} query
 * @param {{minTokenChars?: number}} [opts]
 * @returns {{lines: number[], mode: 'phrase'|'token'|'none'}}
 */
export function matchLineNumbers(chunkText, startLine, query, opts = {}) {
  const minTokenChars = opts.minTokenChars ?? 3;
  const text = String(chunkText ?? '');
  const q = String(query ?? '').trim();
  if (!text || !q) return { lines: [], mode: 'none' };

  const rows = text.split('\n');
  const base = Number.isFinite(startLine) ? startLine : 1;
  const lowerQ = q.toLowerCase();

  const phrase = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].toLowerCase().includes(lowerQ)) phrase.push(base + i);
  }
  if (phrase.length > 0) return { lines: phrase, mode: 'phrase' };

  const tokens = lowerQ.split(/\s+/).filter((t) => t.length >= minTokenChars);
  if (tokens.length === 0) return { lines: [], mode: 'none' };

  const tokenHits = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i].toLowerCase();
    if (tokens.some((t) => row.includes(t))) tokenHits.push(base + i);
  }
  return { lines: tokenHits, mode: tokenHits.length > 0 ? 'token' : 'none' };
}

/**
 * 单次回源命中的归因。
 *
 * 粒度优先用 `matchedLines`（命中行），退化到块区间时把 `granularity`
 * 标成 `range`，报告里会分开统计 —— 两种口径的漏投递率不可直接比较。
 *
 * @param {{docId:number, chunkId:number, ord?:number, startLine:number|null, endLine:number|null, tokens?:number, matchedLines?:number[]}} hit
 * @param {Map<number, object>} docs docId → 投递记录
 * @returns {object}
 */
export function attributeHit(hit, docs) {
  const base = {
    docId: hit?.docId ?? null,
    chunkId: hit?.chunkId ?? null,
    tokens: Number.isFinite(hit?.tokens) ? hit.tokens : 0,
    granularity: 'none',
    totalLines: 0,
    coveredLines: 0,
    newLines: 0,
  };
  const doc = docs instanceof Map ? docs.get(base.docId) : undefined;
  if (!doc) return { ...base, verdict: REFETCH_VERDICTS.FOREIGN };
  if (!doc.compressed) return { ...base, verdict: REFETCH_VERDICTS.UNCOMPRESSED };
  if (doc.mode !== COVERAGE_MODES.SUBSET) {
    return { ...base, verdict: REFETCH_VERDICTS.STRUCTURAL };
  }
  // 摘要块自身（ord = -1）没有行号，先于行号判定处理
  if (hit?.ord === -1) return { ...base, verdict: REFETCH_VERDICTS.ECHO };

  const ranges = doc.coveredRanges;

  // 优先：命中行级
  const matched = Array.isArray(hit?.matchedLines)
    ? hit.matchedLines.filter((n) => Number.isFinite(n))
    : [];
  if (matched.length > 0) {
    const covered = matched.filter((n) => inRanges(ranges, n)).length;
    const totalLines = matched.length;
    const newLines = totalLines - covered;
    let verdict = REFETCH_VERDICTS.PARTIAL;
    if (newLines === 0) verdict = REFETCH_VERDICTS.COVERED;
    else if (covered === 0) verdict = REFETCH_VERDICTS.GAP;
    return { ...base, verdict, granularity: 'line', totalLines, coveredLines: covered, newLines };
  }

  // 退化：块区间级
  const covered = coveredInRange(ranges, hit?.startLine, hit?.endLine);
  if (covered === null) return { ...base, verdict: REFETCH_VERDICTS.UNLOCATED };

  const s = Math.min(hit.startLine, hit.endLine);
  const e = Math.max(hit.startLine, hit.endLine);
  const totalLines = e - s + 1;
  const newLines = Math.max(0, totalLines - covered);

  let verdict = REFETCH_VERDICTS.PARTIAL;
  if (newLines === 0) verdict = REFETCH_VERDICTS.COVERED;
  else if (covered === 0) verdict = REFETCH_VERDICTS.GAP;

  return {
    ...base,
    verdict,
    granularity: 'range',
    totalLines,
    coveredLines: covered,
    newLines,
  };
}

/** 单个行号是否落在任一闭区间内。 */
function inRanges(ranges, n) {
  for (const [s, e] of ranges ?? []) {
    if (n >= s && n <= e) return true;
  }
  return false;
}

/**
 * 解析日志事件为投递索引。
 *
 * @param {object[]} events
 * @returns {Map<number, object>}
 */
export function buildDocIndex(events) {
  const docs = new Map();
  for (const ev of events) {
    if (!ev || ev.t !== 'deliver') continue;
    if (!Number.isFinite(ev.docId) || ev.docId < 0) continue;
    docs.set(ev.docId, {
      docId: ev.docId,
      kind: ev.kind ?? 'text',
      source: ev.source ?? '',
      compressed: ev.compressed === true,
      mode: ev.mode ?? COVERAGE_MODES.STRUCTURAL,
      coveredRanges: Array.isArray(ev.coveredRanges) ? ev.coveredRanges : [],
      rawTokens: num(ev.rawTokens),
      outTokens: num(ev.outTokens),
      budget: num(ev.budget),
      totalLines: num(ev.totalLines),
      evaluableLines: num(ev.evaluableLines),
    });
  }
  return docs;
}

/**
 * 分析一份回源日志。
 *
 * @param {object[]} events
 * @param {{failOnGap?: number, searchOverheadTokens?: number, malformed?: number}} [opts]
 */
export function analyzeRefetch(events, opts = {}) {
  const failOnGap = Number.isFinite(opts.failOnGap) ? opts.failOnGap : 0.15;
  const searchOverhead = Number.isFinite(opts.searchOverheadTokens)
    ? opts.searchOverheadTokens
    : 120;
  const list = Array.isArray(events) ? events : [];
  const docs = buildDocIndex(list);

  const counts = {
    deliver: 0,
    compressed: 0,
    uncompressed: 0,
    search: 0,
    hits: 0,
    emptySearch: 0,
  };
  const verdictCounts = Object.create(null);
  for (const v of Object.values(REFETCH_VERDICTS)) verdictCounts[v] = 0;

  let savedTokens = 0;
  let rawTokens = 0;
  let outTokens = 0;
  let refetchTokens = 0;
  let returnedLines = 0;
  let newLines = 0;
  let coveredLines = 0;
  const granularity = { line: 0, range: 0, none: 0 };

  /** @type {Map<string, {kind:string, budget:number, returnedLines:number, newLines:number, coveredLines:number, hits:number}>} */
  const byKind = new Map();

  const attribution = [];
  const searchQueries = [];

  for (const ev of list) {
    if (!ev) continue;

    if (ev.t === 'deliver') {
      counts.deliver += 1;
      if (ev.compressed === true) {
        counts.compressed += 1;
        rawTokens += num(ev.rawTokens);
        outTokens += num(ev.outTokens);
        savedTokens += Math.max(0, num(ev.rawTokens) - num(ev.outTokens));
      } else {
        counts.uncompressed += 1;
      }
      continue;
    }

    if (ev.t !== 'search') continue;
    counts.search += 1;
    const hits = Array.isArray(ev.hits) ? ev.hits : [];
    if (hits.length === 0) counts.emptySearch += 1;
    searchQueries.push(String(ev.query ?? ''));

    for (const hit of hits) {
      counts.hits += 1;
      const a = attributeHit(hit, docs);
      verdictCounts[a.verdict] = (verdictCounts[a.verdict] ?? 0) + 1;
      refetchTokens += a.tokens;
      attribution.push({ ...a, query: String(ev.query ?? '') });

      if (!FIDELITY_VERDICTS.has(a.verdict)) continue;
      returnedLines += a.totalLines;
      newLines += a.newLines;
      coveredLines += a.coveredLines;
      if (a.granularity === 'line') granularity.line += 1;
      else if (a.granularity === 'range') granularity.range += 1;
      else granularity.none += 1;

      const doc = docs.get(a.docId);
      const kind = doc?.kind ?? 'text';
      const rec = byKind.get(kind) ?? {
        kind,
        budget: 0,
        returnedLines: 0,
        newLines: 0,
        coveredLines: 0,
        hits: 0,
      };
      rec.returnedLines += a.totalLines;
      rec.newLines += a.newLines;
      rec.coveredLines += a.coveredLines;
      rec.hits += 1;
      rec.budget = doc?.budget ?? rec.budget;
      byKind.set(kind, rec);
    }
  }

  const gapLineRate = returnedLines > 0 ? newLines / returnedLines : 0;
  const redundantLineRate = returnedLines > 0 ? coveredLines / returnedLines : 0;

  const measuredNet = savedTokens - refetchTokens;
  const estimatedOverhead = counts.search * searchOverhead;
  const netTokens = measuredNet - estimatedOverhead;

  let outcome;
  if (counts.compressed === 0) {
    outcome = REFETCH_OUTCOMES.INSUFFICIENT;
  } else if (counts.search === 0) {
    outcome = REFETCH_OUTCOMES.NO_REFETCH;
  } else if (returnedLines === 0) {
    // 有回源，但命中的全是结构化摘要 / 未压缩文档 / 摘要自身 —— 保真层没有样本
    outcome = REFETCH_OUTCOMES.INSUFFICIENT;
  } else if (gapLineRate > failOnGap) {
    outcome = REFETCH_OUTCOMES.GAP;
  } else {
    outcome = REFETCH_OUTCOMES.HEALTHY;
  }

  const byKindList = [...byKind.values()]
    .map((r) => ({
      ...r,
      gapRate: r.returnedLines > 0 ? r.newLines / r.returnedLines : 0,
      redundantRate: r.returnedLines > 0 ? r.coveredLines / r.returnedLines : 0,
    }))
    .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));

  return {
    counts,
    verdictCounts,
    attribution,
    searchQueries,
    fidelity: {
      returnedLines,
      newLines,
      coveredLines,
      gapLineRate,
      redundantLineRate,
      failOnGap,
      evaluable: returnedLines > 0,
      granularity,
    },
    economics: {
      savedTokens,
      rawTokens,
      outTokens,
      /** 旧口径：只看输入侧的压缩率，不含回源成本。 */
      compressionRate: rawTokens > 0 ? savedTokens / rawTokens : 0,
      refetchTokens,
      measuredNetTokens: measuredNet,
      searchOverheadTokens: estimatedOverhead,
      searchOverheadPerCall: searchOverhead,
      netTokens,
      netRate: savedTokens > 0 ? netTokens / savedTokens : 0,
      hasEstimatedComponent: estimatedOverhead > 0,
    },
    byKind: byKindList,
    malformed: num(opts.malformed),
    outcome,
  };
}

/**
 * 渲染人类可读报告。
 * @param {ReturnType<typeof analyzeRefetch>} r
 */
export function renderRefetchReport(r) {
  const lines = [];
  const c = r.counts;
  const f = r.fidelity;
  const e = r.economics;

  lines.push('[ctxguard refetch] 回源闭环报告');
  lines.push('');
  lines.push('会话概览');
  lines.push(`  投递文档      : ${c.deliver}（压缩 ${c.compressed} / 原样 ${c.uncompressed}）`);
  lines.push(`  回源调用      : ${c.search}（空命中 ${c.emptySearch}）`);
  lines.push(`  命中块        : ${c.hits}`);
  if (r.malformed > 0) {
    lines.push(`  日志坏行      : ${r.malformed}（证据不完整，结论已降级）`);
  }

  lines.push('');
  lines.push('L1 回源归因');
  const order = [
    REFETCH_VERDICTS.COVERED,
    REFETCH_VERDICTS.PARTIAL,
    REFETCH_VERDICTS.GAP,
    REFETCH_VERDICTS.STRUCTURAL,
    REFETCH_VERDICTS.UNCOMPRESSED,
    REFETCH_VERDICTS.ECHO,
    REFETCH_VERDICTS.UNLOCATED,
    REFETCH_VERDICTS.FOREIGN,
  ];
  const label = {
    covered: '已投递（Agent 只是要原文）',
    partial: '部分投递',
    gap: '未投递（摘要真漏了）',
    structural: '结构化摘要（回源是设计使然）',
    uncompressed: '原文未压缩',
    echo: '命中摘要块自身（原地打转）',
    unlocated: '无行号，无法判定',
    foreign: '无投递记录（跨会话/日志截断）',
  };
  for (const v of order) {
    const n = r.verdictCounts[v] ?? 0;
    if (n === 0) continue;
    lines.push(`  ${String(n).padStart(5)}  ${v.padEnd(13)} ${label[v]}`);
  }

  lines.push('');
  lines.push('L2 保真核算（仅"摘要是原文子集"的类型）');
  if (!f.evaluable) {
    lines.push('  无可核算样本 —— 有回源，但没有一次命中落在可逐字比对的文档上。');
    lines.push('  结论：证据不足，不下"压缩够不够"的判断。');
  } else {
    const g = f.granularity ?? { line: 0, range: 0, none: 0 };
    lines.push(`  口径          : 命中行 ${g.line} / 块区间 ${g.range}（两种口径不可混算）`);
    lines.push(`  命中行数      : ${f.returnedLines}`);
    lines.push(`  未投递行数    : ${f.newLines}`);
    lines.push(`  已投递行数    : ${f.coveredLines}`);
    lines.push(
      `  漏投递率      : ${(f.gapLineRate * 100).toFixed(1)}%（阈值 ${(f.failOnGap * 100).toFixed(1)}%）`,
    );
    lines.push(`  白压率        : ${(f.redundantLineRate * 100).toFixed(1)}%`);
  }

  lines.push('');
  lines.push('L3 token 经济学');
  lines.push(`  压缩节省      : ${e.savedTokens} tok  [measured]`);
  lines.push(`  回源取回      : ${e.refetchTokens} tok  [measured]`);
  if (e.searchOverheadPerCall > 0) {
    lines.push(
      `  往返开销      : ${e.searchOverheadTokens} tok  [estimated: ${e.searchOverheadPerCall} tok × ${c.search} 次]`,
    );
  }
  lines.push(`  净节省        : ${e.netTokens} tok（占节省额的 ${(e.netRate * 100).toFixed(1)}%）`);
  if (e.netTokens < 0) {
    lines.push('  ⚠ 净节省为负 —— 这次压缩是亏的，回源成本超过了省下的 token。');
  }
  lines.push(`  实测净额      : ${e.measuredNetTokens} tok（不含往返开销估算）`);

  if (r.byKind.length > 0) {
    lines.push('');
    lines.push('按内容类型');
    for (const k of r.byKind) {
      lines.push(
        `  ${k.kind.padEnd(6)} 命中 ${String(k.hits).padStart(3)}  行 ${String(k.returnedLines).padStart(5)}` +
          `  漏投递 ${(k.gapRate * 100).toFixed(1).padStart(5)}%  白压 ${(k.redundantRate * 100)
            .toFixed(1)
            .padStart(5)}%`,
      );
    }
  }

  lines.push('');
  lines.push(`结论: ${r.outcome}`);
  return lines.join('\n');
}

/** 把任意输入收敛成有限数字。 */
function num(v) {
  return Number.isFinite(v) ? v : 0;
}
