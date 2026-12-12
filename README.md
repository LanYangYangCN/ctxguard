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
| `refetch --log <path>` | 分析回源日志：归因 + 净收益 + 预算建议（v0.3.0） |
| `policy show \| verify --file <path>` | 查看 / 校验投递预算策略指纹（v0.3.0） |

`serve` 选项：

| 选项 | 说明 |
|---|---|
| `--command <cmd>` | 上游 MCP server 可执行命令（必填） |
| `--args "<json>"` | 上游参数，JSON 数组，默认 `[]` |
| `--db <path>` | SQLite 路径，默认 `:memory:` |
| `--threshold <n>` | 压缩阈值（原始 token 数），默认 `1200` |
| `--max-tokens <n>` | 摘要目标 token 上限，默认 `400` |
| `--refetch-log <path>` | 记录回源日志（JSONL）；不传则不记录，热路径零开销 |
| `--session <id>` | 会话标识，默认随机 8 字节十六进制 |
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
npm test              # 当前用例 **136** 个
npm run demo          # 端到端演示：压缩 + 全文检索 + 回源 + token 精度对比
npm run demo:refetch  # 回源闭环演示：三个真实代理会话 + 归因 + 净收益 + 预算策略
npm run sync          # 文档与实现自动对账（规则表 / 命令表 / 用例数 / 导出数 / 退出码）
npm run bench         # 压缩效果基准
```

测试覆盖：分词器与官方 tiktoken 的逐 token id 一致性、分块边界、类型识别、
各类压缩策略、SQLite 存储与检索、端到端代理链路、回源归因与净收益核算。

当前公开导出 **55** 个（`import * as ctxguard from 'ctxguard'`），
`npm run sync` 会实跑 import 核对这个数字。

---

## 9. 架构

见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

---

## 10. 第二周迭代（v0.3.0）：回源闭环 —— 压缩到底亏不亏

### 10.1 v0.2.0 看不到的那一半

v0.2.0 只报"省了多少 token"。那是一个**输入指标**，它答不了三个问题：

1. Agent 到底回源了几次？
2. 回源要的东西，是不是摘要里**本来就有**？（如果是，这次压缩是白压的，不是压错了）
3. 省下的 token 减去回源成本，还剩多少？（**可能是负的**）

主流压缩工具都答不了，因为它们大多是无状态 hook / 构建期插件，只看得到"投递"。
ctxguard 站在 MCP 代理位置，**同时看得见「投递了什么」和「Agent 回来要什么」**。

### 10.2 三层口径

**L1 回源归因** —— 每次 `ctxguard_search` 命中，判定它相对该文档摘要的关系：

| 判定 | 含义 |
|---|---|
| `covered` | 命中行全部在摘要已投递范围内（Agent 只是要原文/精确行号） |
| `partial` | 命中行部分已投递 |
| `gap` | 命中行完全没投递过（摘要真漏了） |
| `structural` | 结构化摘要（json / code / diff），回源是设计使然，**不进保真核算** |
| `uncompressed` | 该文档本来就没压缩，回源只算检索开销 |
| `echo` | 命中的是摘要块本身（`ord = -1`），Agent 在原地打转 |
| `unlocated` | 命中块没有行号，无法判定 |
| `foreign` | 日志里没有该文档的投递记录（跨会话 / 日志被截断） |

分母是**命中行**，不是整块行数。一个 chunk 有 ~40 行，Agent 搜
`connection refused` 只关心其中 1–2 行；按整块算，摘要永远"漏投递 90%"——
那是口径错，不是摘要差。

**L2 保真核算** —— 只对「摘要是原文子集」的类型（`log` / `text`）算：

- **漏投递率** = 未投递命中行 / 命中行 —— 摘要真的没给到要点
- **白压率** = 已投递命中行 / 命中行 —— 回源要的摘要里都有，这次回源白跑

**L3 token 经济学** —— `measured` 与 `estimated` 严格分开：

| 项 | 来源 |
|---|---|
| 压缩节省 | `[measured]` 精确分词器逐文档算 |
| 回源取回 | `[measured]` 按**实际返回的片段**算，不按库里完整块 |
| 往返开销 | `[estimated]` 常量 × 回源次数（默认 120 tok/次，`--search-overhead` 可调） |
| 净节省 | 节省 − 取回 − 往返开销，**可以为负** |

把估算混进"实测节省"是这类工具最常见的过度声明，所以分开报。

### 10.3 真实运行输出

`npm run demo:refetch` 会真起三个代理进程（场景 A 摘要够用 / B 摘要漏了 /
C 结构化摘要）。下面是场景 B 的原样输出（`ctxguard refetch --log …`）：

```text
[ctxguard refetch] 回源闭环报告

会话概览
  投递文档      : 1（压缩 1 / 原样 0）
  回源调用      : 3（空命中 0）
  命中块        : 3

L1 回源归因
      3  gap           未投递（摘要真漏了）

L2 保真核算（仅"摘要是原文子集"的类型）
  口径          : 命中行 3 / 块区间 0（两种口径不可混算）
  命中行数      : 3
  未投递行数    : 3
  已投递行数    : 0
  漏投递率      : 100.0%（阈值 15.0%）
  白压率        : 0.0%

L3 token 经济学
  压缩节省      : 11181 tok  [measured]
  回源取回      : 542 tok  [measured]
  往返开销      : 360 tok  [estimated: 120 tok × 3 次]
  净节省        : 10279 tok（占节省额 91.9%）
  实测净额      : 10639 tok（不含往返开销估算）

按内容类型
  log    命中   3  行     3  漏投递 100.0%  白压   0.0%

结论: gap

[ctxguard policy] 投递预算策略
  fingerprint: 83eb454665148228bef0d77d261614d5b99ed6215f2c5235b4e9ee1484231ee6
  参数: minSamples=3 high=15.0% low=2.0% raise=1.5 lower=0.7 bounds=[120,1600]

  log    raise     250 →  375  漏投递 100.0% > 15.0%，摘要没给到要点
```

场景 A（搜的是摘要保留的第 1 行与第 12 行）判成 `covered`，漏投递率 0.0%、
白压率 100.0% —— **摘要够用，但那两次回源是白跑的**。
场景 C（只压缩 JSON 再回源）判成 `insufficient-evidence`，退出码 3：
结构化摘要不该被算成"漏投递"，样本为 0 时**拒绝下结论**。

### 10.4 优化前后对比（同一份会话日志，实跑）

| 口径 | 指标 | 值 |
|---|---|---|
| v0.2.0 | 压缩率（输入指标） | 97.2%（11498 → 317 tok） |
| v0.3.0 | 漏投递率 | 100.0% |
| v0.3.0 | 白压率 | 0.0% |
| v0.3.0 | 净节省 | 10279 tok（占节省额 91.9%） |
| v0.3.0 | 结论 | `gap`，并给出 `log` 预算 250 → 375 |

同一份日志，v0.2.0 只能说"省了 97%"；v0.3.0 能说"省了 97%，但你搜的 3 行里
一行都没在摘要里，所以 log 预算该加"。

### 10.5 自适应预算：只对漏投递率响应

`policy.mjs` 用 `gapRate` 调每个类型的摘要预算，**不看回源率**。

这是本轮最容易做错的决策：回源率高不等于摘要不够。Agent 回源有两种动机——
"摘要里有答案但我要原文"（`covered`）和"摘要里没有答案"（`gap`）。
把前者当后者，预算会无限膨胀，压缩等于关掉。

三条约束：

- **冷启动不调**：样本 < `minSamples`（默认 8）→ `no-data`，预算原样。
  `no-data` 与 `hold` 严格区分——"没测过"不是"测过且稳定"。
- **有界**：`[minBudget, maxBudget]`，触顶/触底降级为 `hold` 并写明原因。
- **确定性**：同输入同输出；指纹只覆盖「类型 → 预算」，不含样本数与时间戳，
  否则同一份策略在不同会话里指纹不同，CI 锁定就没意义。

```bash
# 推导并落盘，然后在 CI 里锁住
ctxguard refetch --log refetch.jsonl --policy-out policy.json
ctxguard policy verify --file policy.json --fingerprint <sha256>
```

### 10.6 退出码

| 码 | 含义 |
|---|---|
| `0` | 通过（含 `no-refetch` / `healthy`） |
| `1` | 发现问题（`gap`，或策略指纹漂移） |
| `2` | 用法错误 |
| `3` | 证据不足（`insufficient-evidence`）—— 不下结论 |

`3` 单列是刻意的：证据不足时"门禁红了"这个结论本身不值得信，
混成一个红会让开发者去修一个不存在的问题。

### 10.7 近邻披露：谁在做同一件事

v0.3.0 的核心判据（"逐字证据有没有进摘要"）**不是全新的**。2026-12-12 复核时
发现 `Eileenes/RetrievalProof` 的论点与判据都与本项目同构，必须写在前面：

| 项目 | 星 | 做的事 | 与本项目的边界 |
|---|---|---|---|
| `Eileenes/RetrievalProof` | 0★ | 语料 + `needles`（期望证据）→ 判证据在字节预算下是否保住（R101–R105） | **判据同构**。差别在**时点与输入**：它是离线验收（部署前，给定语料与期望证据），本项目是在线归因（运行中，输入是 Agent 真实发起的回源） |
| `headroomlabs-ai/headroom` | 81,931★ | 压缩工具输出 + 可逆 + 按需回源 | README 全文 `refetch` / `re-fetch` / `adaptive` / `coverage` / `fidelity` 命中 **0**；不做投递后归因 |
| `mksglu/context-mode` | 36,946★ | 工具输出留在上下文外 + SQLite FTS5 检索 | 有"搜索多少次找到了答案"的计数，但不判"Agent 要的那几行当初有没有被投递"，也不算净收益 |
| `firstops-dev/whittle` | 61★ | "lossless or marked"：日志保留每个 error + 诚实标注省略行数 | **事前策略**（宁可少压），本项目是**事后核算**（压了以后到底亏不亏） |
| `h2cker/vecr` | 0★ | 正则白名单保证结构化事实存活 | 事前保留承诺，不度量 |

**最关键的一条差别：本项目不需要金标。**

RetrievalProof 必须先写出 `needles` —— 也就是"正确答案是哪一句"。真实 Agent 会话里
这条前提经常不成立：你不知道 Agent 会问什么，所以也写不出期望证据。
ctxguard 的命中行来自 Agent **自己发起的** `ctxguard_search`，是**行为证据**，不是预置答案。

> 这条差别是**可辩护的差异化**，不是"没人做过"。把它写出来而不是省略，
> 是因为省略就等于 overclaim。

### 10.8 明确的边界

- **逐字覆盖 ≠ 语义覆盖。** 摘要把一行改写成"重复模式 ×37"，那 37 行判为
  未投递。这是**有意的保守方向**：控制回路的假阴性会自我强化（越漏越不涨预算），
  假阳性只损失压缩率。控制回路的误判方向与告警工具相反。
- **短行不可判定。** 去空白后 < 12 字符的行（`}`、`ok`）不进入分母。
- **结构化摘要不参与保真核算。** 对 json / code / diff 算覆盖率恒为 0。
- **往返开销是估算。** 无法精确测模型侧的 tool_use 生成成本，只能给常量并标注。
- **只覆盖 `ctxguard_search` 这一条回源路径。** Agent 若绕过代理直接读文件，
  本工具看不到，也不该假装看到。

---

## 11. 已知限制

- **只管 `tools/call`。** `tools/list`、`resources/*`、`prompts/*` 透传。
- **SQLite 是实验特性。** Node 22 的 `node:sqlite` 尚未稳定，API 可能变。
- **压缩摘要会丢细节。** 这是设计取舍 —— 摘要是"投递策略"，全文在库里可回源。
  但 Agent 不一定会主动去调 `ctxguard_search`。
- **启发式估算在纯数字内容上低估约 22%。** 只影响词表缺失时的降级路径。
- **默认库是内存库。** `--db` 不指定时数据随进程消失，跨会话检索需要显式指定路径。

---

## 12. License

MIT
