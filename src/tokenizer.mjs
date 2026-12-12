/**
 * 启发式 token 估算器 —— 零依赖，纯 JS。
 *
 * 为什么不直接用 tiktoken / gpt-tokenizer：
 *   1. 那些库要么需要网络下载 BPE 词表，要么引入二进制依赖，破坏"零依赖 / 离线可跑"的目标；
 *   2. 我们只需要**相对大小**来做预算决策，不需要与某个具体分词器逐 token 对齐。
 *
 * 系数由 tools/calibrate.py 依据本机 tiktoken（cl100k_base）实测回归得到，
 * 校准脚本与误差报告见 docs/TOKENIZER-CALIBRATION.md。
 */

/** CJK 表意文字 / 日文假名 / 韩文音节 —— 分词密度最高的字符类。 */
const CJK_RE =
  /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯豈-﫿＀-￯]/;

/** 拉丁字母 / 数字连段。 */
const WORD_RE = /[A-Za-z]+/g;
const DIGIT_RE = /[0-9]+/g;

/**
 * 校准系数（由 tools/fit-heuristic.mjs 在 cl100k_base 上实测拟合得到）。
 *
 * 拟合方式：以项目自带的精确 cl100k_base 分词器为基准，在合成语料
 * （英文/中文/代码/日志/JSON/纯数字）+ 仓库真实源码上做坐标下降，
 * 目标是压低 MAPE（平均绝对百分比误差），并用不同随机种子的留出集验证。
 *
 * 实测：训练集 MAPE 39.5% → 1.6%，留出集 MAPE 49.2% → 3.6%。
 * 独立语料（tools/calibrate.mjs）上 MAPE 9.4%，最大偏差 22.7%（纯数字内容）。
 *
 * 详细报告见 docs/TOKENIZER-CALIBRATION.md，机器可读数据见
 * docs/tokenizer-calibration.json 与 docs/heuristic-fit.json。
 */
export const COEFF = {
  /** 每个 CJK 字符折算多少 token。 */
  cjk: 1.2734,
  /** 拉丁单词：ceil(len * latinPerChar) 个 token。 */
  latinPerChar: 0.0722,
  /** 数字串：ceil(len * digitPerChar) 个 token。 */
  digitPerChar: 0.36,
  /** 标点/符号串：ceil(len * punctPerChar) 个 token。 */
  punctPerChar: 0.1459,
  /** 换行符几乎总是单独成 token 或与后文合并，这里给一个很小的权重。 */
  newline: 0.3891,
  /** 连续空格通常被合并进相邻 token，只记一个很小的固定成本。 */
  spaceRun: 0.0722,
};

/**
 * 估算一段文本的 token 数。
 *
 * @param {string} text
 * @param {{coeff?: typeof COEFF}} [opts]
 * @returns {number} 估算的 token 数（最小为 0）
 */
export function estimateTokens(text, opts = {}) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const c = opts.coeff ?? COEFF;

  let tokens = 0;
  let i = 0;
  const n = text.length;

  while (i < n) {
    const ch = text[i];

    // CJK / 全角
    if (CJK_RE.test(ch)) {
      tokens += c.cjk;
      i += 1;
      continue;
    }

    // 换行
    if (ch === '\n') {
      tokens += c.newline;
      i += 1;
      continue;
    }

    // 空格连段
    if (ch === ' ' || ch === '\t') {
      let j = i;
      while (j < n && (text[j] === ' ' || text[j] === '\t')) j += 1;
      tokens += c.spaceRun;
      i = j;
      continue;
    }

    // 单词
    if (/[A-Za-z]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z]/.test(text[j])) j += 1;
      tokens += Math.max(1, Math.ceil((j - i) * c.latinPerChar));
      i = j;
      continue;
    }

    // 数字
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < n && /[0-9]/.test(text[j])) j += 1;
      tokens += Math.max(1, Math.ceil((j - i) * c.digitPerChar));
      i = j;
      continue;
    }

    // 其余标点 / 符号 / emoji
    let j = i;
    while (
      j < n &&
      !CJK_RE.test(text[j]) &&
      !/[A-Za-z0-9\s]/.test(text[j])
    ) {
      j += 1;
    }
    if (j === i) j = i + 1;
    tokens += Math.max(1, Math.ceil((j - i) * c.punctPerChar));
    i = j;
  }

  return Math.max(1, Math.round(tokens));
}

/**
 * 按预算截断文本，返回截断后的内容与实际消耗的 token 数。
 * 截断处追加一个显式标记，避免 Agent 误以为内容是完整的。
 *
 * @param {string} text
 * @param {number} maxTokens
 * @param {{marker?: string}} [opts]
 * @returns {{text: string, tokens: number, truncated: boolean, keptRatio: number}}
 */
export function truncateToBudget(text, maxTokens, opts = {}) {
  const marker = opts.marker ?? '\n… [ctxguard] 已截断\n';
  const total = estimateTokens(text);
  if (total <= maxTokens) {
    return { text, tokens: total, truncated: false, keptRatio: 1 };
  }

  const markerCost = estimateTokens(marker);
  const budget = Math.max(0, maxTokens - markerCost);

  // 二分查找可保留的字符数：token 估算对字符数单调不减。
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateTokens(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }

  const kept = text.slice(0, lo);
  return {
    text: kept + marker,
    tokens: estimateTokens(kept) + markerCost,
    truncated: true,
    keptRatio: text.length === 0 ? 1 : lo / text.length,
  };
}

/**
 * 压缩比描述，用于 CLI 报告。
 * @param {number} rawTokens
 * @param {number} compactTokens
 * @returns {string} 形如 "97.4%"
 */
export function savingRate(rawTokens, compactTokens) {
  if (rawTokens <= 0) return '0.0%';
  const rate = (1 - compactTokens / rawTokens) * 100;
  return `${Math.max(0, rate).toFixed(1)}%`;
}

export { WORD_RE, DIGIT_RE, CJK_RE };
