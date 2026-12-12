/**
 * ctxguard 命令行入口。
 *
 * 子命令：
 *   serve     以 MCP stdio server 身份运行，代理上游 MCP server（主功能）
 *   compress  对一段输入做压缩演示（离线，管道友好）
 *   search    在已有数据库里检索
 *   stats     查看数据库统计
 *   classify  只做类型识别
 */

import { readFileSync } from 'node:fs';
import { McpProxy, SEARCH_TOOL, STATS_TOOL } from './proxy.mjs';
import { ContextStore } from './store.mjs';
import { compress } from './compress/index.mjs';
import { classify } from './classify.mjs';
import { countTokens } from './tokens.mjs';

const VERSION = '0.2.0';

/**
 * 极简参数解析：--key value / --key=value / --flag
 */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          out[key] = next;
          i += 1;
        } else {
          out[key] = true;
        }
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function usage() {
  return `ctxguard v${VERSION} — MCP 上下文防火墙

用法：
  ctxguard serve --command <cmd> [--args "<json array>"] [选项]
  ctxguard compress [--file <path> | --stdin] [选项]
  ctxguard search <query> [--db <path>] [--limit N]
  ctxguard stats [--db <path>]
  ctxguard classify [--file <path> | --stdin]

serve 选项：
  --command <cmd>        上游 MCP server 可执行命令（必填）
  --args "<json>"        上游参数，JSON 数组，默认 []
  --db <path>            SQLite 路径，默认 :memory:
  --threshold <n>        压缩阈值（原始 token 数），默认 1200
  --max-tokens <n>       摘要目标 token 上限，默认 400
  --verbose              输出运行日志到 stderr

compress 选项：
  --threshold <n>        压缩阈值，默认 1200
  --max-tokens <n>       摘要目标上限，默认 400
  --hint <text>          类型识别线索（如文件名）

示例：
  ctxguard serve --command npx --args '["-y","@modelcontextprotocol/server-filesystem","/tmp"]'
  cat big.log | ctxguard compress
  ctxguard search "connection refused" --db ./ctxguard.sqlite
`;
}

async function readInput(args) {
  if (args.file) {
    return readFileSync(args.file, 'utf8');
  }
  if (args.stdin || !process.stdin.isTTY) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  }
  return '';
}

/**
 * CLI 入口。可被 bin/ 脚本调用，也可被测试直接 import。
 * @param {string[]} [argv] 默认 process.argv.slice(2)
 */
export async function runCli(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  switch (cmd) {
    case 'serve':
      return await cmdServe(args);
    case 'compress':
      return await cmdCompress(args);
    case 'search':
      return await cmdSearch(args);
    case 'stats':
      return await cmdStats(args);
    case 'classify':
      return await cmdClassify(args);
    case 'version':
    case '--version':
      console.log(VERSION);
      return;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(usage());
      return;
    default:
      console.error(`未知子命令: ${cmd}\n`);
      console.error(usage());
      process.exitCode = 1;
  }
}

export { parseArgs, usage };

async function cmdServe(args) {
  if (!args.command) {
    console.error('错误：serve 需要 --command 指定上游 MCP server');
    process.exitCode = 1;
    return;
  }
  let cmdArgs = [];
  if (args.args) {
    try {
      cmdArgs = JSON.parse(args.args);
    } catch (err) {
      console.error(`--args 必须是 JSON 数组: ${err.message}`);
      process.exitCode = 1;
      return;
    }
  }

  const proxy = new McpProxy({
    command: args.command,
    args: cmdArgs,
    dbPath: args.db ?? ':memory:',
    thresholdTokens: Number(args.threshold ?? 1200),
    maxTokens: Number(args['max-tokens'] ?? 400),
    onLog: args.verbose ? (m) => process.stderr.write(`[ctxguard] ${m}\n`) : () => {},
  });

  const shutdown = () => {
    proxy.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await proxy.startUpstream();
  // 保持进程存活（stdio 未关闭时不退出）
  process.stdin.resume();
}

async function cmdCompress(args) {
  const text = await readInput(args);
  if (!text.trim()) {
    console.error('没有输入内容（用 --file <path> 或管道输入）');
    process.exitCode = 1;
    return;
  }
  const res = compress(text, {
    thresholdTokens: Number(args.threshold ?? 1200),
    maxTokens: Number(args['max-tokens'] ?? 400),
    hint: args.hint,
  });
  console.log(res.text);
  if (args.verbose) {
    process.stderr.write(
      `\n[ctxguard] kind=${res.kind} raw=${res.rawTokens} out=${res.outTokens} saved=${res.savedTokens}\n`,
    );
  }
}

async function cmdSearch(args) {
  const query = args._[0];
  if (!query) {
    console.error('用法: ctxguard search <query> [--db <path>]');
    process.exitCode = 1;
    return;
  }
  const store = new ContextStore(args.db ?? ':memory:');
  const hits = store.search(query, { limit: Number(args.limit ?? 5) });
  if (hits.length === 0) {
    console.log(`未命中 "${query}"`);
  } else {
    for (const h of hits) {
      console.log(`--- chunk#${h.chunkId} doc#${h.docId} ${h.source}`);
      console.log(h.snippet);
      console.log();
    }
  }
  store.close();
}

async function cmdStats(args) {
  const store = new ContextStore(args.db ?? ':memory:');
  const s = store.stats();
  console.log(
    JSON.stringify(
      {
        documents: s.documents,
        chunks: s.chunks,
        rawTokens: s.rawTokens,
        outTokens: s.outTokens,
        savedTokens: s.savedTokens,
        savingRate: `${s.savingRate.toFixed(1)}%`,
        rawBytes: s.rawBytes,
        byKind: s.byKind,
        bySource: s.bySource,
      },
      null,
      2,
    ),
  );
  store.close();
}

async function cmdClassify(args) {
  const text = await readInput(args);
  const cls = classify(text, { hint: args.hint });
  console.log(
    JSON.stringify(
      {
        kind: cls.kind,
        confidence: Number(cls.confidence.toFixed(2)),
        reason: cls.reason,
        tokens: countTokens(text),
        bytes: Buffer.byteLength(text, 'utf8'),
      },
      null,
      2,
    ),
  );
}
