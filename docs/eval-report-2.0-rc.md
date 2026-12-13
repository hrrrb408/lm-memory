# lm-memory 2.0 RC 评测报告（如实登记版）

> 状态：RC 冻结时点（2026-12-13，iip1 HEAD 对应 2.0.0-rc.1 包）。
> 原则：只登记**真实运行过的评测**；未运行的如实登记为待运行，不虚报。

## 一、已完成的真实评测（本仓研究链，全部可复现）

| 评测 | 语料/口径 | 结果 | GO 判定 | 记录位置 |
|---|---|---|---|---|
| R0-LEX 检索基线 | 111 查询，词法形态（FTS trigram+LIKE+二元组） | recall 基线冻结（对照锚） | 冻结基线 | docs/research/lm-memory-2.0/r0-lex/ |
| POC-02 G2 事件分割 | 24 会话合成语料，327×2 查询×4 策略（B0/B1/B2/B2v） | B2v recall@5 +9.8pp vs B0，p=1.2e-4；B1 @10 显著差于 B0（-3.7pp p=0.0044） | **GO**（宿主信号切分） | poc-02/07-g2-verdict.md |
| POC-03 动态激活 | 合成时间轴回放+两杠杆单点实验 | 窗口感知 grace+去重续租 GO（08 约束 C1-C6 登记为落地前提） | **GO**（两杠杆） | poc-03/05、07、08 |
| POC-04 多证据聚合 Pilot | 合成语料 100 查询配对（混合形态：50% 基线可达+50% 仅聚合可达），K=5 同预算 | baselineB 0.500 vs groupA 1.000，uplift=100%，z=7.07，p≈1.16e-11；防线②⑤行为级绿 | **GO 方向验证**（Pilot 规模） | tests/poc04-pilot.test.mjs+aggregate-rank.mjs |
| 安全专项 | 鉴权八项（双凭证/预检/伪凭证/非法 Origin）/防复活/重学授权/限定 Purge/迁移门 fail-closed/文件权限 | 全绿（contracts 套件 396+ 内） | 通过 | tests/sec-port-auth、m6-window-grace、m5-merge-rank 等 |

## 二、已运行但属工程验收（非认知评测）

- 全量套件 15/15（含 contracts 396 行为断言——全部 MCP 调用级）。
- 真实进程故障注入：SIGKILL 于迁移窗口/消费中断三注入点/锁忙 CAS 重试。
- 双实例竞争：BEGIN IMMEDIATE 互斥（失效消费锚/队列锁）。

## 三、待运行（如实登记，不虚报）

| 评测 | 状态 | 阻塞点 |
|---|---|---|
| LongMemEval | 未运行 | 需评测基建（数据集下载+Reader/Judge 配置）与资源批准（付费 LLM 调用） |
| LoCoMo | 未运行 | 同上 |
| LM-CogBench | 未运行 | 同上 |
| POC-04 Confirm 扩量 | 未运行 | Pilot GO 后扩量至独立确认集（40 会话+多证据查询全量） |

**说明**：外部标准评测需真实数据集与 LLM 调用资源（属人工审批边界 §十一.4），本 RC 的认知能力验证以自研专项评测（上表一）为证据；运行外部评测属 RC 后续批准事项。

## 四、与 v0.19.9 的评测对比

v0.19.9 无系统性评测链（hardening 验收为主）。2.0 新增可复现评测链：POC-02/03/04 全部带原始数据与复现脚本（研究仓 docs/research/lm-memory-2.0/）。

## 五、RC 安装包

- `dsh-lm-memory-2.0.0-rc.1.tgz`（GOAL-FINAL 修复 files 后重打包）
- SHA256: `6109d772d0265dc3f3f402ff7a17665b06ba4282013a704ef0fcf3ee7d5f4925`
- 构建命令：`npm pack`（iip1 worktree @ 2.0.0-rc.1 版本标记提交）
