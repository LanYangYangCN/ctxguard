/**
 * 通用文本压缩 —— 首尾保留 + 中间折叠 + 重复行聚合。
 */

import { countTokens, truncateToTokens } from '../tokens.mjs';
import { normalizeTemplate } from './log.mjs';

/**
 * @param {string} text
 * @param {{maxTokens?: number, headRatio?: number, keepTailLines?: number}} [opts]
 */
export function summarizeText(text, opts = {}) {
  const maxTokens = opts.maxTokens ?? 400;
  const headRatio = opts.headRatio ?? 0.6;
  const keepTailLines = opts.keepTailLines ?? 8;

  const lines = text.split('\n');
  const nonEmpty = lines.filter((l) => l.trim() !== '');

  /** @type {Map<string, number>} */
  const dupes = new Map();
  for (const l of nonEmpty) {
    const t = normalizeTemplate(l);
    dupes.set(t, (dupes.get(t) ?? 0) + 1);
  }
  const repeated = [...dupes.entries()].filter(([, c]) => c > 2).sort((a, b) => b[1] - a[1]);

  /** @type {string[]} */
  const out = [];
  out.push(`[text] ${lines.length} 行（${text.length} 字符）`);

  if (repeated.length > 0) {
    out.push(`重复模式 ${repeated.length} 种，Top 5:`);
    for (const [tpl, c] of repeated.slice(0, 5)) {
      out.push(`  ×${c}  ${tpl.slice(0, 180)}`);
    }
  }

  // 头部
  const headCount = Math.max(1, Math.ceil(nonEmpty.length * headRatio));
  out.push(`头部 ${Math.min(headCount, nonEmpty.length)} 行:`);
  for (const l of nonEmpty.slice(0, headCount)) out.push(`  ${l.slice(0, 300)}`);

  // 尾部
  if (nonEmpty.length > headCount + keepTailLines) {
    out.push(`… 中间 ${nonEmpty.length - headCount - keepTailLines} 行已折叠（用 ctxguard_search 回源）`);
    out.push(`尾部 ${keepTailLines} 行:`);
    for (const l of nonEmpty.slice(-keepTailLines)) out.push(`  ${l.slice(0, 300)}`);
  } else if (nonEmpty.length > headCount) {
    out.push(`… 中间 ${nonEmpty.length - headCount} 行已折叠（用 ctxguard_search 回源）`);
  }

  let body = out.join('\n');
  let truncated = false;
  if (countTokens(body) > maxTokens) {
    const t = truncateToTokens(body, maxTokens, {
      marker: '\n… [ctxguard] 文本摘要已截断\n',
    });
    body = t.text;
    truncated = true;
  }

  return {
    text: body,
    tokens: countTokens(body),
    stats: {
      lines: lines.length,
      nonEmpty: nonEmpty.length,
      repeatedPatterns: repeated.length,
      truncated,
    },
  };
}
