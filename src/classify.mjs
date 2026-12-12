/**
 * 内容类型识别 —— 决定用哪种压缩策略。
 *
 * 判别顺序按"置信度从高到低"排列，先命中先返回。
 */

/**
 * @typedef {'json'|'log'|'diff'|'code'|'stacktrace'|'csv'|'http'|'text'} ContentKind
 */

const LOG_LINE_RE =
  /^\s*(?:\[[^\]]*\]\s*)?(?:TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\b/i;

const LOG_TS_RE =
  /^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\[\d{2}\/\w{3}\/\d{4}|\d{2}:\d{2}:\d{2}\.\d{3}/;

const DIFF_HUNK_RE = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/;
const DIFF_FILE_RE = /^(?:diff --git |--- |\+\+\+ |Index: |@@)/;

const STACK_FRAME_RE =
  /^\s*(?:at\s+\S+\s+\(|File\s+"[^"]+",\s+line\s+\d+|\w+Error:|\w+Exception:)/;

const HTTP_RE = /^(?:HTTP\/\d(?:\.\d)?\s+\d{3}|\d{3}\s+[A-Z][a-z]+\s*$)/m;

const CODE_HINTS = [
  /\b(?:function|const|let|var|class|import|export|require)\b/,
  /\b(?:def|class|import|from|elif|lambda|async def)\b/,
  /\b(?:func|package|import|struct|interface|impl|pub fn)\b/,
  /\b(?:public|private|protected|void|static|extends|implements)\b/,
  /^\s*(?:#include|using namespace|namespace)\b/m,
];

const CSV_RE = /^[^\n,]{1,60}(?:,[^\n,]{1,60}){2,}\s*$/;

/**
 * 识别文本类型。
 *
 * @param {string} text
 * @param {{hint?: string}} [opts] hint 可传入文件名/工具名等外部线索
 * @returns {{kind: ContentKind, confidence: number, reason: string}}
 */
export function classify(text, opts = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { kind: 'text', confidence: 0, reason: '空内容' };
  }

  const s = text;
  const head = s.slice(0, 4096);
  const lines = head.split('\n');
  const nonEmpty = lines.filter((l) => l.trim() !== '');

  // ---- JSON ----
  const trimmed = s.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      JSON.parse(trimmed);
      return { kind: 'json', confidence: 1, reason: '整体可被 JSON.parse 解析' };
    } catch {
      /* 继续向下判定 */
    }
  }

  // ---- Diff ----
  const diffHits = lines.filter((l) => DIFF_HUNK_RE.test(l)).length;
  const fileHits = lines.filter((l) => /^(?:diff --git |--- |\+\+\+ )/.test(l)).length;
  if (diffHits > 0 && fileHits > 0) {
    return {
      kind: 'diff',
      confidence: 0.95,
      reason: `检测到 ${fileHits} 个文件头与 ${diffHits} 个 hunk`,
    };
  }
  if (diffHits >= 2) {
    return { kind: 'diff', confidence: 0.8, reason: `检测到 ${diffHits} 个 hunk` };
  }

  // ---- Stack trace ----
  const stackHits = lines.filter((l) => STACK_FRAME_RE.test(l)).length;
  if (stackHits >= 2 && stackHits / Math.max(1, nonEmpty.length) > 0.4) {
    return {
      kind: 'stacktrace',
      confidence: 0.85,
      reason: `检测到 ${stackHits} 行栈帧`,
    };
  }

  // ---- Log ----
  const logHits = nonEmpty.filter(
    (l) => LOG_LINE_RE.test(l) || LOG_TS_RE.test(l),
  ).length;
  if (nonEmpty.length >= 3 && logHits / nonEmpty.length > 0.5) {
    return {
      kind: 'log',
      confidence: Math.min(0.95, 0.5 + logHits / nonEmpty.length / 2),
      reason: `${logHits}/${nonEmpty.length} 行具备日志特征`,
    };
  }

  // ---- CSV ----
  if (nonEmpty.length >= 3 && CSV_RE.test(nonEmpty[0]) && CSV_RE.test(nonEmpty[1])) {
    return { kind: 'csv', confidence: 0.7, reason: '逗号分隔且列数稳定' };
  }

  // ---- HTTP ----
  if (HTTP_RE.test(head) && nonEmpty.length <= 40) {
    return { kind: 'http', confidence: 0.6, reason: '包含 HTTP 状态行' };
  }

  // ---- Code ----
  const codeHits = CODE_HINTS.filter((re) => re.test(head)).length;
  if (codeHits >= 1) {
    return {
      kind: 'code',
      confidence: Math.min(0.9, 0.45 + codeHits * 0.18),
      reason: `命中 ${codeHits} 类代码特征`,
    };
  }

  // ---- 外部线索兜底 ----
  const hint = (opts.hint ?? '').toLowerCase();
  if (/\.(json|jsonl)$/.test(hint)) return { kind: 'json', confidence: 0.5, reason: '文件名后缀提示' };
  if (/\.(log|out|txt)$/.test(hint)) return { kind: 'log', confidence: 0.4, reason: '文件名后缀提示' };
  if (/\.(diff|patch)$/.test(hint)) return { kind: 'diff', confidence: 0.5, reason: '文件名后缀提示' };
  if (/\.(js|ts|tsx|jsx|py|go|rs|java|rb|c|cpp|h|php|sh|sql)$/.test(hint)) {
    return { kind: 'code', confidence: 0.5, reason: '文件名后缀提示' };
  }

  return { kind: 'text', confidence: 0.3, reason: '未命中特定特征，按纯文本处理' };
}

export { LOG_LINE_RE, LOG_TS_RE, DIFF_HUNK_RE, STACK_FRAME_RE };
