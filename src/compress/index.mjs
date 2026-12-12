/**
 * 压缩策略统一入口。
 *
 * compress() 根据内容类型选择策略，并保证：
 *  1. 输出永远带一个"回源指针"，让 Agent 知道全文还在、可按需取回；
 *  2. 输出 token 数受预算约束；
 *  3. 原始内容 token 数小于阈值时**不压缩**（避免小输出反而变大）。
 */

import { countTokens, truncateToTokens } from '../tokens.mjs';
import { classify } from '../classify.mjs';
import { summarizeJson } from './json.mjs';
import { summarizeLog } from './log.mjs';
import { summarizeCode } from './code.mjs';
import { summarizeDiff } from './diff.mjs';
import { summarizeText } from './text.mjs';

export { summarizeJson, summarizeLog, summarizeCode, summarizeDiff, summarizeText };

/**
 * @typedef {object} CompressResult
 * @property {string} text       最终返回给 Agent 的文本
 * @property {number} rawTokens  原始 token 数
 * @property {number} outTokens  压缩后 token 数（含回源提示尾部）
 * @property {number} [summaryTokens] 摘要正文自身的 token 数（不含回源提示）
 * @property {number} savedTokens 节省的 token 数
 * @property {string} kind       内容类型
 * @property {boolean} compressed 是否真的执行了压缩
 * @property {object} stats      策略统计
 */

/**
 * 压缩一段工具输出。
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {number} [opts.thresholdTokens] 小于该值不压缩
 * @param {number} [opts.maxTokens]       压缩后摘要的目标 token 上限
 * @param {string} [opts.hint]            文件名/工具名等外部线索
 * @param {string} [opts.toolName]
 * @param {string} [opts.source]          来源标识（如 "fs.read_file"）
 * @param {number} [opts.chunkId]         全文在索引中的块 id
 * @returns {CompressResult}
 */
export function compress(text, opts = {}) {
  const threshold = opts.thresholdTokens ?? 1200;
  const maxTokens = opts.maxTokens ?? 400;
  const rawTokens = countTokens(text);

  if (rawTokens <= threshold) {
    return {
      text,
      rawTokens,
      outTokens: rawTokens,
      savedTokens: 0,
      kind: 'text',
      compressed: false,
      stats: { reason: `原始 ${rawTokens} token ≤ 阈值 ${threshold}，原样返回` },
    };
  }

  const cls = classify(text, { hint: opts.hint });
  let summary;
  switch (cls.kind) {
    case 'json':
      summary = summarizeJson(text, { maxTokens });
      break;
    case 'log':
      summary = summarizeLog(text, { maxTokens });
      break;
    case 'code':
      summary = summarizeCode(text, { maxTokens, hint: opts.hint });
      break;
    case 'diff':
      summary = summarizeDiff(text, { maxTokens });
      break;
    default:
      summary = summarizeText(text, { maxTokens });
  }

  // 摘要不能比原文还长 —— 极端情况下回退到截断。
  if (summary.tokens >= rawTokens) {
    const t = truncateToTokens(text, maxTokens, {
      marker: '\n… [ctxguard] 已截断\n',
    });
    return {
      text: t.text,
      rawTokens,
      outTokens: t.tokens,
      savedTokens: Math.max(0, rawTokens - t.tokens),
      kind: cls.kind,
      compressed: true,
      stats: { ...summary.stats, fallback: '摘要不划算，改为直接截断' },
    };
  }

  const footer = buildFooter({
    toolName: opts.toolName,
    source: opts.source,
    rawTokens,
    outTokens: summary.tokens,
    chunkId: opts.chunkId,
  });

  const finalText = `${summary.text}\n${footer}`;
  const outTokens = countTokens(finalText);

  return {
    text: finalText,
    rawTokens,
    outTokens,
    summaryTokens: summary.tokens,
    savedTokens: Math.max(0, rawTokens - outTokens),
    kind: cls.kind,
    compressed: true,
    stats: {
      ...summary.stats,
      classifierConfidence: cls.confidence,
      classifierReason: cls.reason,
    },
  };
}

/**
 * 构造回源提示尾部。
 */
export function buildFooter({
  toolName,
  source,
  rawTokens,
  outTokens,
  chunkId,
}) {
  const saved = Math.max(0, rawTokens - outTokens);
  const rate = rawTokens > 0 ? ((saved / rawTokens) * 100).toFixed(1) : '0.0';
  const bits = [
    `原文 ${rawTokens} tok → 摘要 ${outTokens} tok（节省 ${saved} tok / ${rate}%）`,
  ];
  if (source) bits.push(`来源 ${source}`);
  if (toolName) bits.push(`工具 ${toolName}`);
  const where = chunkId !== undefined && chunkId !== null ? `，全文块 #${chunkId}` : '';
  return `[ctxguard] ${bits.join('，')}${where}。全文已入库，用 ctxguard_search 回源。`;
}
