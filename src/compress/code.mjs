/**
 * 代码压缩 —— 保留"骨架"，丢弃"实现"。
 *
 * Agent 读代码通常先要回答：有哪些类/函数？签名是什么？在哪个文件？
 * 完整函数体可以按需回源，用摘要替代能省下绝大部分 token。
 */

import { countTokens, truncateToTokens } from '../tokens.mjs';

const SIGNATURE_PATTERNS = [
  // JS / TS
  { lang: 'ts', re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/ },
  { lang: 'js', re: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
  // Python
  { lang: 'py', re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/ },
  { lang: 'py', re: /^\s*class\s+([A-Za-z_]\w*)/ },
  // Go
  { lang: 'go', re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/ },
  { lang: 'go', re: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/ },
  // Rust
  { lang: 'rs', re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/ },
  { lang: 'rs', re: /^\s*(?:pub\s+)?(?:struct|enum|trait|impl)\s+([A-Za-z_]\w*)/ },
  // Java / C#
  { lang: 'jvm', re: /^\s*(?:public|private|protected|static|final|abstract|\s)*\s*(?:class|interface|enum)\s+([A-Za-z_]\w*)/ },
  // C / C++
  { lang: 'c', re: /^\s*(?:static\s+|extern\s+|inline\s+)?(?:struct|class|enum|union)\s+([A-Za-z_]\w*)/ },
  // Ruby
  { lang: 'rb', re: /^\s*def\s+([A-Za-z_]\w*[?!=]?)/ },
];

const IMPORT_RE = /^\s*(?:import|from|#include|require|use|using)\b/;

/**
 * @typedef {object} CodeSummary
 * @property {string} text
 * @property {number} tokens
 * @property {object} stats
 */

/**
 * @param {string} text
 * @param {{maxTokens?: number, maxSymbols?: number, hint?: string}} [opts]
 * @returns {CodeSummary}
 */
export function summarizeCode(text, opts = {}) {
  const maxTokens = opts.maxTokens ?? 400;
  const maxSymbols = opts.maxSymbols ?? 60;

  const lines = text.split('\n');
  const nonEmpty = lines.filter((l) => l.trim() !== '');

  /** @type {Array<{line:number, name:string, kind:string, sig:string}>} */
  const symbols = [];
  /** @type {string[]} */
  const imports = [];
  let commentLines = 0;
  let blankLines = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === '') {
      blankLines += 1;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) {
      commentLines += 1;
    }
    if (IMPORT_RE.test(line)) {
      if (imports.length < 20) imports.push(trimmed.slice(0, 140));
      continue;
    }
    for (const p of SIGNATURE_PATTERNS) {
      const m = line.match(p.re);
      if (m && m[1]) {
        symbols.push({
          line: i + 1,
          name: m[1],
          kind: guessKind(m[1], p.lang),
          sig: trimmed.slice(0, 160),
        });
        break;
      }
    }
  }

  /** @type {string[]} */
  const out = [];
  out.push(`[code] ${lines.length} 行（${text.length} 字符），空行 ${blankLines}，注释行 ${commentLines}`);

  if (imports.length > 0) {
    out.push(`imports (${imports.length}${imports.length >= 20 ? '+' : ''}):`);
    for (const im of imports.slice(0, 12)) out.push(`  ${im}`);
  }

  out.push(`符号 (${symbols.length}${symbols.length > maxSymbols ? `，显示前 ${maxSymbols}` : ''}):`);
  for (const s of symbols.slice(0, maxSymbols)) {
    out.push(`  L${s.line} ${s.kind} ${s.name}  ${s.sig}`);
  }
  if (symbols.length > maxSymbols) {
    out.push(`  … 另有 ${symbols.length - maxSymbols} 个符号（用 ctxguard_search 按符号名回源）`);
  }

  let body = out.join('\n');
  let truncated = false;
  if (countTokens(body) > maxTokens) {
    const t = truncateToTokens(body, maxTokens, {
      marker: '\n… [ctxguard] 代码摘要已截断\n',
    });
    body = t.text;
    truncated = true;
  }

  return {
    text: body,
    tokens: countTokens(body),
    stats: {
      lines: lines.length,
      blankLines,
      commentLines,
      imports: imports.length,
      symbols: symbols.length,
      truncated,
    },
  };
}

function guessKind(name, lang) {
  const n = name.toLowerCase();
  if (/^(test|spec|it|describe)/.test(n)) return 'test';
  if (/^(get|set|is|has|to|from|parse|format|render|make|create|build|handle|on)/.test(n)) return 'fn';
  if (/^[A-Z]/.test(name)) return 'type';
  return 'fn';
}
