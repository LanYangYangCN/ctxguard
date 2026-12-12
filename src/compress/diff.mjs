/**
 * Diff 压缩 —— 按文件与 hunk 汇总增删。
 */

import { countTokens, truncateToTokens } from '../tokens.mjs';

const FILE_RE = /^\+\+\+ (?:b\/)?(.+)$/;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * @param {string} text
 * @param {{maxTokens?: number}} [opts]
 */
export function summarizeDiff(text, opts = {}) {
  const maxTokens = opts.maxTokens ?? 400;
  const lines = text.split('\n');

  /** @type {Array<{file:string, added:number, removed:number, hunks:Array<{header:string, added:number, removed:number}>}>} */
  const files = [];
  let cur = null;

  for (const line of lines) {
    const fm = line.match(FILE_RE);
    if (fm) {
      cur = { file: fm[1].trim(), added: 0, removed: 0, hunks: [] };
      files.push(cur);
      continue;
    }
    const hm = line.match(HUNK_RE);
    if (hm) {
      const hunk = {
        header: line.slice(0, 120),
        added: 0,
        removed: 0,
      };
      if (cur) {
        cur.hunks.push(hunk);
      }
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      cur.added += 1;
      const h = cur.hunks[cur.hunks.length - 1];
      if (h) h.added += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      cur.removed += 1;
      const h = cur.hunks[cur.hunks.length - 1];
      if (h) h.removed += 1;
    }
  }

  const totalAdded = files.reduce((s, f) => s + f.added, 0);
  const totalRemoved = files.reduce((s, f) => s + f.removed, 0);

  /** @type {string[]} */
  const out = [];
  out.push(`[diff] ${files.length} 个文件，+${totalAdded} / -${totalRemoved}`);
  for (const f of files) {
    out.push(`  ${f.file}  +${f.added} -${f.removed}  (${f.hunks.length} hunk)`);
    for (const h of f.hunks.slice(0, 6)) {
      out.push(`    ${h.header}  +${h.added} -${h.removed}`);
    }
    if (f.hunks.length > 6) {
      out.push(`    … 另有 ${f.hunks.length - 6} 个 hunk`);
    }
  }

  let body = out.join('\n');
  let truncated = false;
  if (countTokens(body) > maxTokens) {
    const t = truncateToTokens(body, maxTokens, {
      marker: '\n… [ctxguard] diff 摘要已截断\n',
    });
    body = t.text;
    truncated = true;
  }

  return {
    text: body,
    tokens: countTokens(body),
    stats: {
      files: files.length,
      added: totalAdded,
      removed: totalRemoved,
      truncated,
    },
  };
}
