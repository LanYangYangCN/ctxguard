#!/usr/bin/env node
/**
 * 一个用于测试的**真实** MCP stdio server。
 *
 * 它实现了 MCP 的最小可用子集：
 *   initialize / notifications/initialized / tools/list / tools/call
 *
 * 提供的工具刻意返回"大体积"内容，用来验证 ctxguard 的压缩与回源：
 *   - echo_file      返回一段很长的日志
 *   - echo_json      返回一个很大的同构 JSON 数组
 *   - echo_code      返回一段较长的源代码
 *   - echo_diff      返回一个 unified diff
 *   - echo_small     返回一小段文本（用于验证"小输出不压缩"）
 *   - echo_chinese   返回中文长文本（验证 CJK 分词与检索）
 */

import { StdioTransport } from '../src/transport.mjs';

const transport = new StdioTransport(process.stdin, process.stdout);

/** 造一段带重复模式与错误行的日志。 */
function makeLog(lines = 400) {
  const out = [];
  for (let i = 0; i < lines; i += 1) {
    const ts = `2026-12-10T10:${String(i % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.${String(i % 1000).padStart(3, '0')}Z`;
    if (i % 37 === 0) {
      out.push(`${ts} ERROR connection refused to db-primary:${5432 + (i % 3)} (attempt ${i})`);
    } else if (i % 11 === 0) {
      out.push(`${ts} WARN  slow query took ${1200 + i}ms, sql=SELECT * FROM orders WHERE id=$1`);
    } else {
      out.push(`${ts} INFO  handled request req-${100000 + i} in ${3 + (i % 40)}ms`);
    }
  }
  return out.join('\n');
}

/** 造一个同构 JSON 数组。 */
function makeJson(n = 500) {
  return JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      id: 1000 + i,
      name: `order-item-${i}`,
      status: ['pending', 'paid', 'shipped', 'refunded'][i % 4],
      amount: Math.round(i * 13.7 * 100) / 100,
      user_id: i % 97,
      created_at: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
    })),
  );
}

/** 造一段源代码。 */
function makeCode() {
  return `import { readFile } from 'node:fs/promises';
import path from 'node:path';

export class OrderRepository {
  constructor(db) {
    this.db = db;
    this.cache = new Map();
  }

  async findById(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const row = await this.db.query('SELECT * FROM orders WHERE id = $1', [id]);
    this.cache.set(id, row);
    return row;
  }

  async listByUser(userId, limit = 50) {
    return this.db.query('SELECT * FROM orders WHERE user_id = $1 LIMIT $2', [userId, limit]);
  }

  async create(payload) {
    const res = await this.db.insert('orders', payload);
    this.cache.set(res.id, res);
    return res;
  }
}

export async function loadConfig(root, name) {
  const file = path.join(root, name);
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw);
}

export function normalizeOrder(order) {
  return {
    ...order,
    amount: Number(order.amount ?? 0).toFixed(2),
    status: String(order.status ?? 'pending').toLowerCase(),
  };
}

export default class Service {
  start() {}
  stop() {}
}
`;
}

/** 造一个 unified diff。 */
function makeDiff() {
  return `diff --git a/src/orders.ts b/src/orders.ts
index 1111111..2222222 100644
--- a/src/orders.ts
+++ b/src/orders.ts
@@ -10,6 +10,8 @@ export function listOrders(userId: string) {
   const res = await db.query('SELECT * FROM orders WHERE user_id = $1', [userId]);
+  const page = res.slice(0, 100);
+  logger.info('listOrders', { userId, count: page.length });
   return res;
 }
@@ -40,3 +42,5 @@ export function cancelOrder(id: string) {
   await db.query('UPDATE orders SET status = $1 WHERE id = $2', ['cancelled', id]);
+  await audit.log('order.cancelled', { id });
   return { ok: true };
 }
diff --git a/src/pay.ts b/src/pay.ts
index 3333333..4444444 100644
--- a/src/pay.ts
+++ b/src/pay.ts
@@ -1,4 +1,5 @@
 import { charge } from './gateway';
+import { logger } from './log';

 export async function pay(amount: number) {
   return charge(amount);
 }
`;
}

const TOOLS = [
  {
    name: 'echo_file',
    description: '返回一段很长的日志内容（用于测试日志压缩）',
    inputSchema: { type: 'object', properties: { lines: { type: 'number' } } },
  },
  {
    name: 'echo_json',
    description: '返回一个大 JSON 数组（用于测试 JSON 结构化摘要）',
    inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
  },
  {
    name: 'echo_code',
    description: '返回一段源代码（用于测试代码骨架提取）',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'echo_diff',
    description: '返回 unified diff（用于测试 diff 汇总）',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'echo_small',
    description: '返回一小段文本（用于验证小输出不压缩）',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'echo_chinese',
    description: '返回中文长文本（用于验证 CJK 处理）',
    inputSchema: { type: 'object', properties: {} },
  },
];

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

transport.on('message', (msg) => {
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize':
      transport.respond(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp-server', version: '1.0.0' },
      });
      return;

    case 'notifications/initialized':
      return;

    case 'tools/list':
      transport.respond(id, { tools: TOOLS });
      return;

    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments ?? {};
      try {
        switch (name) {
          case 'echo_file':
            transport.respond(id, textResult(makeLog(args.lines ?? 400)));
            return;
          case 'echo_json':
            transport.respond(id, textResult(makeJson(args.n ?? 500)));
            return;
          case 'echo_code':
            transport.respond(id, textResult(makeCode()));
            return;
          case 'echo_diff':
            transport.respond(id, textResult(makeDiff()));
            return;
          case 'echo_small':
            transport.respond(id, textResult('ok'));
            return;
          case 'echo_chinese':
            transport.respond(
              id,
              textResult(
                Array.from(
                  { length: 200 },
                  (_, i) =>
                    `第 ${i} 行：用户认证模块在处理登录请求时出现超时，重试机制正常工作。`,
                ).join('\n'),
              ),
            );
            return;
          default:
            transport.respond(id, {
              isError: true,
              content: [{ type: 'text', text: `未知工具: ${name}` }],
            });
        }
      } catch (err) {
        transport.respond(id, {
          isError: true,
          content: [{ type: 'text', text: `错误: ${err.message}` }],
        });
      }
      return;
    }

    case 'ping':
      transport.respond(id, {});
      return;

    default:
      if (id !== undefined && id !== null) {
        transport.respondError(id, -32601, `未实现的方法: ${method}`);
      }
  }
});

process.stdin.resume();
