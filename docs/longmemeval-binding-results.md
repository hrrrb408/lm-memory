# 实体／关系绑定检查：冻结验证结果

**结论：不推进逐题二次核验。** 对同一份等字节补证草稿，核验在 16 道应弃答题中净救回 1 道（预定至少 2），40 道普通题未观察到误拒；但 56 道里有 54 道实际多调用一次模型。保留实验与错绑回归，不接入默认召回。

## 设计与结果

[冻结协议](longmemeval-binding-protocol.md)比较 S「等字节补证」和 G「同一份草稿＋独立核验」。每题只有一份 reader 草稿；两组的检索结果和证据相同，G 的成本额外计算。核验仅在能逐字回查某条记录时，才有资格把草稿改成固定弃答；不重写、不二次检索。

[验证清单](../tests/fixtures/longmemeval-binding-validation.json)固定为 40 道多会话可答题与 16 道应弃答题（8 道多会话）。根据已知人工取证或调试清单及会话家族排除了 74 题；它不是从未执行过的外部基准，也不是全量准确率的估计。采样可逐字节再生。

| 数据与指标 | 只补证 S | 加绑定检查 G | 实际变化 |
|---|---:|---:|---|
| 开发组可答题 | 7/12 | 7/12 | 保住上轮三道补证增益 |
| 开发组正确弃答 | 3/4 | 4/4 | 拦住网球 → 乒乓球；海报原有正确弃答不变 |
| 冻结组可答题 | 23/40 | 23/40 | 无改动、0/23 个原正确草稿被误拒 |
| 冻结组正确弃答 | 14/16 | 15/16 | 救回 1，道数未过预定门槛 |

冻结 56 对全部完成。处理状态：53 次保持、2 次直接保留已标准弃答、1 次按引文拒答；没有无效解析或核验调用故障。答题和初判同为 `glm-5.3-flash`，次级 AI 盲评覆盖唯一变化对和剩余弃答案例，与初判一致。对 23 个初判正确草稿的 **0 次误拒只是样本观察**；即使按独立二项近似，单侧 95% 上界也约 12.2%，不能据此说总体风险低于 5%。

## 两个值得记下的病例

- **救回 `031748ae_abs`：**题目问 Software Engineer Manager 带多少人，草稿用 Senior Software Engineer 带五人的记录作答。改为弃答正确。核验引文确实逐字存在，但它举的是同一错误角色的较早「四人」记录；直接支持草稿里「五人属于该错误角色」的证据其实在另一条。整包可确认角色错绑，**本次输出的单条引文没有同句锁定草稿数值**。下一版应要求引文同时锁定目标槽位、实际归属和值，而不是只证明相近实体出现。
- **未救 `09ba9854_abs`：**题目要比较到酒店的费用；草稿把到新宿站的巴士价格直接拿来和到酒店的出租车价相减，答省 $31。原记录里有车费，但没有把该报价明确绑定到题问的酒店终点。核验保留了它，盲评仍判错。不要把此例写成「原文根本没有巴士价格」；真正缺的是这笔报价与所问行程的对应。

## 成本与决定

供应商返回的用量按请求哈希对回 56 次 reader、54 次核验、57 次评委调用。核验额外输入 **117,941 token**（reader 本身 91,377 token；不计评委，输入合计约 **2.29 倍**），核验输出 1,655 token。核验调用耗时 p50 **1.62 秒**、p95 **4.91 秒**（并发条件下实际墙钟时间，非线上端到端）。用这个成本只救回 1 道，不值得每题多走一遍。

保留**等字节补证**和边界用例；如继续研究，优先试 reader 在**同一次**回答前生成可回查的「所问对象／关系／值／来源」绑定，或者只对有明确错绑风险的回答触发核验。两个方案择一先做开发，不在这 56 道上调提示再把原成绩当验证，也不自动推广。Windows／Desktop 真机发版验收仍是一条独立的工作线。

## 复现与证据

- [开发逐题](evidence/longmemeval-binding-development.json)、[冻结逐题](evidence/longmemeval-binding-validation.json)、[盲评分和请求成本](evidence/longmemeval-binding-verification.json)。报告不保存全量提示或任何凭据。
- [抽样脚本](../scripts/eval/longmemeval-binding-sample.mjs)、[冻结核验器](../scripts/eval/longmemeval-binding-gate.mjs)、[模型配对 runner](../scripts/eval/longmemeval-binding-run.mjs)、[契约测试](../tests/longmemeval-binding.test.mjs)。配对报告记录基准、脚本、夹具和每题 reader 输入的 SHA-256。

```sh
node scripts/eval/longmemeval-binding-sample.mjs --dataset "$LM_LME_DATA" --archive "$ARCHIVE" --check
node --test tests/longmemeval-binding.test.mjs
```

模型复跑需显式提供已授权的 `BENCH_API_KEY`、`BENCH_LLM=glm-5.3-flash`、`BENCH_BASE_URL=https://open.bigmodel.cn/api/coding/paas/v4` 和每阶段新建的 `BENCH_CACHE_DIR`。参数为 `development DATA BASELINE DEV_FIXTURE OUT DEV_QA DEV_EVIDENCE` 或 `validation DATA BASELINE VALIDATION_FIXTURE OUT PASSED_DEV`；后者要求通过的开发报告和完全相同的实现哈希。历史记录只作为输入参照，独立盲审结果不冒充远程模型准确率。
