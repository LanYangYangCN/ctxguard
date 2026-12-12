/**
 * 纯 JS 的 byte-level BPE 分词器（cl100k_base 兼容）。
 *
 * 为什么自己实现：
 *   - `js-tiktoken` / `tiktoken` 都要求拉取 ~1.7MB 的 BPE 词表二进制，
 *     在无代理 / 离线环境下不可靠；
 *   - 本实现把词表以 **gzip 压缩**的形式放在 assets/ 里（775KB），
 *     用 Node 内置 zlib 解压，运行时零外部依赖、零网络请求；
 *   - 分词结果与官方 tiktoken cl100k_base **逐 token id 一致**
 *     （由 tools/verify_tokenizer.py 在真实语料上校验）。
 *
 * 算法（与 tiktoken Rust 核心一致）：
 *   1. 用预分词正则把文本切成 piece；
 *   2. 每个 piece 取原始 UTF-8 字节；
 *   3. 在字节序列上做贪心 BPE 合并，合并顺序由 rank 决定；
 *      —— 注意：cl100k_base 的 rank 表以**原始字节序列**为键
 *      （如 b'hello'、b' world'），不是 GPT-2 那种 byte_encoder 映射后的字符串。
 */

import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const VOCAB_PATH = path.join(here, '..', 'assets', 'cl100k_base.vocab.gz');

/**
 * 空白字符集（显式枚举，不使用 `\s`）。
 *
 * JS 的 `\s` 与 Python `regex` 模块的 `\s` **并不相同**（全码点比对结果）：
 *   - JS `\s` 额外包含 U+FEFF（BOM）  → BOM 会被当成空白切开
 *   - Python `\s` 额外包含 U+0085（NEL）→ JS 会当成普通字符
 *
 * U+FEFF 在真实文件（BOM 头）、Windows 剪贴板、Agent 工具输出里都很常见，
 * 若不对齐会导致同一段文本在两侧切出不同的 piece → token 序列不一致。
 *
 * 本清单 = JS `\s` 去掉 U+FEFF，再加上 U+0085，即与 Python `regex` 完全等价。
 * 由 tools/diff_charset.py 在全码点范围（0..0x10FFFF）验证。
 */
const WS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';

/**
 * cl100k_base 的预分词正则。
 *
 * tiktoken 使用 Python `regex` 模块的**占有量词**（possessive quantifier），
 * JavaScript 不支持（`?+` / `++` 会抛 "Nothing to repeat"）。
 *
 * 关键等价性分析（决定用贪婪还是惰性）：
 *   - `\p{L}++` → `\p{L}+`（贪婪）。本分支是整个模式的最后一个可选项，
 *     `\p{L}+` 一旦匹配成功整体即成功，因此贪婪匹配**不会**回溯，
 *     与占有量词行为一致。（惰性 `\p{L}+?` 才是错的：它每次只吃 1 个字母，
 *     导致 "hello" 被切成 h/e/l/l/o 五个 piece。）
 *   - `[^\r\n\p{L}\p{N}]?+\p{L}++` → `[^\r\n\p{L}\p{N}]?\p{L}+`。
 *     可选前缀与 `\p{L}` 互斥，前缀失败时回退为空同样失败，故等价。
 *   - ` ?[^\s\p{L}\p{N}]++[\r\n]*+` → ` ?[^\s\p{L}\p{N}]+[\r\n]*`。
 *   - `\s+(?!\S)` → `[WS]+(?![^WS])`：JS 的 `\S` 是"非 JS 空白"，
 *     与 Python 的 `\S` 补集不同，必须一并显式化。
 *
 * 该等价性由 tools/verify_tokenizer.py 与 tools/fuzz_tokenizer.py 在真实语料
 * 和随机语料上逐 token id 校验。
 */
const PAT_REGEX = new RegExp(
  [
    // 缩写：'s / 'm / 't / 'd / 'll / 've / 're
    `'(?:[sSdDmMtT]|[lL][lL]|[vV][eE]|[rR][eE])`,
    // 单词：可选的 1 个前导非字母数字字符 + 若干字母
    `[^\\r\\n\\p{L}\\p{N}]?\\p{L}+`,
    // 数字：1~3 位一组
    `\\p{N}{1,3}`,
    // 符号串：可选前导空格 + 若干非空白非字母数字 + 若干换行
    ` ?[^${WS}\\p{L}\\p{N}]+[\\r\\n]*`,
    // 行尾空白（必须锚定 $：Python 的 \s++ 是占有量词，匹配不到串尾就整支失败）
    `[${WS}]+$`,
    // 换行
    `[${WS}]*[\\r\\n]`,
    // 空白（后面还有非空白字符）
    `[${WS}]+(?![^${WS}])`,
    // 单个空白
    `[${WS}]`,
  ].join('|'),
  'gu',
);

/**
 * 最小堆 —— BPE 合并需要按 rank 从小到大取出候选二元组。
 * 实现为二叉堆，避免 O(n²) 的重复线性扫描。
 *
 * 排序键是 **(rank, idx)** 二元组而非单纯 rank：
 *   同一个 token 串可能在一个 piece 内多次出现（如 "aaaa" 里有 3 个 "aa"），
 *   它们 rank 相同。tiktoken 扫描时用 `rank < min_rank`（严格小于），
 *   因此**同 rank 取最靠左的那个**。若 JS 侧不区分先后，
 *   合并顺序会与 Python 不同，最终切出的 token 序列也就不同。
 */
class MinHeap {
  constructor() {
    /** @type {Array<{rank:number, idx:number}>} */
    this.heap = [];
  }

  get size() {
    return this.heap.length;
  }

  /**
   * 堆内比较：rank 小者优先；rank 相同则 idx 小者（左）优先。
   * @param {{rank:number, idx:number}} a
   * @param {{rank:number, idx:number}} b
   * @returns {boolean} a 是否应排在 b 前面
   */
  static less(a, b) {
    if (a.rank !== b.rank) return a.rank < b.rank;
    return a.idx < b.idx;
  }

  /**
   * 入堆。
   * @param {number} rank
   * @param {number} idx
   */
  push(rank, idx) {
    this.heap.push({ rank, idx });
    let i = this.heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!MinHeap.less(this.heap[i], this.heap[parent])) break;
      [this.heap[parent], this.heap[i]] = [this.heap[i], this.heap[parent]];
      i = parent;
    }
  }

  /**
   * 取出堆顶（rank 最小者；同 rank 取最左）。
   * @returns {{rank:number, idx:number}}
   */
  pop() {
    const top = this.heap[0];
    const last = this.heap.pop();
    if (this.heap.length > 0) {
      this.heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let smallest = i;
        if (l < this.heap.length && MinHeap.less(this.heap[l], this.heap[smallest])) smallest = l;
        if (r < this.heap.length && MinHeap.less(this.heap[r], this.heap[smallest])) smallest = r;
        if (smallest === i) break;
        [this.heap[smallest], this.heap[i]] = [this.heap[i], this.heap[smallest]];
        i = smallest;
      }
    }
    return top;
  }
}

export class TiktokenCl100k {
  /**
   * @param {string} [vocabPath]
   */
  constructor(vocabPath = VOCAB_PATH) {
    const gz = readFileSync(vocabPath);
    const raw = gunzipSync(gz).toString('utf8');

    /** @type {Map<string, number>} 字节序列(latin1 字符串) → rank */
    this.encoder = new Map();
    /** @type {Map<number, string>} rank → 字节序列 */
    this.decoder = new Map();

    for (const line of raw.split('\n')) {
      if (!line) continue;
      const sp = line.indexOf(' ');
      if (sp < 0) continue;
      const b64 = line.slice(0, sp);
      const rank = Number(line.slice(sp + 1));
      // 用 latin1 保证"一个字节 ↔ 一个字符"，便于用字符串拼接做二元组查找
      const token = Buffer.from(b64, 'base64').toString('latin1');
      this.encoder.set(token, rank);
      this.decoder.set(rank, token);
    }

    this.nVocab = this.encoder.size;

    /** @type {Map<string, string[]>} 预分词块的合并结果缓存 */
    this.bpeCache = new Map();
  }

  /**
   * 对单个预分词块的**字节序列**做 BPE 合并。
   *
   * 标准 BPE：每次选出当前相邻二元组中 rank 最小者合并，直到无可合并。
   * 用**最小堆 + 链表**实现，复杂度 O(n log n)；
   * 早期版本用"反复重新扫描字符串"的写法，当 bestIdx=0 时合并后字符串不变，
   * 长度不减少 → 死循环，故改为本实现。
   *
   * @param {string} bytes latin1 字符串，每个字符对应一个字节
   * @returns {string[]} 合并后的片段
   */
  bpe(bytes) {
    const cached = this.bpeCache.get(bytes);
    if (cached) return cached;

    const n = bytes.length;
    if (n <= 1) {
      const single = n === 1 ? [bytes] : [];
      this.bpeCache.set(bytes, single);
      return single;
    }

    const encoder = this.encoder;

    // 链表：parts[i] 表示一个当前片段
    /** @type {Array<{s: string, alive: boolean, next: number, prev: number}>} */
    const parts = new Array(n);
    for (let i = 0; i < n; i += 1) {
      parts[i] = { s: bytes[i], alive: true, next: i + 1, prev: i - 1 };
    }

    /** 取 parts[i] 与其后继片段的合并 rank（不存在则为 Infinity）。 */
    const rankOf = (i) => {
      const a = parts[i];
      const ni = a.next;
      if (ni >= n) return Infinity;
      const b = parts[ni];
      if (!b.alive) return Infinity;
      const r = encoder.get(a.s + b.s);
      return r === undefined ? Infinity : r;
    };

    // 最小堆（rank, leftIndex）
    const heap = new MinHeap();
    for (let i = 0; i < n - 1; i += 1) {
      const r = rankOf(i);
      if (r < Infinity) heap.push(r, i);
    }

    while (heap.size > 0) {
      const { rank, idx: i } = heap.pop();
      if (i >= n) continue;
      const a = parts[i];
      if (!a || !a.alive) continue;
      const ni = a.next;
      if (ni >= n) continue;
      const b = parts[ni];
      if (!b || !b.alive) continue;

      const cur = rankOf(i);
      if (cur !== rank) {
        // 过期条目：片段已变化，重新入堆
        if (cur < Infinity) heap.push(cur, i);
        continue;
      }

      // 合并 b 到 a
      const prev = a.prev;
      a.s = a.s + b.s;
      b.alive = false;
      a.next = b.next;
      if (b.next < n) parts[b.next].prev = i;

      // ★ 关键：合并改变了两个相邻对，必须同时更新并重新入堆
      //   1) (i, i.next)  —— 合并体与后继构成的新对
      //   2) (prev, i)    —— 前驱与合并体构成的新对
      // 早期版本漏掉了 (2)，导致像 " jumps"（' '+'j' 合并后与 "umps" 的组合）
      // 这种**前驱侧**的候选永远进不了堆，切分结果与 tiktoken 不一致。
      // tiktoken 同样处理：合并后执行 parts[i-1].1 = get_rank(i-1)。
      if (prev >= 0 && parts[prev].alive) {
        const rp = rankOf(prev);
        if (rp < Infinity) heap.push(rp, prev);
      }
      const nr = rankOf(i);
      if (nr < Infinity) heap.push(nr, i);
    }

    // 按链表顺序收集结果
    const out = [];
    let i = 0;
    while (i < n) {
      if (parts[i].alive) {
        out.push(parts[i].s);
        i = parts[i].next;
      } else {
        i += 1;
      }
    }

    this.bpeCache.set(bytes, out);
    return out;
  }

  /**
   * 预分词：把文本切成块。
   * @param {string} text
   * @returns {string[]}
   */
  pretokenize(text) {
    return text.match(PAT_REGEX) ?? [];
  }

  /**
   * 把文本编码成 token id 数组。
   * @param {string} text
   * @returns {number[]}
   */
  encode(text) {
    if (typeof text !== 'string' || text.length === 0) return [];
    const ids = [];
    for (const piece of this.pretokenize(text)) {
      const bytes = Buffer.from(piece, 'utf8').toString('latin1');
      for (const part of this.bpe(bytes)) {
        const rank = this.encoder.get(part);
        if (rank !== undefined) ids.push(rank);
      }
    }
    return ids;
  }

  /**
   * token 数。
   *
   * 不复用 encode()：那会分配一个与 token 数等长的数组，
   * 在"只需知道大小"的场景（如压缩预算判定）里纯属浪费。
   *
   * @param {string} text
   * @returns {number}
   */
  count(text) {
    if (typeof text !== 'string' || text.length === 0) return 0;
    let total = 0;
    for (const piece of this.pretokenize(text)) {
      const bytes = Buffer.from(piece, 'utf8').toString('latin1');
      total += this.bpe(bytes).length;
    }
    return total;
  }

  /**
   * 解码回原始字节（不经过 UTF-8 解码）。
   *
   * 截断场景需要它：按 token 数切片后，切口可能落在一个多字节字符中间，
   * 此时直接 `toString('utf8')` 会产生 U+FFFD 替换字符。
   * 正确做法是**在字节层面**裁掉末尾不完整的序列，再解码。
   *
   * @param {number[]} ids
   * @returns {Buffer}
   */
  decodeBytes(ids) {
    return Buffer.concat(
      ids.map((id) => {
        const token = this.decoder.get(id);
        return token === undefined ? Buffer.alloc(0) : Buffer.from(token, 'latin1');
      }),
    );
  }

  /**
   * 解码回文本（用于验证与调试）。
   * @param {number[]} ids
   * @returns {string}
   */
  decode(ids) {
    return this.decodeBytes(ids).toString('utf8');
  }
}

/** 进程内单例（懒加载，避免导入即付出解析词表的成本）。 */
let singleton = null;

/**
 * 获取全局单例分词器。
 * @returns {TiktokenCl100k}
 */
export function getTokenizer() {
  if (!singleton) singleton = new TiktokenCl100k();
  return singleton;
}

/**
 * 词表是否可用（文件存在且可解析）。
 * @returns {boolean}
 */
export function tokenizerAvailable() {
  try {
    getTokenizer();
    return true;
  } catch {
    return false;
  }
}
