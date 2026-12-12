/**
 * MCP 代理 —— ctxguard 的核心。
 *
 * 工作方式（无需在 Agent 侧安装任何插件）：
 *   Agent  ──stdio/JSON-RPC──▶  ctxguard  ──stdio/JSON-RPC──▶  上游 MCP Server
 *                                     │
 *                                     ├─ 拦截 tools/call 的返回内容
 *                                     ├─ 超阈值则按类型压缩后返回
 *                                     ├─ 原文分块存入 SQLite FTS5
 *                                     └─ 额外注册 ctxguard_search 工具供回源
 *
 * 关键设计：
 *  1. **协议层拦截**：对 Agent 完全透明，无需改造 Agent；
 *  2. **只改 tools/call**：其余方法（tools/list、resources/*、prompts/*）透传；
 *  3. **原文不丢**：压缩只是"投递策略"，全文始终在库里，可精确回源；
 *  4. **失败安全**：任何异常都回退到原始内容，绝不阻断工具调用。
 */

import { StdioTransport, isRequest, isNotification, isResponse, JsonRpcError } from './transport.mjs';
import { ContextStore } from './store.mjs';
import { compress } from './compress/index.mjs';
import { chunkText } from './chunk.mjs';
import { countTokens } from './tokens.mjs';
import { buildCoverage, coverageMode, COVERAGE_MODES } from './coverage.mjs';
import { createRefetchLog } from './refetch-log.mjs';
import { matchLineNumbers } from './refetch.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

/** ctxguard 注入的工具名。 */
export const SEARCH_TOOL = 'ctxguard_search';
export const STATS_TOOL = 'ctxguard_stats';

/**
 * @typedef {object} ProxyOptions
 * @property {import('node:stream').Readable} [input]
 * @property {import('node:stream').Writable} [output]
 * @property {string} [command]  上游 MCP server 命令
 * @property {string[]} [args]
 * @property {object} [env]
 * @property {string} [cwd]
 * @property {string} [dbPath]  SQLite 路径
 * @property {number} [thresholdTokens] 小于该 token 数不压缩
 * @property {number} [maxTokens] 摘要目标 token 上限
 * @property {boolean} [statsEnabled]
 * @property {string} [refetchLog] 回源日志 JSONL 路径（不传则不记录，零开销）
 * @property {string} [sessionId]  会话标识，默认随机 8 字节十六进制
 * @property {(msg:object)=>void} [onLog]
 */

export class McpProxy extends StdioTransport {
  /**
   * @param {ProxyOptions} opts
   */
  constructor(opts = {}) {
    const input = opts.input ?? process.stdin;
    const output = opts.output ?? process.stdout;
    super(input, output);

    this.opts = opts;
    this.thresholdTokens = opts.thresholdTokens ?? 1200;
    this.maxTokens = opts.maxTokens ?? 400;
    this.store = new ContextStore(opts.dbPath ?? ':memory:');
    this.onLog = opts.onLog ?? (() => {});
    this.sessionId = opts.sessionId ?? randomBytes(8).toString('hex');
    this.refetchLog = opts.refetchLog ? createRefetchLog(opts.refetchLog) : null;

    /** 上游 server 的传输 */
    this.upstream = null;
    /** 待处理的上游请求 id → resolver */
    this.pendingUpstream = new Map();
    /** 客户端请求 id → resolver */
    this.pendingClient = new Map();
    this.nextId = 1;

    /** 统计 */
    this.stats = {
      calls: 0,
      compressed: 0,
      rawTokens: 0,
      outTokens: 0,
      savedTokens: 0,
    };

    this.on('message', (msg) => this.#dispatch(msg));
  }

  /**
   * 启动上游 MCP server。
   * @returns {Promise<void>}
   */
  async startUpstream() {
    const { command, args = [], env, cwd } = this.opts;
    if (!command) {
      throw new Error('未指定上游 MCP server 命令（--command）');
    }
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(env ?? {}) },
      cwd: cwd ?? process.cwd(),
    });

    this.upstream = new StdioTransport(child.stdout, child.stdin);
    this.upstream.on('message', (msg) => this.#onUpstreamMessage(msg));
    this.upstream.on('error', (err) => this.onLog(`上游传输错误: ${err.message}`));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => this.onLog(`[upstream stderr] ${d.toString().trimEnd()}`));
    child.on('exit', (code) => this.onLog(`上游 server 退出，code=${code}`));

    // 初始化握手
    await this.upstreamRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ctxguard', version: '0.1.0' },
    });
    this.upstream.notify('notifications/initialized', {});
    this.onLog('上游 MCP server 已就绪');
  }

  /**
   * 处理来自客户端（Agent）的消息。
   */
  #dispatch(msg) {
    if (isRequest(msg)) {
      this.#onClientRequest(msg);
    } else if (isNotification(msg)) {
      this.#onClientNotification(msg);
    } else if (isResponse(msg)) {
      const resolver = this.pendingClient.get(msg.id);
      if (resolver) {
        this.pendingClient.delete(msg.id);
        if (msg.error) resolver.reject(new Error(msg.error.message));
        else resolver.resolve(msg.result);
      }
    }
  }

  #onClientNotification(msg) {
    // 透传通知
    if (this.upstream) this.upstream.notify(msg.method, msg.params);
  }

  async #onClientRequest(msg) {
    const { id, method, params } = msg;

    switch (method) {
      case 'initialize':
        // 代理自己也是一个 MCP server，需要声明 tools 能力
        this.respond(id, {
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ctxguard', version: '0.1.0' },
        });
        return;

      case 'tools/list': {
        try {
          const result = await this.upstreamRequest('tools/list', params ?? {});
          const tools = Array.isArray(result?.tools) ? result.tools : [];
          tools.push(this.#searchToolDef(), this.#statsToolDef());
          this.respond(id, { ...result, tools });
        } catch (err) {
          this.respondError(id, JsonRpcError.InternalError, `tools/list 失败: ${err.message}`);
        }
        return;
      }

      case 'tools/call': {
        await this.#handleToolCall(id, params ?? {});
        return;
      }

      default: {
        // 其余方法透传给上游
        try {
          const result = await this.upstreamRequest(method, params);
          this.respond(id, result);
        } catch (err) {
          this.respondError(id, JsonRpcError.InternalError, `${method} 失败: ${err.message}`);
        }
      }
    }
  }

  /**
   * 处理工具调用 —— ctxguard 的拦截点。
   */
  async #handleToolCall(id, params) {
    const name = params?.name;
    const args = params?.arguments ?? {};

    // ctxguard 自带工具：本地处理，不转发上游
    if (name === SEARCH_TOOL) {
      this.respond(id, this.#doSearch(args));
      return;
    }
    if (name === STATS_TOOL) {
      this.respond(id, this.#doStats());
      return;
    }

    let result;
    try {
      result = await this.upstreamRequest('tools/call', params);
    } catch (err) {
      this.respondError(id, JsonRpcError.InternalError, `工具 ${name} 调用失败: ${err.message}`);
      return;
    }

    // 工具自身报错 → 原样返回，不压缩
    if (result?.isError) {
      this.respond(id, result);
      return;
    }

    const contents = Array.isArray(result?.content) ? result.content : [];
    const texts = contents
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text);

    if (texts.length === 0) {
      this.respond(id, result);
      return;
    }

    const fullText = texts.join('\n');
    const rawTokens = countTokens(fullText);

    this.stats.calls += 1;
    this.stats.rawTokens += rawTokens;

    // 未超阈值 → 原样返回，但仍然入库（便于后续统一检索）
    if (rawTokens <= this.thresholdTokens) {
      this.stats.outTokens += rawTokens;
      const kept = this.#persist(fullText, name, null, rawTokens, rawTokens, null);
      this.#logDeliver({
        docId: kept.docId,
        kind: 'text',
        source: `mcp:${name}`,
        compressed: false,
        rawTokens,
        outTokens: rawTokens,
        budget: 0,
      });
      this.respond(id, result);
      return;
    }

    try {
      const chunks = chunkText(fullText, { targetTokens: 220 });
      const saved = this.#persist(fullText, name, null, rawTokens, 0, chunks);

      const comp = compress(fullText, {
        thresholdTokens: this.thresholdTokens,
        maxTokens: this.maxTokens,
        toolName: name,
        source: `mcp:${name}`,
        chunkId: saved.chunkId,
      });

      this.stats.compressed += 1;
      this.stats.outTokens += comp.outTokens;
      this.stats.savedTokens += comp.savedTokens;

      this.#logDeliver({
        docId: saved.docId,
        kind: comp.kind,
        source: `mcp:${name}`,
        compressed: true,
        rawTokens: comp.rawTokens,
        outTokens: comp.outTokens,
        summaryTokens: comp.summaryTokens ?? 0,
        budget: this.maxTokens,
        rawText: fullText,
        summaryText: comp.text,
      });

      // 重建响应：保留非文本内容块，替换文本块
      const newContents = [];
      let inserted = false;
      for (const c of contents) {
        if (c?.type === 'text') {
          if (!inserted) {
            newContents.push({ type: 'text', text: comp.text });
            inserted = true;
          }
        } else {
          newContents.push(c);
        }
      }
      if (!inserted) {
        newContents.push({ type: 'text', text: comp.text });
      }

      this.respond(id, {
        ...result,
        content: newContents,
        _meta: {
          ...(result._meta ?? {}),
          ctxguard: {
            compressed: true,
            kind: comp.kind,
            rawTokens: comp.rawTokens,
            outTokens: comp.outTokens,
            savedTokens: comp.savedTokens,
            docId: saved.docId,
            chunkId: saved.chunkId,
            stats: comp.stats,
          },
        },
      });
    } catch (err) {
      // 失败安全：回退到原始结果
      this.onLog(`压缩失败，回退原文: ${err.message}`);
      this.stats.outTokens += rawTokens;
      this.respond(id, result);
    }
  }

  /**
   * 把内容写入存储。
   */
  #persist(text, toolName, kind, rawTokens, outTokens, chunks) {
    try {
      const cs = chunks ?? chunkText(text, { targetTokens: 220 });
      return this.store.save({
        source: `mcp:${toolName ?? 'unknown'}`,
        toolName,
        kind,
        text,
        chunks: cs,
        rawTokens,
        outTokens,
      });
    } catch (err) {
      this.onLog(`入库失败: ${err.message}`);
      return { docId: -1, chunkIds: [], chunkId: undefined };
    }
  }

  /**
   * 记录一次「投递」事件，附带摘要的逐字覆盖映射。
   *
   * 覆盖映射只在 `refetchLog` 开启时计算 —— 它是 O(行数 × 摘要长度) 的
   * 字符串包含检查，不该出现在默认热路径上。
   */
  #logDeliver(ev) {
    if (!this.refetchLog) return;
    const mode = ev.compressed === true ? coverageMode(ev.kind) : COVERAGE_MODES.STRUCTURAL;
    let cov = null;
    if (ev.compressed === true && mode === COVERAGE_MODES.SUBSET) {
      try {
        cov = buildCoverage(ev.rawText ?? '', ev.summaryText ?? '', { mode });
      } catch (err) {
        this.onLog(`覆盖映射失败: ${err.message}`);
      }
    }
    this.refetchLog.append({
      t: 'deliver',
      session: this.sessionId,
      docId: ev.docId,
      kind: ev.kind ?? 'text',
      source: ev.source ?? '',
      compressed: ev.compressed === true,
      mode,
      coveredRanges: cov ? cov.coveredRanges : [],
      totalLines: cov ? cov.totalLines : 0,
      evaluableLines: cov ? cov.evaluableLines : 0,
      rawTokens: ev.rawTokens ?? 0,
      outTokens: ev.outTokens ?? 0,
      summaryTokens: ev.summaryTokens ?? 0,
      budget: ev.budget ?? 0,
    });
  }

  /**
   * 记录一次「回源」事件。命中块的 token 数按**实际返回的片段**计，
   * 不按库里完整块计 —— 那才是真正进入上下文的东西。
   */
  #logSearch(query, hits) {
    if (!this.refetchLog) return;
    this.refetchLog.append({
      t: 'search',
      session: this.sessionId,
      query,
      hits: hits.map((h) => {
        // 命中行级归因需要块的完整文本（snippet 是截断窗口，会漏掉部分命中）
        let matchedLines = [];
        try {
          const chunk = this.store.getChunk(h.chunkId);
          if (chunk) {
            matchedLines = matchLineNumbers(chunk.text, chunk.startLine, query).lines;
          }
        } catch (err) {
          this.onLog(`命中行定位失败: ${err.message}`);
        }
        return {
          docId: h.docId,
          chunkId: h.chunkId,
          ord: h.ord,
          startLine: h.startLine ?? null,
          endLine: h.endLine ?? null,
          tokens: countTokens(h.snippet ?? ''),
          matchedLines,
        };
      }),
    });
  }

  /**
   * ctxguard_search：按需回源。
   */
  #doSearch(args) {
    const query = String(args?.query ?? '').trim();
    const limit = Number.isFinite(args?.limit) ? Math.min(20, Math.max(1, args.limit)) : 5;

    if (!query) {
      return {
        content: [{ type: 'text', text: '[ctxguard] 需要提供 query 参数。' }],
        isError: true,
      };
    }

    let hits;
    try {
      hits = this.store.search(query, { limit, docId: args?.docId });
    } catch (err) {
      return {
        content: [{ type: 'text', text: `[ctxguard] 检索失败: ${err.message}` }],
        isError: true,
      };
    }

    if (hits.length === 0) {
      this.#logSearch(query, hits);
      return {
        content: [
          {
            type: 'text',
            text: `[ctxguard] 未命中 "${query}"。可尝试更短的关键词（≥3 字符走全文索引，<3 字符走 LIKE 回退）。`,
          },
        ],
      };
    }

    this.#logSearch(query, hits);

    const lines = [`[ctxguard] 命中 ${hits.length} 条（query="${query}"）:`];
    for (const h of hits) {
      const loc = h.startLine ? ` L${h.startLine}-${h.endLine}` : '';
      lines.push(`--- chunk#${h.chunkId} doc#${h.docId} ${h.source}${loc}`);
      lines.push(h.snippet);
    }

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      _meta: { ctxguard: { hits: hits.length, query } },
    };
  }

  #doStats() {
    const s = this.store.stats();
    const report = {
      inSession: { ...this.stats },
      stored: {
        documents: s.documents,
        chunks: s.chunks,
        rawTokens: s.rawTokens,
        outTokens: s.outTokens,
        savedTokens: s.savedTokens,
        savingRate: `${s.savingRate.toFixed(1)}%`,
      },
      byKind: s.byKind,
      bySource: s.bySource,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
      _meta: { ctxguard: report },
    };
  }

  #searchToolDef() {
    return {
      name: SEARCH_TOOL,
      description:
        '在 ctxguard 已索引的历史工具输出中做全文检索（中英文均支持），用于回源被压缩掉的原始内容。' +
        '参数：query(必填，检索词，建议≥3字符)、limit(可选，返回条数，默认5)、docId(可选，限定文档)。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词' },
          limit: { type: 'number', description: '返回条数，默认 5' },
          docId: { type: 'number', description: '限定在某个文档内检索' },
        },
        required: ['query'],
      },
    };
  }

  #statsToolDef() {
    return {
      name: STATS_TOOL,
      description: '查看 ctxguard 的压缩统计：本次会话与累计的 token 节省、按类型/来源分布。',
      inputSchema: { type: 'object', properties: {} },
    };
  }

  /**
   * 向上游发请求并等待响应。
   */
  upstreamRequest(method, params) {
    if (!this.upstream) {
      return Promise.reject(new Error('上游未启动'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingUpstream.delete(id);
        reject(new Error(`上游请求超时: ${method}`));
      }, 120000);
      this.pendingUpstream.set(id, { resolve, reject, timer });
      const msg = { jsonrpc: '2.0', id, method };
      if (params !== undefined && params !== null) msg.params = params;
      this.upstream.send(msg);
    });
  }

  #onUpstreamMessage(msg) {
    if (isResponse(msg)) {
      const rec = this.pendingUpstream.get(msg.id);
      if (rec) {
        clearTimeout(rec.timer);
        this.pendingUpstream.delete(msg.id);
        if (msg.error) rec.reject(new Error(msg.error.message ?? '上游返回错误'));
        else rec.resolve(msg.result);
      }
      return;
    }
    // 上游发来的请求（例如 sampling）→ 转发给客户端
    if (isRequest(msg)) {
      this.send(msg);
      return;
    }
    if (isNotification(msg)) {
      this.notify(msg.method, msg.params);
    }
  }

  /** 关闭并清理。 */
  shutdown() {
    for (const [, rec] of this.pendingUpstream) {
      clearTimeout(rec.timer);
      rec.reject(new Error('代理关闭'));
    }
    this.pendingUpstream.clear();
    try {
      this.store.close();
    } catch {
      /* ignore */
    }
    this.close();
  }
}
