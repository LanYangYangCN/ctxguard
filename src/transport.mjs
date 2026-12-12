/**
 * MCP over stdio 的 JSON-RPC 2.0 传输层。
 *
 * MCP stdio 传输规范：每条消息是一行 JSON（以 \n 分隔），不使用 LSP 的
 * Content-Length 分帧。请求/响应通过 id 关联，通知（无 id）单向传递。
 */

import { EventEmitter } from 'node:events';

/**
 * 把 stdin/stdout 包装成 JSON-RPC 消息流。
 */
export class StdioTransport extends EventEmitter {
  /**
   * @param {import('node:stream').Readable} input
   * @param {import('node:stream').Writable} output
   */
  constructor(input, output) {
    super();
    this.input = input;
    this.output = output;
    this.buffer = '';
    this.closed = false;

    this.input.setEncoding('utf8');
    this.input.on('data', (chunk) => this.#onData(chunk));
    this.input.on('end', () => {
      this.closed = true;
      this.emit('close');
    });
    this.input.on('error', (err) => this.emit('error', err));
    this.output.on('error', (err) => this.emit('error', err));
  }

  #onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line === '') continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        this.emit('parse-error', { line, error: err });
        continue;
      }
      this.emit('message', msg);
    }
  }

  /**
   * 发送一条消息。
   * @param {object} msg
   */
  send(msg) {
    if (this.closed) return;
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  /**
   * 发送响应。
   * @param {number|string} id
   * @param {object} result
   */
  respond(id, result) {
    this.send({ jsonrpc: '2.0', id, result });
  }

  /**
   * 发送错误响应。
   * @param {number|string|null} id
   * @param {number} code
   * @param {string} message
   * @param {object} [data]
   */
  respondError(id, code, message, data) {
    const err = { code, message };
    if (data) err.data = data;
    this.send({ jsonrpc: '2.0', id, error: err });
  }

  /**
   * 发送通知。
   * @param {string} method
   * @param {object} [params]
   */
  notify(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this.send(msg);
  }

  close() {
    this.closed = true;
    try {
      this.output.end();
    } catch {
      /* ignore */
    }
  }
}

/**
 * JSON-RPC 错误码。
 */
export const JsonRpcError = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  // MCP 特有
  RequestCancelled: -32800,
  ContentTooLarge: -32801,
};

/**
 * 判断消息是否为请求（含 id 与 method）。
 * @param {object} msg
 */
export function isRequest(msg) {
  return msg && typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null;
}

/**
 * 判断消息是否为通知（有 method 无 id）。
 * @param {object} msg
 */
export function isNotification(msg) {
  return msg && typeof msg.method === 'string' && (msg.id === undefined || msg.id === null);
}

/**
 * 判断消息是否为响应（有 id，有 result 或 error）。
 * @param {object} msg
 */
export function isResponse(msg) {
  return (
    msg &&
    msg.id !== undefined &&
    msg.id !== null &&
    typeof msg.method !== 'string' &&
    ('result' in msg || 'error' in msg)
  );
}
