# 启发式 token 估算器 —— 校准报告

> 这份文档记录 `src/tokenizer.mjs` 启发式估算器系数的**实测**来源与误差。
> 文档里的每个数字都可以用仓库内的命令复现。

## 1. 为什么需要启发式估算器

ctxguard 的压缩策略要拿 token 数做预算决策（"这段输出该不该压"），而 token 数直接
决定 Agent 的上下文消耗。用估算值做预算会失真：

- 估算偏小 → 压缩后仍然超预算
- 估算偏大 → 白压缩一轮

本项目自带纯 JS 的 `cl100k_base` 精确分词器（`src/tiktoken.mjs`），词表以 gzip 形式
随仓库分发（`assets/cl100k_base.vocab.gz`，775KB），运行时**零网络、零 npm 依赖**，
且与官方 tiktoken **逐 token id 一致**（测试 `test/tokenizer.test.mjs` 校验）。

但如果词表文件缺失（被裁剪打包、受限环境读不到），必须能优雅降级 —— 这时退回启发式
估算器。所以启发式估算器的准确度直接决定"降级路径还能不能用"。

## 2. 之前的问题

原始的 `COEFF` 是手工调参得到的，注释里写着：

> 目标：让 estimateTokens() 与真实分词数的误差在 ±8% 以内。

**这个承诺没有兑现。** 实测最大偏差达到 **+90.6%**（英文散文），
MAPE **42.9%**。也就是说降级路径基本不可用 —— 而注释让人以为它很准。

另外 `docs/tokenizer-calibration.json` 里记录的是**另一组**系数
（`cjk: 0.9` / `latinPerChar: 0.22` / …），与代码里的实际值对不上；
而它引用的 `tools/calibrate.py` 依赖 Python + tiktoken，在没有网络的环境里跑不了。

## 3. 现在的做法：真正把系数拟合出来

既然项目自带精确分词器，它就是现成的**基准**。于是不再需要 Python、不需要联网下载
tiktoken —— 校准过程完全用 Node 跑完，在任何能跑 Node 的机器上都能复现。

| 脚本 | 作用 |
|---|---|
| `tools/fit-heuristic.mjs` | 坐标下降拟合 6 个系数，输出优化前后对比 |
| `tools/calibrate.mjs` | 在独立语料上测量误差，写出 `docs/tokenizer-calibration.json` |

```bash
node tools/fit-heuristic.mjs            # 打印拟合结果
node tools/fit-heuristic.mjs --write    # 同时更新 src/tokenizer.mjs 的 COEFF
node tools/calibrate.mjs --write        # 更新 docs/tokenizer-calibration.json
```

### 语料设计

- **训练集**：合成英文散文 / 中文散文 / JS 代码 / 日志 / JSON / 纯数字
  （确定性 PRNG，种子固定）＋ 仓库真实源码（`src/proxy.mjs`、`src/store.mjs`、
  `src/compress/code.mjs`、`src/tiktoken.mjs`）
- **留出集**：**不同随机种子**的同类合成语料 ＋ 仓库文档文件（`README.md`、`LICENSE`）

留出集用不同的种子，是为了让"优化后"的结果不能靠记住训练语料来蒙对。

### 优化方法

坐标下降：每个参数轮流在以当前值为中心的相对网格上搜索（±80%，32 档），
每轮把步长乘 0.75 收缩，目标函数是 MAPE（平均绝对百分比误差）。

> 网格必须以当前值为中心：如果用绝对网格，像 `cjk` 这种当前值已经超出网格上限的
> 参数就只能单向漂移 —— 第一版就踩了这个坑，导致中文语料一直停在 −42.6%。

## 4. 优化前后对比

### 训练集 / 留出集 MAPE

| | 优化前 | 优化后 | 改善 |
|---|---|---|---|
| 训练集 MAPE | 39.48% | **1.58%** | −37.90 个百分点 |
| 留出集 MAPE | 49.17% | **3.55%** | −45.62 个百分点 |

### 独立语料（`tools/calibrate.mjs`，与拟合语料无关）

| 语料 | 优化前误差 | 优化后误差 |
|---|---|---|
| english_prose | +90.6% | **+0.0%** |
| chinese_prose | −28.2% | +21.8% |
| code_js | +58.4% | **+0.8%** |
| logs | +36.3% | +5.2% |
| json | +57.5% | **−2.1%** |
| numbers | −22.7% | −22.7% |
| **整体 MAPE** | **42.94%** | **9.41%** |

### 系数变化

| 参数 | 优化前 | 优化后 | 含义 |
|---|---|---|---|
| `cjk` | 0.72 | **1.2734** | 一个汉字在 cl100k 里往往不止 1 个 token |
| `latinPerChar` | 0.29 | **0.0722** | 拉丁单词几乎总是被合并成 1~2 个 token |
| `digitPerChar` | 0.36 | 0.36 | 数字串会被切成多个 token（保持原值） |
| `punctPerChar` | 0.45 | **0.1459** | 标点大多与相邻 token 合并 |
| `newline` | 0.12 | **0.3891** | 换行在代码/日志里往往单独成 token |
| `spaceRun` | 0.1 | **0.0722** | 空格几乎总是被合并 |

## 5. 仍然存在的弱点（不做过度承诺）

- **纯数字内容仍会低估约 22%。** 估算器对数字段有"至少 1 个 token"的下限，
  而 cl100k 常把一个数字串切成 2~3 个 token。
- **短中文样本误差偏大**（+21.8%）。中文的 token 密度受分词粒度影响很大，
  小样本上波动明显。
- **这仍然是降级路径。** 默认 `exact` 模式下用的是精确分词器，
  预算决策不受影响。启发式只在词表缺失时接管。

## 6. 机器可读数据

- `docs/tokenizer-calibration.json` —— 独立语料上的误差报告 + 当前系数
- `docs/heuristic-fit.json` —— 拟合前后的系数与 MAPE（优化前后对比的原始数据）

## 7. 复现

```bash
node tools/fit-heuristic.mjs     # 拟合（确定性，可复现）
node tools/calibrate.mjs         # 独立语料校验
npm test                         # 71 个用例，含与官方 tiktoken 的逐 token id 一致性校验
```
