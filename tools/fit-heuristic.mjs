#!/usr/bin/env node
/**
 * 启发式 token 估算器的系数拟合器 —— 零外部依赖。
 *
 * 背景：src/tokenizer.mjs 的启发式估算器只在"精确词表不可用"时启用，
 * 但它原来的系数是手调的，实测最大偏差高达 +90.6%，而代码注释却写着 ±8%。
 * 与其写一个做不到的承诺，不如把系数真正拟合出来。
 *
 * 做法：
 *   1. 用**训练集**（合成语料 + 本仓库真实源码）拟合 6 个系数；
 *   2. 用**留出集**（不同随机种子的合成语料 + 文档文件）验证，避免过拟合；
 *   3. 坐标下降 + 步长收缩优化，目标是 MAPE（平均绝对百分比误差）。
 *
 * 基准是项目自带的精确 cl100k_base 分词器（src/tiktoken.mjs），
 * 不需要 Python、不需要联网、在任何能跑 Node 的机器上都能复现。
 *
 * 用法：
 *   node tools/fit-heuristic.mjs              # 打印拟合结果
 *   node tools/fit-heuristic.mjs --write      # 同时更新 src/tokenizer.mjs 的 COEFF
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countTokens } from '../src/tokens.mjs';
import { estimateTokens, COEFF } from '../src/tokenizer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** 确定性 PRNG，保证语料与拟合结果可复现。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = `the quick brown fox jumps over lazy dog model context protocol server client tool
resource prompt agent token budget compress retrieve chunk index search vector embedding pipeline
latency throughput schema migration deployment observability rollout rollback incident postmortem
function variable constant parameter argument return import export class interface method property`
  .split(/\s+/);

function makeEnglish(seed, sentences = 40) {
  const rand = mulberry32(seed);
  const out = [];
  for (let i = 0; i < sentences; i += 1) {
    const len = 6 + Math.floor(rand() * 14);
    const words = [];
    for (let j = 0; j < len; j += 1) words.push(WORDS[Math.floor(rand() * WORDS.length)]);
    const t = words.join(' ');
    out.push(t.charAt(0).toUpperCase() + t.slice(1) + '.');
  }
  return out.join(' ');
}

function makeChinese(seed, sentences = 40) {
  const rand = mulberry32(seed);
  const pool = '模型上下文协议工具资源提示词代理令牌预算压缩检索分块索引搜索向量嵌入管线延迟吞吐模式迁移部署可观测性发布回滚事故复盘函数变量常量参数返回导入导出类接口方法属性';
  const out = [];
  for (let i = 0; i < sentences; i += 1) {
    const len = 12 + Math.floor(rand() * 30);
    let s = '';
    for (let j = 0; j < len; j += 1) s += pool[Math.floor(rand() * pool.length)];
    out.push(`${s}。`);
  }
  return out.join('');
}

function makeCode(seed, funcs = 25) {
  const rand = mulberry32(seed);
  const out = [];
  for (let i = 0; i < funcs; i += 1) {
    out.push(
      `export function process${i}(input${i}, options = {}) {\n` +
        `  const { retries = ${Math.floor(rand() * 5)}, timeoutMs = ${1000 + Math.floor(rand() * 30000)} } = options;\n` +
        `  if (!input${i}) throw new TypeError('input${i} is required');\n` +
        `  return { id: 'id-${i}', value: input${i}.map((x) => x * ${rand().toFixed(3)}), retries, timeoutMs };\n` +
        `}`
    );
  }
  return out.join('\n\n');
}

function makeLog(seed, lines = 80) {
  const rand = mulberry32(seed);
  const out = [];
  for (let i = 0; i < lines; i += 1) {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const lvl = ['INFO', 'WARN', 'ERROR', 'DEBUG'][Math.floor(rand() * 4)];
    out.push(
      `${ts} ${lvl} [worker-${Math.floor(rand() * 8)}] connection established to db-primary (pool=${Math.floor(rand() * 16)}, wait=${Math.floor(rand() * 40)}ms) status=200 duration=${Math.floor(rand() * 400)}ms`
    );
  }
  return out.join('\n');
}

function makeJson(seed, records = 30) {
  const rand = mulberry32(seed);
  return JSON.stringify({
    items: Array.from({ length: records }, (_, i) => ({
      id: `item-${i}`,
      name: `Sample Record ${i}`,
      tags: ['alpha', 'beta', 'gamma'],
      score: Number((Math.sin(i * rand()) * 1000).toFixed(3)),
      active: i % 3 !== 0,
      meta: { createdAt: 1735689600000 + i * 86400000, owner: `team-${i % 5}` },
    })),
    pagination: { page: 1, size: records, total: 1280 },
  });
}

/** 纯数字串：估算器对数字段有"至少 1 个 token"的下限，纯数字是最容易失真的语料。 */
function makeNumbers(seed, count = 60) {
  const rand = mulberry32(seed);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(String(Math.floor(rand() * 1e9)));
  }
  return out.join(' ');
}

/** 训练集：合成语料（种子固定）+ 仓库真实源码 */
function buildTrain() {
  const set = [
    ['english', makeEnglish(1)],
    ['chinese', makeChinese(1)],
    ['code', makeCode(1)],
    ['log', makeLog(1)],
    ['json', makeJson(1)],
    ['numbers', makeNumbers(1)],
  ];
  for (const rel of ['src/proxy.mjs', 'src/store.mjs', 'src/compress/code.mjs', 'src/tiktoken.mjs']) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) set.push([`repo:${rel}`, fs.readFileSync(p, 'utf8')]);
  }
  return set;
}

/** 留出集：不同种子的合成语料 + 仓库文档 */
function buildHoldout() {
  const set = [
    ['english', makeEnglish(999)],
    ['chinese', makeChinese(999)],
    ['code', makeCode(999)],
    ['log', makeLog(999)],
    ['json', makeJson(999)],
    ['numbers', makeNumbers(999)],
  ];
  for (const rel of ['README.md', 'LICENSE', 'docs/tokenizer-calibration.json']) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) set.push([`repo:${rel}`, fs.readFileSync(p, 'utf8')]);
  }
  return set;
}

function exactTokens(text) {
  return countTokens(text, { mode: 'exact' });
}

/** 用给定系数估算：复用 estimateTokens，通过 coeff 参数注入。 */
function estimateWith(text, coeff) {
  return estimateTokens(text, { coeff });
}

function mape(samples, coeff) {
  let sum = 0;
  for (const { text, real } of samples) {
    const est = estimateWith(text, coeff);
    sum += Math.abs(((est - real) / real) * 100);
  }
  return sum / samples.length;
}

const PARAM_KEYS = ['cjk', 'latinPerChar', 'digitPerChar', 'punctPerChar', 'newline', 'spaceRun'];

/**
 * 拟合前的手调系数 —— 作为"优化前"的基准固定下来。
 * 这样无论脚本跑多少次，"优化前后对比"始终是同一组数字。
 */
const BASELINE = {
  cjk: 0.72,
  latinPerChar: 0.29,
  digitPerChar: 0.36,
  punctPerChar: 0.45,
  newline: 0.12,
  spaceRun: 0.1,
};

function main() {
  const trainRaw = buildTrain();
  const holdRaw = buildHoldout();

  const train = trainRaw.map(([name, text]) => ({ name, text, real: exactTokens(text) }));
  const hold = holdRaw.map(([name, text]) => ({ name, text, real: exactTokens(text) }));

  const before = { ...BASELINE };
  const beforeTrain = mape(train, before);
  const beforeHold = mape(hold, before);

  console.log('拟合前（手调系数）：');
  console.log(`  训练集 MAPE ${beforeTrain.toFixed(2)}%   留出集 MAPE ${beforeHold.toFixed(2)}%\n`);

  // 坐标下降：每个参数轮流用网格搜索找最优，再逐步收缩步长
  let current = { ...BASELINE };
  let best = mape(train, current);

  // 以当前值为中心的相对网格 —— 必须允许双向移动，
  // 否则像 cjk 这种"当前值已经超出绝对网格范围"的参数只能单向漂移。
  const gridFor = (key, base) => {
    const vals = [];
    const span = 0.8; // ±80%
    const steps = 32;
    for (let i = -steps; i <= steps; i += 1) {
      const factor = 1 + (i / steps) * span;
      vals.push(Number((base * factor).toFixed(4)));
    }
    return vals;
  };

  for (let round = 0; round < 6; round += 1) {
    const shrink = 0.75 ** round;
    let improved = false;
    for (const key of PARAM_KEYS) {
      const base = current[key];
      for (const v of gridFor(key, base)) {
        const delta = v - base;
        const scaled = base + delta * shrink;
        if (scaled <= 0.001) continue;
        const trial = { ...current, [key]: Number(scaled.toFixed(4)) };
        const score = mape(train, trial);
        if (score < best - 1e-9) {
          best = score;
          current = trial;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  const afterTrain = mape(train, current);
  const afterHold = mape(hold, current);

  console.log('拟合后：');
  console.log(`  训练集 MAPE ${afterTrain.toFixed(2)}%   留出集 MAPE ${afterHold.toFixed(2)}%`);
  console.log(`  训练集改善 ${(beforeTrain - afterTrain).toFixed(2)} 个百分点\n`);

  console.log('系数变化：');
  for (const key of PARAM_KEYS) {
    const b = before[key];
    const a = current[key];
    const arrow = a > b ? '↑' : a < b ? '↓' : '=';
    console.log(`  ${key.padEnd(14)} ${String(b).padEnd(8)} → ${String(a).padEnd(8)} ${arrow}`);
  }

  console.log('\n逐语料误差（留出集）：');
  for (const s of hold) {
    const est = estimateWith(s.text, current);
    const err = ((est - s.real) / s.real) * 100;
    console.log(
      `  ${s.name.padEnd(28)} 真实 ${String(s.real).padStart(6)}  估算 ${String(est).padStart(6)}  ${`${err >= 0 ? '+' : ''}${err.toFixed(1)}%`.padStart(8)}`
    );
  }

  const payload = {
    coeff: current,
    trainMape: Number(afterTrain.toFixed(2)),
    holdoutMape: Number(afterHold.toFixed(2)),
    before: { coeff: before, trainMape: Number(beforeTrain.toFixed(2)), holdoutMape: Number(beforeHold.toFixed(2)) },
  };
  fs.writeFileSync(path.join(ROOT, 'docs', 'heuristic-fit.json'), `${JSON.stringify(payload, null, 2)}\n`);

  if (process.argv.includes('--write')) {
    const src = path.join(ROOT, 'src', 'tokenizer.mjs');
    let text = fs.readFileSync(src, 'utf8');
    for (const key of PARAM_KEYS) {
      // 注释是单行的，允许其中出现 '*'（例如 ceil(len * latinPerChar)）
      const re = new RegExp(`(\\n  /\\*\\*[^\\n]*\\*/\\n  ${key}: )[0-9.]+(,)`, 'm');
      if (!re.test(text)) {
        console.warn(`  警告：未能在 src/tokenizer.mjs 中定位 ${key}`);
        continue;
      }
      text = text.replace(re, `$1${current[key]}$2`);
    }
    fs.writeFileSync(src, text);
    console.log(`\n已更新 src/tokenizer.mjs 的 COEFF`);
  } else {
    console.log('\n（加 --write 才会写入 src/tokenizer.mjs）');
  }
}

main();
