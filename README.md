# ctxguard

> MCP 上下文防火墙 —— 在 MCP 协议层拦截工具输出，按内容类型智能压缩，全文可检索索引，按需回源。**Agent 侧零插件接入。**

**零依赖**（只用 Node.js 标准库）· **MIT** · Node.js ≥ 22.13

---

## 1. 它解决什么痛点

MCP 工具的返回值直接进 Agent 上下文。一个 `read_file` 读 2000 行日志、或一次
`grep` 扫出 5MB 输出，就能把整个上下文窗口吃光 —— 而 Agent 真正需要的往往只是
"哪个文件第 42 行有个 ECONNREFUSED"。

现有做法都不够好：

| 做法 | 问题 |
|---|---|
| 让 Agent 自己少读点 | 不可靠，模型不听 |
| 简单截断（`head -100`） | 关键信息可能在第 2000 行，截完就丢了 |
| 全文塞进上下文 | 上下文窗口被吃光，多轮对话质量断崖下跌 |
| 换成向量检索 | 引入 embedding 服务与网络依赖；纯本地场景不可用 |

**ctxguard 的做法**：在 MCP 协议层做一层"投递策略"。

1. 拦截 `tools/call` 的返回内容，按类型识别（json / log / diff / code / stacktrace / csv / http / text）
2. 超过阈值就压缩成结构化摘要 —— **但全文一个字都没丢**
3. 全文分块存进 SQLite FTS5 全文索引
4. 额外注入一个 `ctxguard_search` 工具，Agent 觉得摘要不够用时**按需回源**取原文

关键在于：**压缩的是"投递"，不是"存储"**。Agent 拿到的是摘要 + 一个回源指针，
需要细节时自己调 `ctxguard_search` 精确取回。

### 实测效果

仓库自带的 demo（3 篇文档：日志 15954 tok / JSON 11680 tok / 代码 125 tok）：

```text
  存储统计:
    文档数       : 3
    分块数       : 114
    原始 token   : 27759
    入库后 token : 783
    累计节省     : 26976 tok (97.2%)
```

---

## 2. 快速开始

```bash
cd ctxguard

# 1) 看一眼端到端效果（压缩 + 全文检索 + 回源 + token 精度对比）
npm run demo

# 2) 离线压缩一段输入（管道友好）
cat big.log | node bin/ctxguard.mjs compress

# 3) 当网关用：代理一个真实的 MCP Server
node bin/ctxguard.mjs serve \
  --command npx --args '["-y","@modelcontextprotocol/server-filesystem","/tmp"]' \
  --db ./ctxguard.sqlite
```

在 Claude Code / Cursor 里接上，只要把 MCP 配置的 `command` 指向 ctxguard：

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "node",
      "args": [
        "/abs/path/ctxguard/bin/ctxguard.mjs", "serve",
        "--command", "npx",
        "--args", "[\"-y\",\"@modelcontextprotocol/server-filesystem\",\"/tmp\"]",
        "--db", "/abs/path/ctxguard.sqlite"
      ]
    }
  }
}
```

> **Agent 侧不需要装任何插件。** ctxguard 坐在 Agent 和 MCP Server 中间，
> 两端协议字节级不变。

---

## 3. 命令

| 命令 | 作用 |
|---|---|
| `serve --command <cmd> [--args "<json>"]` | 以 MCP stdio server 身份运行，代理上游 MCP Server（主功能） |
| `compress [--file <path> \| --stdin]` | 对一段输入做压缩演示（离线） |
| `search <query> [--db <path>] [--limit N]` | 在已有数据库里全文检索 |
| `stats [--db <path>]` | 查看数据库统计 |
| `classify [--file <path> \| --stdin]` | 只做内容类型识别 |

`serve` 选项：

| 选项 | 说明 |
|---|---|
| `--command <cmd>` | 上游 MCP server 可执行命令（必填） |
| `--args "<json>"` | 上游参数，JSON 数组，默认 `[]` |
| `--db <path>` | SQLite 路径，默认 `:memory:` |
| `--threshold <n>` | 压缩阈值（原始 token 数），默认 `1200` |
| `--max-tokens <n>` | 摘要目标 token 上限，默认 `400` |
| `--verbose` | 运行日志输出到 stderr |

---

## 4. 注入的两个工具

ctxguard 会在 `tools/list` 里额外注册两个工具：

### `ctxguard_search` —— 按需回源

```jsonc
{ "query": "connection refused", "limit": 5 }
```

在 FTS5 索引里做全文检索（中英文都支持），返回命中的原文片段与位置。
Agent 拿到摘要后觉得信息不够，就调它把原文精确取回来。

### `ctxguard_stats` —— 存储统计

返回文档数、分块数、原始 token 与入库后 token 的对比，Agent 可以据此决定
"这个会话已经读了太多东西，该收敛了"。

---

## 5. token 计数：精确优先，启发式兜底

压缩策略要拿 token 数做预算决策 —— 估算偏小则压完还超预算，估算偏大则白压一轮。

ctxguard 自带**纯 JS 的 cl100k_base 精确分词器**（`src/tiktoken.mjs`），
词表以 gzip 形式随仓库分发（`assets/cl100k_base.vocab.gz`，775KB），
运行时零网络、零 npm 依赖，与官方 tiktoken **逐 token id 一致**（测试校验）。

词表缺失时降级到启发式估算器（`src/tokenizer.mjs`），其系数是**实测拟合**出来的：

| | 训练集 MAPE | 留出集 MAPE |
|---|---|---|
| 拟合前（手调系数） | 39.48% | 49.17% |
| 拟合后 | **1.58%** | **3.55%** |

详见 [docs/TOKENIZER-CALIBRATION.md](./docs/TOKENIZER-CALIBRATION.md)。

---

## 6. 内容类型识别

`classify()` 按置信度从高到低判定，决定用哪种压缩策略：

| 类型 | 典型特征 | 压缩策略 |
|---|---|---|
| `json` | 以 `{`/`[` 开头且能解析 | 保留 **schema + 少量样本**，折叠海量同构记录 |
| `log` | 大量时间戳行 | 保留**错误全貌**，把重复行折叠成模板计数 |
| `diff` | `diff --git` / `@@` 块 | 按文件聚合，保留 **hunk 头 + 增删统计** |
| `code` | 有语言特征 | 保留**骨架**（imports / exports / 函数签名），丢弃实现 |
| `stacktrace` | `at ... (file:line:col)` | 走通用文本策略（首尾保留 + 中间折叠） |
| `csv` | 表头 + 逗号分隔 | 走通用文本策略 |
| `http` | `HTTP/1.1 200` 开头 | 走通用文本策略 |
| `text` | 其余 | 首尾保留 + 中间折叠 + 重复行聚合 |

还支持 `hint` 外部线索（如文件名 `response.json`）来提升判定准确度。

---

## 7. 依赖

**运行时依赖：无。** 只用 Node.js 标准库。

| 项 | 值 |
|---|---|
| Node.js | ≥ 22.13（需要内置 `node:sqlite`） |
| 运行时依赖 | 0 |
| 开发依赖 | 0 |
| 内置资源 | `assets/cl100k_base.vocab.gz`（775KB，gzip 分词词表） |
| 测试 | `node:test`（内置） |

> **为什么下限是 22.13 而不是 22.5**：`node:sqlite` 在 Node **22.5.0** 引入，
> 但直到 **22.13.0 / 23.4.0** 才去掉 `--experimental-sqlite` 标志
> （nodejs/node#55854）。在 22.5 – 22.12 上直接 `import 'node:sqlite'` 会抛
> `ERR_UNKNOWN_BUILTIN_MODULE`，且报错不提版本问题。所以 ctxguard 用
> **运行时能力探针**（`src/sqlite.mjs` 的 `resolveDatabaseSync()`）而不是静态 import，
> 缺能力时给出明确提示；同时 `engines.node` 声明真实可用的下限。
>
> `node:sqlite` 在 Node 22/23 里仍是实验特性，启动时会打印 `ExperimentalWarning`，
> 这是正常的。

---

## 8. 运行与测试

```bash
npm test          # 71 个用例
npm run demo      # 端到端演示：压缩 + 全文检索 + 回源 + token 精度对比
npm run bench     # 压缩效果基准
```

测试覆盖：分词器与官方 tiktoken 的逐 token id 一致性、分块边界、类型识别、
各类压缩策略、SQLite 存储与检索、端到端代理链路。

---

## 9. 架构

见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

---

## 10. 已知限制

- **只管 `tools/call`。** `tools/list`、`resources/*`、`prompts/*` 透传。
- **SQLite 是实验特性。** Node 22 的 `node:sqlite` 尚未稳定，API 可能变。
- **压缩摘要会丢细节。** 这是设计取舍 —— 摘要是"投递策略"，全文在库里可回源。
  但 Agent 不一定会主动去调 `ctxguard_search`。
- **启发式估算在纯数字内容上低估约 22%。** 只影响词表缺失时的降级路径。
- **默认库是内存库。** `--db` 不指定时数据随进程消失，跨会话检索需要显式指定路径。

---

## 11. License

MIT
