# ctxguard 架构说明

## 1. 全局拓扑

```text
  MCP Client (Claude Code / Cursor / 自研 Agent)
            │
            │  stdio: 一行一条 JSON-RPC 消息
            ▼
  ┌──────────────────────────────────────────┐
  │                 ctxguard                 │
  │                                          │
  │  ① 拦截 tools/call 的返回内容             │
  │       │                                  │
  │       ├─ classify()  → 识别内容类型       │
  │       ├─ countTokens() → 精确 token 数     │
  │       │                                  │
  │       ├─ rawTokens ≤ 阈值 ?               │
  │       │      ├─ 是 → 原样返回（不压缩）     │
  │       │      └─ 否 ↓                       │
  │       │                                  │
  │       ├─ chunkText() → 切块               │
  │       ├─ store.addDocument() → SQLite FTS5 │
  │       ├─ summarize*() → 按类型压缩         │
  │       └─ buildFooter() → 附上回源指针      │
  │                                          │
  │  ② tools/list 里注入两个工具              │
  │       ctxguard_search / ctxguard_stats   │
  │                                          │
  │  stdout →  回写 JSON-RPC                  │
  │  stderr →  自身日志（绝不写 stdout）       │
  └──────────────────────────────────────────┘
            │
            ▼
      上游 MCP Server（协议字节级不变）
```

**为什么是协议层代理而不是 SDK 库：** Agent 侧（Claude Code / Cursor / 各类 IDE）
支持配置自定义 MCP 命令，但**不支持安装插件去改写工具返回值**。所以唯一能插手的
位置就是 stdio 代理 —— 这也是"Agent 侧零插件接入"的前提。

## 2. 模块职责

| 模块 | 职责 | 关键约束 |
|---|---|---|
| `src/proxy.mjs` | 代理核心：拉起上游 Server、拦截 `tools/call`、注入工具 | **失败安全**：任何异常回退到原始内容 |
| `src/transport.mjs` | MCP over stdio 的 JSON-RPC 2.0 传输层 | 一行一条消息，非 LSP 分帧 |
| `src/store.mjs` | 上下文存储：SQLite FTS5 全文索引 | 外部内容表 + 触发器同步，正文不存两份 |
| `src/sqlite.mjs` | `node:sqlite` 能力探针（纯叶子） | **能力探针优于版本算术**；静态 import 在 Node 22.5–22.12 上会抛看不懂的模块解析错误 |
| `src/chunk.mjs` | 文本分块 | 以**行**为单位；块大小按 **token** 计而非字符 |
| `src/classify.mjs` | 内容类型识别 | 按置信度从高到低，先命中先返回 |
| `src/compress/*` | 各类型压缩策略 + 统一入口 | 输出永远带回源指针；受 token 预算约束 |
| `src/tiktoken.mjs` | 纯 JS cl100k_base 精确分词器 | 词表 gzip 内置，零网络零 npm 依赖 |
| `src/tokens.mjs` | 统一的 token 计数入口 | **精确优先，启发式兜底** |
| `src/tokenizer.mjs` | 启发式估算器（降级路径） | 系数由 `tools/fit-heuristic.mjs` 实测拟合 |
| `src/cli.mjs` | 命令行入口 | `serve` / `compress` / `search` / `stats` / `classify` |

## 3. 核心数据流：压缩 + 回源

```text
  上游返回 ──▶ 完整原文（27759 tok）
        │
        ├──▶ chunkText()  ──▶ 114 个块
        │       │
        │       └──▶ SQLite FTS5（chunks 表 + FTS5 虚表 + 触发器）
        │                 ▲
        │                 │
        │                 │ 全文始终在库里，一个字都没丢
        │                 │
        └──▶ summarize*() ──▶ 摘要（783 tok）
                  │
                  └──▶ buildFooter()
                        "原文 15954 tok → 摘要 457 tok（节省 97.1%），
                         来源 log.txt，工具 read_file，全文块 #12"
                              │
                              └──▶ Agent 觉得不够 → 调 ctxguard_search
                                    "connection refused" → 精确取回原文
```

**这是整个设计的核心：压缩改变的是"投递什么给 Agent"，不是"存什么"。**
所以回源是精确的（按块 id 取回原文），而不是"让模型再猜一次"。

## 4. 为什么分块按 token 而不是字符

不同内容的 token 密度差异极大：

| 内容 | 约每字符 token 数 |
|---|---|
| 中文散文 | ~1.3 |
| JSON | ~0.4 |
| 英文散文 | ~0.25 |
| 代码 | ~0.3 |

如果按字符数切块，中文会得到 token 数暴涨的块，英文会得到很小的块 ——
前者让 FTS5 索引变大，后者让检索结果碎片化。所以 `chunkText()` 用 token 预算切块，
并且保留 `startLine`/`endLine`，回源时能给出精确位置。

相邻块保留少量重叠（`overlapLines`），避免一个跨块的语义单元被硬切碎。

## 5. 存储选型：为什么是 SQLite FTS5

- Node 22 内置 `node:sqlite` —— **零原生依赖、零 npm 依赖**，clone 下来即可跑
- FTS5 的 **trigram** 分词器同时支持中英文子串检索（`unicode61` 不支持中文子串），
  且能直接复用 SQLite 的 `bm25` 排序
- **外部内容表**（`content='chunks'`）+ 触发器同步，正文不存两份

> trigram 要求查询串至少 3 个字符，短查询走 `LIKE` 回退路径（见 `store.mjs` 的
> `search()`）。这个约束在 CLI 与 `ctxguard_search` 里都对用户可见。

### 5.1 Node 版本下限：为什么是 22.13 而不是 22.5

`node:sqlite` 在 Node **22.5.0** 引入，但直到 **22.13.0 / 23.4.0** 才去掉
`--experimental-sqlite` 标志（nodejs/node#55854）。在 22.5 – 22.12 这段区间里，
静态 `import { DatabaseSync } from 'node:sqlite'` 会抛 `ERR_UNKNOWN_BUILTIN_MODULE`，
且报错信息**完全不提版本问题**——用户拿到的是一个与"版本不对"毫无关联的模块解析错误。

三条设计决定：

1. **`engines.node` 声明 `>=22.13.0`** —— 声明真实可用的下限，不声明"引入了但用不了"的版本。
2. **不静态 import，改用运行时能力探针**（`src/sqlite.mjs` 的 `resolveDatabaseSync()`）：
   `process.getBuiltinModule('node:sqlite')` 问的是"本进程真的能不能用"，
   而不是"版本号算术够不够"。裁剪版发行版、23.0–23.3 这种"号看着够其实不行"的区间都能覆盖。
3. **缺能力时抛出可执行的错误** —— 消息里带上最低版本号、当前版本号和临时绕过方案，
   而不是让原始模块解析错误透传到用户面前。

> 代价：`node:sqlite` 的类型拿不到编译期检查（`DatabaseSync` 变成运行时值）。
> 收益：一段 8 个版本的"声明可用但实际崩溃"区间被消掉了。
> 这个取舍由 `test/env.test.mjs` 的 6 条断言钉住（engines 下限 / README 声明一致性 /
> 探针缺失时的错误消息 / 探针自身抛异常的处理）。

## 6. token 计数的三级降级

```text
  auto（默认）
    │
    ├─ 词表可读 → exact    纯 JS cl100k_base，与官方 tiktoken 逐 token id 一致
    │
    └─ 词表缺失 → heuristic 实测拟合，MAPE 约 9%（训练集 1.6% / 留出集 3.6%）
          │
          └─ 调用方显式 mode:'off' → 不计数
```

**为什么要有降级：** 词表是 775KB 的二进制资源，可能被裁剪打包或在受限环境读不到。
降级路径必须存在，但它只能用于"要不要压缩"这种粗粒度决策。

## 7. 失败安全

ctxguard 拦截的是 Agent 与工具之间的数据流。一旦 ctxguard 自己崩了，Agent 就拿不到
任何工具结果 —— 这是比"上下文太大"严重得多的问题。

所以**所有异常路径都回退到原始内容**：

| 故障 | 行为 |
|---|---|
| 分词器不可用 | 降级到启发式估算 |
| SQLite 写入失败 | 跳过索引，仍然返回压缩结果（只是不能回源） |
| 压缩策略抛异常 | 返回原始文本 + 警告 |
| 上游 Server 崩溃 | 转发原始错误给客户端 |

代价是"宁可多花 token 也不丢结果"。这与"安全网关应当 fail-closed"（CallGuard）
是相反的取舍 —— 因为这里的失败模式是**可用性**问题，不是**安全**问题。

## 8. 启发式估算器的系数从哪来

见 [docs/TOKENIZER-CALIBRATION.md](./docs/TOKENIZER-CALIBRATION.md)。

要点：项目自带精确分词器，它就是现成的基准，所以校准**不需要 Python、不需要联网**，
纯 Node 就能复现。训练集用固定种子的合成语料 + 仓库真实源码，留出集用不同种子
的语料 + 文档文件，避免过拟合。

## 9. 扩展点

- **新增压缩策略**：在 `src/compress/` 加一个 `summarize*`，在 `compress/index.mjs`
  的分发表里挂上，并在 `classify.mjs` 里给出类型判定。
- **换检索后端**：`ContextStore` 是独立类，只要实现 `addDocument` / `search` /
  `getChunk` / `getDocument` 四个方法就能替换（换向量库、加 BM25 权重等）。
- **当库用**：`import { McpProxy, ContextStore, compress } from 'ctxguard'`，
  在自研 Agent 里复用压缩与索引能力。
