/**
 * 摘要覆盖映射 —— "这次压缩到底把哪些原文行投递出去了"的可计算表示。
 *
 * 为什么需要它：
 *   压缩工具都只报"省了多少 token"（输入指标）。要回答"压缩亏不亏"，
 *   必须知道 Agent 回源时取回的内容里，有多少**本来就在摘要里**。
 *   这需要一张"摘要 → 原文行"的映射表，本模块就是它。
 *
 * 判据：**逐字覆盖**（verbatim coverage）
 *   某一行被判定为"已投递"的条件是：该行去空白后的前 100 个字符，
 *   作为子串出现在摘要正文里。因为 log / text 两类摘要本来就是把原行
 *   逐字截取后重排（`l.slice(0, 300)` 之类），所以这个判据是精确的，
 *   不是模糊匹配。
 *
 * 明确的边界（别误读）：
 *  1. **语义覆盖不算覆盖**。摘要把一行改写成"重复模式 ×37"时，那 37 行
 *     的内容并未投递，判为未覆盖。这是**有意的保守方向**：控制回路的
 *     假阴性会自我强化（越漏越不涨预算），假阳性只损失压缩率。
 *  2. **短行不可判定**。去空白后不足 12 字符的行（`}`、`ok`、`---`）
 *     几乎在任何摘要里都能匹配上，会把覆盖率虚高。这些行**不进入分母**，
 *     计入 `evaluableLines` 之外。
 *  3. **结构化摘要（json / code / diff）不适用**。它们的摘要是 schema 与
 *     签名，本来就不该包含原文行；对它们算覆盖率恒为 0，会把控制器带偏。
 *     这类内容 `mode = structural`，覆盖率不参与保真核算。
 *
 * 本模块是纯叶子模块：零内部 import，零外部依赖。
 */

/** 覆盖率模式。 */
export const COVERAGE_MODES = {
  /** 摘要是原文行的子集，可逐字比对。 */
  SUBSET: 'subset',
  /** 摘要是结构骨架（schema / 签名 / hunk 计数），逐字比对无意义。 */
  STRUCTURAL: 'structural',
};

/** 摘要是原文行子集的内容类型。 */
const SUBSET_KINDS = new Set(['log', 'text']);

/** 低于该长度的行不参与判定（几乎必然匹配到噪声）。 */
export const MIN_FINGERPRINT_CHARS = 12;

/** 指纹取原行前多少字符。 */
export const FINGERPRINT_CHARS = 100;

/**
 * 该内容类型的摘要是否可做逐字覆盖核算。
 * @param {string} kind
 * @returns {'subset'|'structural'}
 */
export function coverageMode(kind) {
  return SUBSET_KINDS.has(String(kind ?? '').toLowerCase())
    ? COVERAGE_MODES.SUBSET
    : COVERAGE_MODES.STRUCTURAL;
}

/**
 * 取一行的指纹；不可判定的行返回 null。
 * @param {string} line
 * @returns {string|null}
 */
export function lineFingerprint(line) {
  const t = String(line ?? '').trim();
  if (t.length < MIN_FINGERPRINT_CHARS) return null;
  return t.slice(0, FINGERPRINT_CHARS);
}

/**
 * 构造覆盖映射。
 *
 * @param {string} rawText      原始全文
 * @param {string} summaryText  实际投递给 Agent 的摘要正文（含 footer 也算，反正只做包含判断）
 * @param {{mode?: 'subset'|'structural'}} [opts]
 * @returns {{
 *   mode: 'subset'|'structural',
 *   totalLines: number,
 *   evaluableLines: number,
 *   coveredLines: number,
 *   coveredRanges: Array<[number, number]>,
 *   ratio: number,
 * }}
 */
export function buildCoverage(rawText, summaryText, opts = {}) {
  const mode = opts.mode ?? COVERAGE_MODES.SUBSET;
  const raw = String(rawText ?? '');
  const hay = String(summaryText ?? '');
  const lines = raw.split('\n');

  if (mode === COVERAGE_MODES.STRUCTURAL) {
    return {
      mode,
      totalLines: lines.length,
      evaluableLines: 0,
      coveredLines: 0,
      coveredRanges: [],
      ratio: 0,
    };
  }

  /** @type {number[]} 1-based 行号 */
  const covered = [];
  let evaluable = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const fp = lineFingerprint(lines[i]);
    if (fp === null) continue;
    evaluable += 1;
    if (hay.includes(fp)) covered.push(i + 1);
  }

  return {
    mode,
    totalLines: lines.length,
    evaluableLines: evaluable,
    coveredLines: covered.length,
    coveredRanges: toRanges(covered),
    ratio: evaluable > 0 ? covered.length / evaluable : 0,
  };
}

/**
 * 把递增行号压缩成闭区间数组。
 * @param {number[]} nums 递增的 1-based 行号
 * @returns {Array<[number, number]>}
 */
export function toRanges(nums) {
  /** @type {Array<[number, number]>} */
  const out = [];
  for (const n of nums) {
    const last = out[out.length - 1];
    if (last && n === last[1] + 1) {
      last[1] = n;
    } else {
      out.push([n, n]);
    }
  }
  return out;
}

/**
 * 展开区间为行号数组（测试与调试用）。
 * @param {Array<[number, number]>} ranges
 * @returns {number[]}
 */
export function expandRanges(ranges) {
  /** @type {number[]} */
  const out = [];
  for (const [s, e] of ranges) {
    for (let i = s; i <= e; i += 1) out.push(i);
  }
  return out;
}

/**
 * 统计区间 [startLine, endLine] 内已覆盖的行数。
 *
 * 行号为 null/undefined 时返回 null —— 调用方必须把它当"不可判定"，
 * 不能当 0。
 *
 * @param {Array<[number, number]>} ranges
 * @param {number|null} startLine 1-based
 * @param {number|null} endLine   1-based
 * @returns {number|null}
 */
export function coveredInRange(ranges, startLine, endLine) {
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return null;
  const s = Math.min(startLine, endLine);
  const e = Math.max(startLine, endLine);
  let n = 0;
  for (const [rs, re] of ranges ?? []) {
    const lo = Math.max(s, rs);
    const hi = Math.min(e, re);
    if (hi >= lo) n += hi - lo + 1;
  }
  return n;
}
