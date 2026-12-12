/**
 * 日志压缩 —— 保留"错误全貌"，折叠"重复噪声"。
 *
 * 排障时真正有价值的是 ERROR/WARN 行和它们的频次；
 * 同一模板重复一万遍只需要知道"重复了 N 次"。
 */

import { countTokens, truncateToTokens } from '../tokens.mjs';

const LEVEL_RE =
  /\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\b/i;

const LEVEL_ORDER = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  warning: 3,
  error: 4,
  fatal: 5,
  critical: 5,
};

/**
 * @typedef {object} LogSummary
 * @property {string} text
 * @property {number} tokens
 * @property {object} stats
 */

/**
 * @param {string} text
 * @param {{maxTokens?: number, keepErrorLines?: number}} [opts]
 * @returns {LogSummary}
 */
export function summarizeLog(text, opts = {}) {
  const maxTokens = opts.maxTokens ?? 400;
  const keepErrorLines = opts.keepErrorLines ?? 12;

  const lines = text.split('\n');
  const nonEmpty = lines.filter((l) => l.trim() !== '');

  /** @type {Map<string, number>} */
  const levelCount = new Map();
  /** @type {Map<string, {count:number, sample:string, level:string}>} */
  const templates = new Map();

  let errorLines = [];

  for (const line of nonEmpty) {
    const lvMatch = line.match(LEVEL_RE);
    const level = lvMatch ? lvMatch[1].toUpperCase() : 'UNKNOWN';
    levelCount.set(level, (levelCount.get(level) ?? 0) + 1);

    if (LEVEL_ORDER[level.toLowerCase()] !== undefined &&
        LEVEL_ORDER[level.toLowerCase()] >= LEVEL_ORDER.warn) {
      errorLines.push(line);
    }

    // 模板归一：把数字/UUID/十六进制/路径替换成占位符，聚合出"重复模式"
    const tpl = normalizeTemplate(line);
    const rec = templates.get(tpl);
    if (rec) {
      rec.count += 1;
    } else {
      templates.set(tpl, { count: 1, sample: line, level });
    }
  }

  const top = [...templates.values()].sort((a, b) => b.count - a.count);
  const repeated = top.filter((t) => t.count > 1);

  /** @type {string[]} */
  const out = [];
  out.push(
    `[log] ${nonEmpty.length} 行（原始 ${text.length} 字符）`,
  );

  // 级别分布
  const lvSummary = [...levelCount.entries()]
    .sort((a, b) => (LEVEL_ORDER[b[0]] ?? -1) - (LEVEL_ORDER[a[0]] ?? -1))
    .map(([l, c]) => `${l}=${c}`)
    .join(' ');
  out.push(`级别分布: ${lvSummary}`);

  // 高频模板（噪声折叠）
  if (repeated.length > 0) {
    out.push(`重复模式 ${repeated.length} 种（按频次 Top ${Math.min(8, repeated.length)}）:`);
    for (const r of repeated.slice(0, 8)) {
      out.push(`  ×${r.count}  ${r.sample.slice(0, 200)}`);
    }
    const suppressed = repeated.reduce((s, r) => s + r.count - 1, 0);
    out.push(`  （已折叠 ${suppressed} 条重复行）`);
  }

  // 错误/告警明细 —— 排障关键，不折叠
  if (errorLines.length > 0) {
    const shown = errorLines.slice(0, keepErrorLines);
    out.push(`异常行 ${errorLines.length} 条${errorLines.length > shown.length ? `（显示前 ${shown.length}）` : ''}:`);
    for (const l of shown) out.push(`  ${l.slice(0, 400)}`);
    if (errorLines.length > shown.length) {
      out.push(`  … 另有 ${errorLines.length - shown.length} 条异常行（用 ctxguard_search 回源）`);
    }
  }

  // 尾部若干行（往往包含最终状态）
  const tail = nonEmpty.slice(-5);
  if (tail.length > 0 && errorLines.length === 0) {
    out.push('末尾:');
    for (const l of tail) out.push(`  ${l.slice(0, 300)}`);
  }

  let body = out.join('\n');
  let truncated = false;
  if (countTokens(body) > maxTokens) {
    const t = truncateToTokens(body, maxTokens, {
      marker: '\n… [ctxguard] 日志摘要已截断\n',
    });
    body = t.text;
    truncated = true;
  }

  return {
    text: body,
    tokens: countTokens(body),
    stats: {
      lines: nonEmpty.length,
      levels: Object.fromEntries(levelCount),
      uniqueTemplates: templates.size,
      repeatedTemplates: repeated.length,
      errorLines: errorLines.length,
      truncated,
    },
  };
}

/**
 * 把一行归一化成"模式"：数字、UUID、hex、路径、时间戳 → 占位符。
 */
export function normalizeTemplate(line) {
  return line
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<ts>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<time>')
    .replace(/(?:\/[\w.-]+){2,}\/?/g, '<path>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<n>');
}
