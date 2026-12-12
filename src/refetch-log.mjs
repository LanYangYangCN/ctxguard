/**
 * 回源日志 —— 会话事件的 JSONL 落盘与读取。
 *
 * 为什么用文件而不是内存：归因要跨"投递"和"回源"两类事件，而它们可能
 * 发生在不同的进程生命周期里（Agent 重连、代理重启）。把事件落到一个
 * append-only 的 JSONL，分析就可以完全离线做，也让 demo / 测试不依赖
 * 长驻进程。
 *
 * 两条纪律：
 *  1. **写入失败绝不抛错**。日志是旁路观测，不能因为它把工具调用搞挂。
 *  2. **坏行计数而不是丢弃**。坏行意味着证据不完整，必须让下游知道
 *     （`analyzeRefetch` 会因此把结论降级），而不是静默跳过。
 *
 * 纯叶子模块：零内部 import。
 */

import { appendFileSync, readFileSync, existsSync } from 'node:fs';

/** 事件格式版本，写进每条事件。 */
export const LOG_VERSION = 1;

/**
 * 创建一个日志写入器。
 * @param {string} path
 * @returns {{path: string, append: (ev: object) => boolean, broken: () => boolean}}
 */
export function createRefetchLog(path) {
  let broken = false;
  return {
    path,
    append(ev) {
      if (broken) return false;
      try {
        const line = JSON.stringify({ v: LOG_VERSION, ...ev });
        appendFileSync(path, `${line}\n`, 'utf8');
        return true;
      } catch {
        // 磁盘满 / 权限 / 路径不存在 —— 静默降级为"不记录"
        broken = true;
        return false;
      }
    },
    broken() {
      return broken;
    },
  };
}

/**
 * 读取日志。
 *
 * @param {string} path
 * @returns {{events: object[], malformed: number, missing: boolean, lines: number}}
 */
export function readRefetchLog(path) {
  if (!path || !existsSync(path)) {
    return { events: [], malformed: 0, missing: true, lines: 0 };
  }
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return { events: [], malformed: 0, missing: true, lines: 0 };
  }

  const events = [];
  let malformed = 0;
  let lines = 0;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (t === '') continue;
    lines += 1;
    let ev;
    try {
      ev = JSON.parse(t);
    } catch {
      malformed += 1;
      continue;
    }
    if (!ev || typeof ev !== 'object' || (ev.t !== 'deliver' && ev.t !== 'search')) {
      malformed += 1;
      continue;
    }
    events.push(ev);
  }
  return { events, malformed, missing: false, lines };
}
