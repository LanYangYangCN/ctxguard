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

### 1.1 代理位置的第二个用途：回源闭环（v0.3.0）

v0.2.0 只用了代理的一半能力 —— 改写「投递什么」。v0.3.0 用的是另一半：
**代理是唯一同时看得见「投递了什么」和「Agent 回来要什么」的位置。**

```text
   投递侧（v0.2.0 已覆盖）                回源侧（v0.3.0 新增）
   原文 ──▶ 摘要 + 回源指针  ────────────▶  ctxguard_search(query)
        │                                        │
        └─ 记 summaryText                        └─ 记 query 与命中块
                     │                                │
                     └────────────┬───────────────────┘
                                  ▼
                        回源日志（JSONL，可选）
                                  ▼
                    refetch：这次压缩到底亏不亏
```

这不是"再加一个指标"，而是换了一个**观察点**：压缩工具普遍只优化投递时的
输入指标（压缩比、保真度），而代价发生在投递之后。站在代理位置上，那个代价
是可观测的。

日志默认关闭（`--refetch-log` 不传则不记录），热路径零开销。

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
| `src/cli.mjs` | 命令行入口 | `serve` / `compress` / `search` / `stats` / `classify` / `refetch` / `policy` |
| `src/coverage.mjs` | 逐字覆盖映射：原文哪些行真的进了摘要 | **纯叶子**；不可判定区间返回 `null`，**绝不返回 0** |
| `src/refetch.mjs` | 回源归因 + 保真核算 + token 经济学 | **纯叶子**；只 import `coverage.mjs` |
| `src/policy.mjs` | 投递预算策略推导 + 策略指纹 | **纯叶子**；只对漏投递率响应，冷启动弃权 |
| `src/refetch-log.mjs` | 回源日志 JSONL 追加落盘 | 写入失败静默降级为"不记录"，绝不阻断工具调用 |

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
- **新增回源判定**：`refetch.mjs` 的 `attributeHit()` 返回 `verdict`，加一个分支即可；
  但**必须同时**在 `REFETCH_VERDICTS` 里登记，否则 README 的判定表对账会红（这是有意的）。

---

## 10. v0.3.0 设计决策：回源闭环

### 10.1 增量数据流

```text
  tools/call 返回
        │
        ├─ 未超阈值 ──▶ #logDeliver({compressed:false, budget:0})
        │                       mode = structural（不进覆盖分母）
        └─ 压缩     ──▶ #logDeliver({compressed:true, rawText, summaryText})
                                mode = coverageMode(kind)
                                ├─ log/text → subset：buildCoverage() 算逐字覆盖
                                └─ 其余     → structural：不判定
                                        │
                                        ▼
                               refetch-log（JSONL，append-only）
                                        ▲
  ctxguard_search(query) ──▶ 命中块 ─────┤ #logSearch()：matchLineNumbers() 定位命中行
                                        │
                                        ▼
                              refetch 子命令
                    ┌───────────────────┼───────────────────┐
                    ▼                   ▼                   ▼
              L1 归因（8 种判定）  L2 保真（漏投递率）  L3 经济学（净节省）
                    └───────────────────┼───────────────────┘
                                        ▼
                              policy 子命令（预算建议 + 指纹）
```

埋点有两处，都**不影响主链路**：覆盖映射抛异常只写一行自身日志，
日志写入失败把 `broken` 置位后静默 —— 与 §7 的失败安全原则一致。

### 10.2 逐字覆盖，不是语义覆盖

判据：某行**去空白后前 100 字符**作为子串出现在摘要文本里，就算"已投递"。
少于 12 字符的行不进分母（`MIN_FINGERPRINT_CHARS`）——短行（`}`、`}`、空行）
在任何摘要里都能"匹配上"，会把覆盖率虚高。

这个判据之所以精确而不是模糊匹配，是因为 **log/text 摘要本质是原行的 `slice()` 重排**，
不是模型改写。所以子串判据在这里是**结构事实**，不是启发式。

代价是明确的：语义改写（把 37 行重复压成"重复模式 ×37"）判成未投递。
这是**有意的保守方向**，理由是控制回路的误判方向与告警工具相反：

| | 假阴性（漏报未覆盖） | 假阳性（误报未覆盖） |
|---|---|---|
| 告警工具 | 危险 | 烦人但可容忍 |
| **控制回路（本项目）** | **自我强化**：越漏越不涨预算，预算永远不够 | 只损失压缩率，下轮自动回落 |

所以宁可多报漏投递。

### 10.3 分母是命中行，不是块区间

一个块约 40 行，而 Agent 的查询通常只关心其中 1–2 行。用块区间做分母，
摘要永远"漏投递 90%" —— 那不是摘要做得差，是**口径错**。

`analyzeRefetch()` 先用 `matchLineNumbers()` 把查询串对回原文行（短语优先，
退化到 token 交集），再只在这些行上算覆盖。两种粒度分开统计：

- `granularity: 'line'` —— 有命中行，分母 = 命中行数
- `granularity: 'range'` —— 定位不到行，分母 = 块区间行数

**两种口径不可混算**，报告里分行列出。混算会让"定位精度"变成"摘要质量"。

### 10.4 不可判定 ≠ 未覆盖

`coveredInRange()` 对结构化摘要（json / code / table）返回 `null`，**不是 0**。
把 `null` 当 0 会让所有 JSON 压缩都报"漏投递 100%" —— 那是把"这个类型不该这么判"
说成"摘要做得差"。`null` 在 `buildCoverage()` 里单独计入 `evaluableLines` 的排除项，
在 `attributeHit()` 里产出 `verdict: 'structural'`。

同理，样本为 0 时整个结论是 `insufficient-evidence`，退出码 3。

### 10.5 measured / estimated 严格分离

| 量 | 来源 | 标记 |
|---|---|---|
| 压缩节省 | 精确分词器实测 `rawTokens - outTokens` | `measured` |
| 回源取回 | 精确分词器实测命中块 token | `measured` |
| 往返开销 | 常量估算（每次回源 ≈ 120 tok 的搜索指令 + 结果包装） | `estimated` |

所以同时报两个净额：`netTokens`（含估算）与 `measuredNetTokens`（不含估算），
并用 `hasEstimatedComponent` 显式暴露后者是否存在。

**"把估算混进实测节省"是这类工具最常见的过度声明。** 分开报的代价是报告变长，
收益是那句"净省 91.9%"是真的。

净收益**可以为负**：压缩省 100、回源花 400，净额就是 -300。不设地板，不"扣到 0 为止"。

### 10.6 冷启动必须弃权

样本数 < `minSamples`（默认 8）时，策略动作是 `no-data`，**不是 `hold`**。

| 动作 | 含义 |
|---|---|
| `hold` | 我看过，样本够，当前策略是合适的 —— 这是一个**结论** |
| `no-data` | 样本不够，我不下结论 —— 这是**没有结论** |

合成一个会让 CI 把"今天还没数据"当成"策略健康"，门禁形同虚设。
这与 quorum 的 `QS011–QS013`、replayguard 的 `UNTRUSTED` 是同一个取舍。

### 10.7 策略只对漏投递率响应

白压率高说明"摘要够用，但 Agent 还是去回源了" —— 那是 Agent 的行为问题
（可能它习惯性回源，也可能回源指针写得不明显），**不是预算不足**。

按白压率调预算会让摘要越压越松，最后等于不压缩。所以 `deriveBudgetPolicy()`
只读 `gapRate`，白压率只进报告不进决策。

触顶（已达 `maxBudget`）或触底（已达 `minBudget`）时降级为 `hold` 并说明原因 ——
不能报 `raise` 却给一个不变的预算。

### 10.8 策略指纹只覆盖「类型 → 预算」

`policyFingerprint()` = sha256(排序后的 `[{kind, budget}]`)。

**不含**样本数、时间戳、绝对路径。理由：指纹是给"有人偷偷放宽了预算"用的，
不是给"记录现场"用的。把时间戳放进去，同一套策略在不同会话指纹就不同，
CI 里的 `policy verify` 每天红一次，然后被人关掉 —— 锁就白上了。

这与 mcpimpact 的"签名负载绝不能含时间戳"是同一条纪律。

### 10.9 为什么不做的事

- **不判"哪条摘要写法更好"** —— 没有金标。能判的只有"Agent 要的那几行在不在"。
- **不做语义相似度** —— 引入模型就破坏了零依赖与离线可跑，而且相似度阈值本身就是个魔数。
- **不改上游行为** —— 只观测，不重试、不扩写、不偷偷补一次回源。
- **不做多会话聚合**（v0.3.0 边界）—— 每次 `refetch` 只看一份日志。
  跨会话聚合需要先解决"会话身份怎么定义"，现在 `--session` 只是个标签。
- **不替 Agent 决定要不要回源** —— 回源是 Agent 的自由，工具只核算代价。
