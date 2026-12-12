/**
 * 文本分块 —— 把大段原始内容切成可被 FTS5 索引与回源的片段。
 *
 * 设计要点：
 *  - 以**行**为最小单位，保留 startLine/endLine，便于回源时给出精确位置；
 *  - 目标块大小以 token 计（而非字符），因为不同内容的 token 密度差异极大；
 *  - 相邻块保留少量重叠，避免一个跨块的语义单元被硬切碎。
 */

/**
 * @typedef {object} Chunk
 * @property {number} ord      块序号，从 0 开始
 * @property {string} text     块内容
 * @property {number} startLine 起始行号（1-based）
 * @property {number} endLine   结束行号（1-based）
 * @property {number} tokens    估算 token 数
 */

/**
 * 把文本切成块。
 *
 * @param {string} text
 * @param {{targetTokens?: number, overlapLines?: number, estimate?: (s:string)=>number}} [opts]
 * @returns {Chunk[]}
 */
export function chunkText(text, opts = {}) {
  const targetTokens = opts.targetTokens ?? 220;
  const overlapLines = opts.overlapLines ?? 2;
  const estimate = opts.estimate ?? ((s) => s.length / 3.5);

  if (typeof text !== 'string' || text.length === 0) return [];

  const lines = text.split('\n');
  if (lines.length === 1) {
    // 单行超长：按字符硬切，保留行号 1。
    return hardSplitLongLine(text, targetTokens, estimate).map((p, i) => ({
      ord: i,
      text: p.text,
      startLine: 1,
      endLine: 1,
      tokens: p.tokens,
    }));
  }

  /** @type {Chunk[]} */
  const out = [];
  let buf = [];
  let bufTokens = 0;
  let startLine = 1;

  const flush = (endLine) => {
    if (buf.length === 0) return;
    const body = buf.join('\n');
    out.push({
      ord: out.length,
      text: body,
      startLine,
      endLine,
      tokens: Math.max(1, Math.round(estimate(body))),
    });
    // 保留重叠行
    if (overlapLines > 0 && buf.length > overlapLines) {
      buf = buf.slice(buf.length - overlapLines);
      startLine = endLine - buf.length + 1;
      bufTokens = estimate(buf.join('\n'));
    } else {
      buf = [];
      bufTokens = 0;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineTokens = estimate(line);

    if (bufTokens + lineTokens > targetTokens && buf.length > 0) {
      flush(i); // 当前行是下一块的第一行
    }

    if (lineTokens > targetTokens * 2) {
      // 超长单行：先结算当前块，再硬切这一行。
      if (buf.length > 0) flush(i);
      const parts = hardSplitLongLine(line, targetTokens, estimate);
      for (const p of parts) {
        out.push({
          ord: out.length,
          text: p.text,
          startLine: i + 1,
          endLine: i + 1,
          tokens: p.tokens,
        });
      }
      startLine = i + 2;
      buf = [];
      bufTokens = 0;
      continue;
    }

    buf.push(line);
    bufTokens += lineTokens;
  }

  if (buf.length > 0) flush(lines.length);

  // 重新编号，保证 ord 连续
  out.forEach((c, i) => {
    c.ord = i;
  });
  return out;
}

/**
 * 把一段没有换行的超长文本按 token 预算硬切。
 * @param {string} text
 * @param {number} targetTokens
 * @param {(s:string)=>number} estimate
 * @returns {{text:string, tokens:number}[]}
 */
function hardSplitLongLine(text, targetTokens, estimate) {
  const approxChars = Math.max(
    64,
    Math.floor(targetTokens * 3.5),
  );
  const parts = [];
  for (let i = 0; i < text.length; i += approxChars) {
    const slice = text.slice(i, i + approxChars);
    parts.push({ text: slice, tokens: Math.max(1, Math.round(estimate(slice))) });
  }
  return parts.length > 0 ? parts : [{ text, tokens: Math.max(1, Math.round(estimate(text))) }];
}

/**
 * 把多段内容（一个工具结果可能包含多个 text block）合并分块。
 * @param {string[]} parts
 * @param {{targetTokens?: number, estimate?: (s:string)=>number}} [opts]
 */
export function chunkParts(parts, opts = {}) {
  const joined = parts.filter((p) => typeof p === 'string' && p.length > 0);
  return chunkText(joined.join('\n'), opts);
}
