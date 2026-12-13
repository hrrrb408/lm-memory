# M0-A 独立验收报告

分支 m0-a 提交链：`df70d65`（文档+基线）→ `62bdede`（主体实现）→ `a8b9408`（审计时序）→ `9128d0b`（轮询窗口）→ `65768c0`（缓存解析单一化）→ `57b8e30`（双分支降级留痕）。未 push、未发布、未部署、未升级生产插件、生产记忆库零接触。

## 验收结果（lead 独立复核，非实现方自报）

| 项 | 结果 |
|---|---|
| 新测试 remote-gate 15/15 | ✔（lead 环境复跑） |
| 全套件 15 套件 PASS 无 FAIL（基线不回归） | ✔（lead 环境复跑，exit=0） |
| 降级留痕双分支 | ✔ lead 环境实证 `embed_degraded transformers-unavailable` +501ms 落盘；实现方环境实证 `embed_remote_blocked` |
| 缓存解析旁路封堵 | ✔ localModelPath 收编进受治理 cacheDir（第二默认解析位，真实治理旁路）+ 测试擦除 HF_* 五变量 + 前提断言（缓存目录为空才开跑）；污染注入复现（预置 populated 缓存）仍 15/15 |
| 隐式 credentials.yaml 读取 | ✔ 三处（helper/server/viewer）全部默认关闭，env-only |
| 子进程环境白名单 | ✔ child-env.mjs 单一事实源（HOME/USERPROFILE 默认剥离，keyEnv 条件转发，LM_* 显式）；task-recall worker env:{} 标杆保持 |
| job/候选文件 0600 | ✔（含 dispatchJob staged 重写与 helper rev 写回两处不变量补齐） |
| guards 防线 | ✔ 零改动（红线自查） |
| 显式授权路径可用性 | ✔ E1b/refresh-e2e/extract-jobs-e2e 全链路仍通（cordis YAML true → grantedBy=explicit-config） |

## 实现中捕获的缺陷（超出规格的收益）

1. **E5 治理旁路**（新发现）：禁远开关不看 transformers 模型下载（allowRemoteModels 只看缓存）；且 `localModelPath` 默认指向包目录 models/ 构成第二解析位旁路——均已封堵。
2. **transformers import 失败分支静默降级**（既有缺陷，终审发现 #5 同类）：补 `embed_degraded` 审计，静默降级清零。
3. **mergeConfig 读取异常 fail-open**（P1-08 实测确认）：改 degraded fail-closed。

## BLOCKED 项

- **进程级强制网络隔离证据**：macOS sandbox-exec SBPL 五种 profile 语法均被拒（deny network* 与 loopback 任意端口放行不可同时表达）——按任务书标记 BLOCKED，零采样不充数（终审发现 #11）。证据与尝试记录：`07-network-isolation-evidence.json`。REAL-ENV 补充建议：物理断网/系统防火墙白名单环境复跑。

## 交付物索引

| 交付物 | 位置 |
|---|---|
| 需求/威胁模型/ADR | docs/m0-a/01-requirements.md、02-threat-model.md、03-adr-0001-remote-policy.md |
| 行为基线 | docs/m0-a/baseline-test-run.log（15 套件 PASS @ b9f69fa） |
| 缺陷复现测试 | tests/remote-gate.test.mjs（红灯 14/15 失败 → 绿灯）+ 6 个既有测试文件同步 |
| 代码修改 | 62bdede 22 文件 +606/−57；后续 4 commit 修复 |
| 隐私授权矩阵 | docs/m0-a/04-privacy-auth-matrix.md |
| 凭据来源清单 | docs/m0-a/05-credential-inventory.md |
| 网络隔离证据 | docs/m0-a/07-network-isolation-evidence.json（BLOCKED，5 次尝试记录） |
| 兼容性与迁移 | docs/m0-a/06-compat-migration.md |
| 完整 diff | `git diff b9f69fa..57b8e30`（分支 m0-a） |
| 设计考据 | 研究目录 docs/m0-a/design-material.md（160 行改动点清单） |

## 遗留

- pnpm-lock.yaml 未提交（与本变更无关，有意排除）；
- 12 条终审发现映射与 M0 全清单见研究目录 poc-01-r3/final-review-findings.md、m0-backlog.md；
- 等待外审。通过前不合并 main、不发布。
