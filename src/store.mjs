/**
 * 上下文存储 —— SQLite FTS5 全文索引。
 *
 * 选型理由：
 *  - Node 内置 node:sqlite，**零原生依赖、零 npm 依赖**，clone 下来即可跑；
 *  - FTS5 的 trigram 分词器同时支持中英文子串检索（unicode61 不支持中文子串），
 *    且能直接复用 SQLite 的 bm25 排序；
 *  - 外部内容表（content='chunks'）+ 触发器同步，避免正文存两份。
 *
 * 注意：trigram 要求查询串至少 3 个字符，短查询需要走 LIKE 回退路径。
 *
 * node:sqlite 的加载走 `resolveDatabaseSync()` 能力探针而不是静态 import：
 * 该内置模块在 Node 22.5.0 引入，但 22.13.0 / 23.4.0 之前需要 `--experimental-sqlite`，
 * 静态 import 在这段区间会抛看不懂的 ERR_UNKNOWN_BUILTIN_MODULE。详见 src/sqlite.mjs。
 */

import { resolveDatabaseSync } from './sqlite.mjs';
import { countTokens } from './tokens.mjs';

/** 少于 3 个字符无法用 trigram MATCH，走 LIKE。 */
const MIN_FTS_LEN = 3;

export class ContextStore {
  /**
   * @param {string} path 数据库文件路径；':memory:' 表示内存库
   */
  constructor(path) {
    this.path = path;
    const DatabaseSync = resolveDatabaseSync();
    this.db = new DatabaseSync(path);
    this.#initSchema();
  }

  #initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS documents (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        source        TEXT NOT NULL,
        tool_name     TEXT,
        kind          TEXT,
        created_at    INTEGER NOT NULL,
        raw_tokens    INTEGER NOT NULL DEFAULT 0,
        raw_bytes     INTEGER NOT NULL DEFAULT 0,
        out_tokens    INTEGER NOT NULL DEFAULT 0,
        summary       TEXT
      );

      CREATE TABLE IF NOT EXISTS chunks (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id      INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        ord         INTEGER NOT NULL,
        start_line  INTEGER,
        end_line    INTEGER,
        text        TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, ord);

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text,
        content='chunks',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text)
          VALUES ('delete', old.id, old.text);
      END;

      CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text)
          VALUES ('delete', old.id, old.text);
        INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
      END;
    `);
  }

  /**
   * 存入一份原始输出，并建立全文索引。
   *
   * @param {object} rec
   * @param {string} rec.source     来源标识，如 "fs.read_file"
   * @param {string} [rec.toolName]
   * @param {string} [rec.kind]     内容类型
   * @param {string} rec.text       原始全文
   * @param {import('./chunk.mjs').Chunk[]} rec.chunks 分块结果
   * @param {number} [rec.rawTokens]
   * @param {number} [rec.outTokens]
   * @param {string} [rec.summary]  摘要文本（也单独索引，便于"按摘要搜"）
   * @returns {{docId:number, chunkIds:number[], chunkId:number}}
   */
  save(rec) {
    const now = Date.now();
    const rawTokens = rec.rawTokens ?? countTokens(rec.text);

    const insDoc = this.db.prepare(`
      INSERT INTO documents
        (source, tool_name, kind, created_at, raw_tokens, raw_bytes, out_tokens, summary)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const res = insDoc.run(
      rec.source ?? 'unknown',
      rec.toolName ?? null,
      rec.kind ?? 'text',
      now,
      rawTokens,
      Buffer.byteLength(rec.text ?? '', 'utf8'),
      rec.outTokens ?? 0,
      rec.summary ?? null,
    );
    const docId = Number(res.lastInsertRowid);

    const insChunk = this.db.prepare(`
      INSERT INTO chunks (doc_id, ord, start_line, end_line, text)
      VALUES (?, ?, ?, ?, ?)
    `);

    const chunkIds = [];
    for (const c of rec.chunks) {
      const r = insChunk.run(
        docId,
        Number.isFinite(c.ord) ? c.ord : chunkIds.length,
        Number.isFinite(c.startLine) ? c.startLine : null,
        Number.isFinite(c.endLine) ? c.endLine : null,
        String(c.text ?? ''),
      );
      chunkIds.push(Number(r.lastInsertRowid));
    }

    // 摘要单独入一个 ord = -1 的块，让"按摘要关键词搜"也能命中
    if (rec.summary && String(rec.summary).trim() !== '') {
      const r = insChunk.run(docId, -1, null, null, String(rec.summary));
      chunkIds.push(Number(r.lastInsertRowid));
    }

    return { docId, chunkIds, chunkId: chunkIds[0] };
  }

  /**
   * 全文检索。
   *
   * @param {string} query
   * @param {{limit?: number, source?: string, docId?: number}} [opts]
   * @returns {Array<{chunkId:number, docId:number, ord:number, startLine:number|null, endLine:number|null, snippet:string, source:string, score:number}>}
   */
  search(query, opts = {}) {
    const limit = opts.limit ?? 5;
    const q = (query ?? '').trim();
    if (!q) return [];

    const filters = [];
    const params = [];
    if (opts.docId !== undefined && opts.docId !== null) {
      filters.push('c.doc_id = ?');
      params.push(opts.docId);
    }
    if (opts.source) {
      filters.push('d.source = ?');
      params.push(opts.source);
    }
    const where = filters.length ? `AND ${filters.join(' AND ')}` : '';

    // 短查询走 LIKE
    if (q.length < MIN_FTS_LEN) {
      const like = `%${escapeLike(q)}%`;
      const sql = `
        SELECT c.id AS chunk_id, c.doc_id, c.ord, c.start_line, c.end_line,
               c.text, d.source
        FROM chunks c JOIN documents d ON d.id = c.doc_id
        WHERE c.text LIKE ? ESCAPE '\\' ${where}
        ORDER BY c.doc_id, c.ord
        LIMIT ?
      `;
      const rows = this.db.prepare(sql).all(like, ...params, limit);
      return rows.map((r) => ({
        chunkId: r.chunk_id,
        docId: r.doc_id,
        ord: r.ord,
        startLine: r.start_line,
        endLine: r.end_line,
        snippet: highlight(r.text, q),
        source: r.source,
        score: 1,
      }));
    }

    // FTS5：把查询串转成带引号的短语，避免语法符号导致解析失败
    const match = `"${q.replace(/"/g, '""')}"`;
    const sql = `
      SELECT c.id AS chunk_id, c.doc_id, c.ord, c.start_line, c.end_line,
             c.text, d.source,
             bm25(chunks_fts) AS score
      FROM chunks_fts
      JOIN chunks c ON c.id = chunks_fts.rowid
      JOIN documents d ON d.id = c.doc_id
      WHERE chunks_fts MATCH ? ${where}
      ORDER BY bm25(chunks_fts)
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(match, ...params, limit);
    return rows.map((r) => ({
      chunkId: r.chunk_id,
      docId: r.doc_id,
      ord: r.ord,
      startLine: r.start_line,
      endLine: r.end_line,
      // 用自研 highlight 标注**完整短语**；FTS5 的 snippet() 在 trigram 下
      // 只会标出 3 字符窗口（"brown" → "brow"），对使用者是误导。
      snippet: highlight(r.text, q),
      source: r.source,
      // bm25 越小越相关，翻转成"越大越好"
      score: -r.score,
    }));
  }

  /**
   * 按块 id 取回原文（回源）。
   * @param {number} chunkId
   * @returns {{chunkId:number, docId:number, ord:number, startLine:number|null, endLine:number|null, text:string, source:string}|null}
   */
  getChunk(chunkId) {
    const row = this.db.prepare(`
      SELECT c.id AS chunk_id, c.doc_id, c.ord, c.start_line, c.end_line, c.text, d.source
      FROM chunks c JOIN documents d ON d.id = c.doc_id
      WHERE c.id = ?
    `).get(chunkId);
    return row
      ? {
          chunkId: row.chunk_id,
          docId: row.doc_id,
          ord: row.ord,
          startLine: row.start_line,
          endLine: row.end_line,
          text: row.text,
          source: row.source,
        }
      : null;
  }

  /**
   * 取某个文档的完整原文（按 ord 拼接，ord=-1 的摘要块排除）。
   * @param {number} docId
   * @returns {string|null}
   */
  getDocument(docId) {
    const rows = this.db.prepare(`
      SELECT text FROM chunks WHERE doc_id = ? AND ord >= 0 ORDER BY ord
    `).all(docId);
    if (rows.length === 0) return null;
    return rows.map((r) => r.text).join('\n');
  }

  /**
   * 统计信息。
   */
  stats() {
    const docs = this.db.prepare(`
      SELECT COUNT(*) AS n, COALESCE(SUM(raw_tokens),0) AS raw,
             COALESCE(SUM(out_tokens),0) AS out,
             COALESCE(SUM(raw_bytes),0) AS bytes
      FROM documents
    `).get();
    const chunks = this.db.prepare('SELECT COUNT(*) AS n FROM chunks').get();
    const byKind = this.db
      .prepare(`
        SELECT kind, COUNT(*) AS n, COALESCE(SUM(raw_tokens),0) AS raw,
               COALESCE(SUM(out_tokens),0) AS out
        FROM documents GROUP BY kind ORDER BY raw DESC
      `)
      .all();
    const bySource = this.db
      .prepare(`
        SELECT source, COUNT(*) AS n, COALESCE(SUM(raw_tokens),0) AS raw,
               COALESCE(SUM(out_tokens),0) AS out
        FROM documents GROUP BY source ORDER BY raw DESC LIMIT 20
      `)
      .all();

    return {
      documents: docs.n,
      chunks: chunks.n,
      rawTokens: docs.raw,
      outTokens: docs.out,
      savedTokens: Math.max(0, docs.raw - docs.out),
      rawBytes: docs.bytes,
      savingRate: docs.raw > 0 ? ((docs.raw - docs.out) / docs.raw) * 100 : 0,
      byKind,
      bySource,
    };
  }

  /** 清空全部数据。 */
  clear() {
    this.db.exec('DELETE FROM chunks; DELETE FROM documents;');
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* 已关闭 */
    }
  }
}

/**
 * LIKE 路径的高亮（不依赖 FTS5 snippet）。
 */
function highlight(text, needle) {
  const idx = text.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) {
    return text.length > 400 ? `${text.slice(0, 400)}…` : text;
  }
  const start = Math.max(0, idx - 160);
  const end = Math.min(text.length, idx + needle.length + 240);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const body = text.slice(start, end);
  const nIdx = body.toLowerCase().indexOf(needle.toLowerCase());
  if (nIdx < 0) return `${prefix}${body}${suffix}`;
  return (
    `${prefix}${body.slice(0, nIdx)}⟦${body.slice(nIdx, nIdx + needle.length)}⟧` +
    `${body.slice(nIdx + needle.length)}${suffix}`
  );
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}
