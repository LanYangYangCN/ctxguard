/**
 * JSON 结构化摘要 —— 把一棵 JSON 树压成"骨架 + 样本"。
 *
 * 核心思想：Agent 真正需要的是**结构**（有哪些字段、什么类型、有多少条），
 * 而不是海量重复的同构记录。保留 schema + 少量样本，即可让 Agent 判断
 * "这个字段在哪、怎么过滤"，再决定是否回源拉全文。
 */

import { countTokens, truncateToTokens } from '../tokens.mjs';

/**
 * @typedef {object} JsonSummary
 * @property {string} text     摘要正文
 * @property {number} tokens   摘要 token 数
 * @property {object} stats    结构统计
 */

/**
 * 生成 JSON 摘要。
 *
 * @param {string} text 原始 JSON 文本
 * @param {{maxTokens?: number, maxDepth?: number, sampleSize?: number}} [opts]
 * @returns {JsonSummary}
 */
export function summarizeJson(text, opts = {}) {
  const maxTokens = opts.maxTokens ?? 400;
  const maxDepth = opts.maxDepth ?? 4;
  const sampleSize = opts.sampleSize ?? 3;

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 不是合法 JSON，退化为纯文本处理
    const t = truncateToTokens(text, maxTokens, {
      marker: '\n… [ctxguard] JSON 解析失败且已按长度截断\n',
    });
    return { text: t.text, tokens: t.tokens, stats: { parseError: true } };
  }

  const stats = {
    rootType: Array.isArray(parsed) ? 'array' : typeof parsed,
    totalKeys: 0,
    maxArrayLen: 0,
    fieldTypes: new Map(),
  };

  /** @type {string[]} */
  const lines = [];

  if (Array.isArray(parsed)) {
    lines.push(`[array] 共 ${parsed.length} 个元素`);
    stats.maxArrayLen = parsed.length;
    if (parsed.length > 0) {
      lines.push('  元素类型分布:');
      const typeDist = new Map();
      for (const el of parsed) {
        const t = typeOf(el);
        typeDist.set(t, (typeDist.get(t) ?? 0) + 1);
      }
      for (const [t, c] of [...typeDist].sort((a, b) => b[1] - a[1])) {
        lines.push(`    ${t}: ${c} (${pct(c, parsed.length)})`);
      }
      // 若为同构对象数组，给出统一 schema
      const objects = parsed.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
      if (objects.length >= Math.max(2, parsed.length * 0.8)) {
        const schema = commonSchema(objects);
        lines.push('  统一字段 schema:');
        for (const [k, v] of schema) {
          lines.push(`    ${k}: ${v}`);
          stats.fieldTypes.set(k, v);
        }
      }
      lines.push(`  前 ${Math.min(sampleSize, parsed.length)} 个元素样本:`);
      for (const el of parsed.slice(0, sampleSize)) {
        lines.push(`    ${compactSample(el, 220)}`);
      }
      if (parsed.length > sampleSize) {
        lines.push(`    … 另有 ${parsed.length - sampleSize} 条未展开（用 ctxguard_search 回源）`);
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    const keys = Object.keys(parsed);
    stats.totalKeys = keys.length;
    lines.push(`[object] ${keys.length} 个顶层字段`);
    for (const key of keys) {
      const val = parsed[key];
      const desc = describeValue(val, 0, maxDepth, sampleSize, stats);
      lines.push(`  ${key}: ${desc}`);
    }
  } else {
    lines.push(`[${typeof parsed}] ${String(parsed).slice(0, 400)}`);
  }

  let body = lines.join('\n');
  let truncated = false;
  if (countTokens(body) > maxTokens) {
    const t = truncateToTokens(body, maxTokens, {
      marker: '\n… [ctxguard] 摘要已截断\n',
    });
    body = t.text;
    truncated = true;
  }

  return {
    text: body,
    tokens: countTokens(body),
    stats: {
      rootType: stats.rootType,
      totalKeys: stats.totalKeys,
      maxArrayLen: stats.maxArrayLen,
      fieldTypes: Object.fromEntries(stats.fieldTypes),
      truncated,
    },
  };
}

/**
 * 描述一个值（递归，带深度上限）。
 */
function describeValue(val, depth, maxDepth, sampleSize, stats) {
  if (val === null) return 'null';
  if (Array.isArray(val)) {
    stats.maxArrayLen = Math.max(stats.maxArrayLen, val.length);
    const typeDist = new Map();
    for (const el of val) {
      const t = typeOf(el);
      typeDist.set(t, (typeDist.get(t) ?? 0) + 1);
    }
    const dist = [...typeDist]
      .sort((a, b) => b[1] - a[1])
      .map(([t, c]) => `${t}×${c}`)
      .join(',');
    if (depth >= maxDepth) {
      return `array(${val.length}) [${dist}] …`;
    }
    const objects = val.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
    if (objects.length >= Math.max(2, val.length * 0.8)) {
      const schema = commonSchema(objects);
      for (const [k, v] of schema) stats.fieldTypes.set(k, v);
      const schemaStr = schema.map(([k, v]) => `${k}:${v}`).join(', ');
      const sample = val.length > 0 ? `  样本=${compactSample(val[0], 160)}` : '';
      return `array(${val.length}) [${dist}] {${schemaStr}}${sample}`;
    }
    const preview = val
      .slice(0, sampleSize)
      .map((x) => compactSample(x, 60))
      .join(', ');
    const more = val.length > sampleSize ? `, …+${val.length - sampleSize}` : '';
    return `array(${val.length}) [${dist}] [${preview}${more}]`;
  }
  if (val && typeof val === 'object') {
    const keys = Object.keys(val);
    stats.totalKeys += keys.length;
    if (depth >= maxDepth) {
      return `object(${keys.length} 字段) {${keys.slice(0, 8).join(', ')}}`;
    }
    const inner = keys
      .slice(0, 12)
      .map((k) => `${k}=${compactSample(val[k], 40)}`)
      .join(', ');
    const more = keys.length > 12 ? `, …+${keys.length - 12}` : '';
    return `object {${inner}${more}}`;
  }
  const t = typeof val;
  if (t === 'string') {
    const s = val.length > 90 ? `${val.slice(0, 90)}…` : val;
    return `string(${val.length}) "${s}"`;
  }
  return `${t} ${String(val)}`;
}

/**
 * 从一组对象里提取公共字段 schema（同构性检测）。
 * @param {object[]} objects
 * @returns {Array<[string, string]>}
 */
export function commonSchema(objects) {
  /** @type {Map<string, {count:number, types:Set<string>}>} */
  const field = new Map();
  for (const o of objects) {
    for (const [k, v] of Object.entries(o)) {
      if (!field.has(k)) field.set(k, { count: 0, types: new Set() });
      const rec = field.get(k);
      rec.count += 1;
      rec.types.add(typeOf(v));
    }
  }
  const out = [];
  for (const [k, rec] of field) {
    const coverage = rec.count / Math.max(1, objects.length);
    const types = [...rec.types].sort().join('|');
    const cov = coverage >= 0.999 ? '' : ` (${pct(rec.count, objects.length)} 覆盖)`;
    out.push([k, `${types}${cov}`]);
  }
  return out;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function compactSample(v, maxLen) {
  let s;
  try {
    s = typeof v === 'string' ? v : JSON.stringify(v);
  } catch {
    s = String(v);
  }
  if (s === undefined) s = 'undefined';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function pct(a, b) {
  if (!b) return '0%';
  return `${((a / b) * 100).toFixed(0)}%`;
}
