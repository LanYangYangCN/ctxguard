/**
 * 统一的 token 计数入口 —— **精确优先，启发式兜底**。
 *
 * 为什么需要这一层：
 *   压缩策略要拿 token 数做预算决策（"这段输出该不该压"），
 *   而 token 数直接决定 Agent 的上下文消耗。用估算值做预算会失真：
 *   估算偏小 → 压缩后仍超预算；估算偏大 → 白压缩一轮。
 *
 *   本项目自带纯 JS 的 cl100k_base 精确分词器（src/tiktoken.mjs），
 *   词表以 gzip 形式随仓库分发（assets/cl100k_base.vocab.gz，775KB），
 *   运行时零网络、零 npm 依赖，且与官方 tiktoken **逐 token id 一致**。
 *
 *   但如果词表文件缺失（例如被裁剪打包、或在受限环境里读不到），
 *   就必须能优雅降级 —— 这时退回启发式估算器（src/tokenizer.mjs），
 *   实测 MAPE 约 9%（见 docs/TOKENIZER-CALIBRATION.md），
 *   对"要不要压缩"这种粗粒度决策仍然够用。
 *
 * 三种模式：
 *   exact     —— 精确分词（词表可用）
 *   heuristic —— 启发式估算（词表缺失）
 *   off       —— 调用方显式关闭精确模式
 */

import { estimateTokens } from './tokenizer.mjs';
import { getTokenizer } from './tiktoken.mjs';

/** @type {import('./tiktoken.mjs').TiktokenCl100k | null} */
let exactTokenizer = null;
let exactChecked = false;

/**
 * 惰性获取精确分词器；失败则永久降级，不再重试。
 * @returns {import('./tiktoken.mjs').TiktokenCl100k | null}
 */
function getExact() {
  if (!exactChecked) {
    exactChecked = true;
    try {
      exactTokenizer = getTokenizer();
    } catch {
      exactTokenizer = null;
    }
  }
  return exactTokenizer;
}

/**
 * 当前使用的计数模式。
 * @param {{mode?: 'auto'|'exact'|'heuristic'}} [opts]
 * @returns {'exact'|'heuristic'}
 */
export function tokenizerMode(opts = {}) {
  const mode = opts.mode ?? 'auto';
  if (mode === 'heuristic') return 'heuristic';
  if (mode === 'exact') return 'exact';
  return getExact() ? 'exact' : 'heuristic';
}

/**
 * 统计一段文本的 token 数。
 *
 * @param {string} text
 * @param {{mode?: 'auto'|'exact'|'heuristic'}} [opts]
 * @returns {number}
 */
export function countTokens(text, opts = {}) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  if (tokenizerMode(opts) === 'exact') {
    return getExact().count(text);
  }
  return estimateTokens(text);
}

/**
 * 裁掉 UTF-8 末尾不完整的多字节序列。
 *
 * 按 token 数切片时，切口可能落在某个多字节字符的中间。
 * 若直接 `toString('utf8')`，不完整序列会被替换成 U+FFFD，
 * 污染输出内容。这里在**字节层面**回退到最后一个完整字符边界。
 *
 * @param {Buffer} buf
 * @returns {Buffer}
 */
export function trimIncompleteUtf8(buf) {
  for (let back = 1; back <= 3 && back <= buf.length; back += 1) {
    const b = buf[buf.length - back];
    // 0b10xxxxxx 是延续字节，继续往前找起始字节
    if ((b & 0xc0) === 0x80) continue;
    let need = 1;
    if ((b & 0xe0) === 0xc0) need = 2;
    else if ((b & 0xf0) === 0xe0) need = 3;
    else if ((b & 0xf8) === 0xf0) need = 4;
    // 该字符需要 need 个字节，但只剩 back 个 → 不完整
    if (need > back) return buf.subarray(0, buf.length - back);
    return buf;
  }
  return buf;
}

/**
 * 按 token 预算截断文本，追加显式截断标记。
 *
 * 精确模式走 **token 切片** 而不是"按字符二分查找"：
 *   - 二分查找要对文本前缀反复分词，500KB 文本 × ~20 轮 ≈ 1 秒，太慢；
 *   - token 切片只需编码一次，O(n)。
 *   代价是切口可能落在多字节字符中间 → 用 trimIncompleteUtf8 在字节层修正。
 *
 * 启发式模式仍走字符二分（估算值对字符数单调，误差可接受）。
 *
 * @param {string} text
 * @param {number} maxTokens
 * @param {{marker?: string, mode?: 'auto'|'exact'|'heuristic'}} [opts]
 * @returns {{text: string, tokens: number, truncated: boolean, keptRatio: number}}
 */
export function truncateToTokens(text, maxTokens, opts = {}) {
  const marker = opts.marker ?? '\n… [ctxguard] 已截断\n';
  const mode = tokenizerMode(opts);

  if (typeof text !== 'string' || text.length === 0) {
    return { text: '', tokens: 0, truncated: false, keptRatio: 1 };
  }

  if (mode === 'exact') {
    const enc = getExact();
    const ids = enc.encode(text);
    if (ids.length <= maxTokens) {
      return { text, tokens: ids.length, truncated: false, keptRatio: 1 };
    }
    const markerCost = enc.count(marker);
    const budget = Math.max(0, maxTokens - markerCost);

    const keptBuf = trimIncompleteUtf8(enc.decodeBytes(ids.slice(0, budget)));
    const kept = keptBuf.toString('utf8');

    // 极少数情况下边界效应会让重新编码的 token 数略超预算，逐个 token 回退。
    let keptIds = ids.slice(0, budget);
    let guard = 0;
    while (budget > 0 && keptIds.length > 0 && enc.count(kept) > budget && guard < 8) {
      keptIds = keptIds.slice(0, -1);
      guard += 1;
    }
    const finalKept = guard === 0
      ? kept
      : trimIncompleteUtf8(enc.decodeBytes(keptIds)).toString('utf8');

    return {
      text: finalKept + marker,
      tokens: enc.count(finalKept) + markerCost,
      truncated: true,
      keptRatio: text.length === 0 ? 1 : finalKept.length / text.length,
    };
  }

  // —— 启发式降级路径 ——
  const count = (s) => estimateTokens(s);
  const total = count(text);
  if (total <= maxTokens) {
    return { text, tokens: total, truncated: false, keptRatio: 1 };
  }

  const markerCost = count(marker);
  const budget = Math.max(0, maxTokens - markerCost);

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (count(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }

  const kept = text.slice(0, lo);
  return {
    text: kept + marker,
    tokens: count(kept) + markerCost,
    truncated: true,
    keptRatio: text.length === 0 ? 1 : lo / text.length,
  };
}

export { estimateTokens };
