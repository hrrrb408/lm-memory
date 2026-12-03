# M0-A 权限不变量（I1–I7）—— 契约冻结

- 状态：**契约冻结**（M0-A 第四轮外审整改，基线 6c21566）
- 效力：本文件是 lm-memory 远程授权子系统的行为契约。任何后续改动（重构、新路径、新事实源）不得违反
  I1–I7 任何一条；新增能力必须先在此登记对应不变量或证明其不触及。
- 测试锚点：`tests/permission-invariants.test.mjs`（每条不变量有编号映射的行为级测试），
  历史回归见 `tests/remote-gate.test.mjs`（M1–M11 验收矩阵）。

## 不变量

### I1 环境变量不能独立授予或恢复已撤销权限

环境变量不是授权来源，也不是授权的存储介质。

- `LM_REMOTE_ALLOWED`：已废除，任何代码路径永不消费（T5）。
- `LM_REMOTE_PATHS`：本轮废除其「独立正向授权能力」。它不再是任何授权语义的载体：既不放行，
  也不收紧，子进程侧彻底不读取。历史进程残留的该变量不构成任何路径的授权。
- `LM_REMOTE_DISABLED=1`：唯一的 env 语义，且方向只收紧（全局禁远刹车）。它压倒一切允许态，
  但它的缺席永不等于放行。
- `LM_POLICY_SOURCE`：本轮新增，仅携带「可信事实源文件的路径」，不携带任何授权内容。
  授权内容由子进程在每次判定时实时读取该文件获得。指向何处是部署信息，不是授权。

### I2 当前明确拒绝 > 旧版授权 / YAML 快照 / 历史 Job

按路径逐条裁决，优先级从高到低（`settings.mjs resolveRemotePolicy`）：

1. settings.json 对该路径的**显式决策**（`remoteAuthorizations.<p>` 条目在场，`enabled:true` 或
   `enabled:false` 都是决策）——`enabled:false` 即「当前明确拒绝」，压倒下方一切；
2. 可信事实源（YAML 声明经事实源实时确认）对该路径的显式决策；
3. 旧字段 `allowRemote:true` **仅对 extract 路径**、且仅在**不存在任何新式 extract 路径决策**
   （settings 与事实源均未声明 extract）时，作为兼容授权继续有效；
4. 其余一律默认拒绝（fail-closed）。

历史 Job 文件内的声明（如 `job.llm.allowCustomEndpoint`）不是当前决策：端点/凭据绑定一律以
**当前可信配置**（事实源 `llm` 声明）为准，旧 Job 不得借历史声明创建新授权（I2 × P1-04）。

### I3 授权事实源不可读 / 异常 / 无法确认 → 拒绝远程

两份事实源，任一异常按下列语义处理：

- `settings.json`：缺失 = 合法状态（YAML 层接管）；损坏 / 未知版本 / 字段无效 / 读取失败 =
  `degraded`，全部远程路径拒绝，且不回退任何历史正向授权。
- `remote-policy.json`（本轮新增的 YAML 授权事实源，插件每次 apply 实时重写）：
  文件缺失（配置源从未建立或被移除）、JSON 非法、schema 版本不符、字段非法 —— 一律视为
  「无法确认 YAML 层决策」，相关路径拒绝（fail-closed，reason `config-source-unavailable` /
  `config-source-invalid`）。**绝不**回落到历史 env 快照或上次成功读取的缓存值。

### I4 安全事务基础设施不可用 → 不得降级为无锁授权写入

settings.json 的一切授权变更（保存 / 撤销 / 迁移 / 重置）必须经配置事务
（`mutateSettingsTx`：SQLite 文件锁跨进程互斥 + 锁内重读 + revision 单调递增 + 唯一 tmp +
原子替换）。文件锁模块不可用（Host 无 `node:sqlite`、模块加载失败、SQLite 不可用）时，
配置事务**整体拒绝**（`ok:false, error:lock-unavailable`），禁止授权变更——绝不降级为无锁写入。
读路径不受限（fail-closed 只约束写）。持锁进程崩溃由 OS/SQLite 释放锁，无陈旧锁抢占。

### I5 过期 revision 不得覆盖较新用户决策

- settings.json 落盘携带单调递增 `revision`；设置 API 响应携带当前 revision。
- 一切更新（保存 / 重置）必须提交 `expectedRevision`；与落盘 revision 不符 → 409 conflict 拒绝，
  旧读者不得覆盖新决策（乐观并发）。重试语义：重新 GET → 基于最新状态重新提交。
- `reset` 明确清空全部远程授权（`remoteAuthorizations` 不保留旧值），同样受 revision 约束。

### I6 实际网络请求及重试前检查当前授权与凭据绑定

- 每一次实际外呼（含同一次业务动作内的每次重试尝试）发出前，实时重验：
  ① 分路径授权（`resolveRuntimePolicy`：settings × 事实源，实时读）；
  ② 凭据存在性（env 来源，无隐式兜底）；
  ③ 凭据-端点绑定（可信表 / loopback 例外 / 事实源声明的自定义端点）。
- 派发侧（server→helper）与执行侧（helper 自身）双重复核；撤销在两次尝试之间生效即被拦截。
- HF 模型下载：`hfPipeline` 每次初始化（含失败后重试）前重查 embed 路径授权；未授权 →
  收口为仅本地缓存（`allowRemoteModels=false`），零网络下载尝试。
- 重定向不得绕过凭据-端点绑定：外呼不信任自动跟随；每一跳重新过绑定校验后才可携带凭据继续。

### I7 项目作用域不明确 → 不得回退全局库读写

settings.json 损坏（degraded）且项目模式声明无法从可信来源确认（cordis YAML 未显式
`projectMemory:true`）时，插件进入 **restricted 受限状态**：不启动 legacy 全局库采集/写入/服务，
绝不把「配置损坏」静默降级为 legacy 全局库读写。受限状态在设置 API 响应中可见
（`restricted:true` + 原因），修复 settings.json 后恢复正常。

## 不变量 × 场景映射（P0/P1 整改项）

| 整改项 | 不变量 | 核心机制 |
| --- | --- | --- |
| P0-01 | I1, I3 | `remote-policy.json` 实时事实源取代 env 快照；`LM_REMOTE_PATHS` 废除 |
| P0-02 | I2 | `resolveRemotePolicy` 显式拒绝优先裁决序 |
| P0-03 | I4 | `mutateSettingsTx` 锁不可用 → fail-closed 拒绝写 |
| P1-01 | I5 | settings API revision / `expectedRevision` / reset 清空授权 |
| P1-02 | I1, I6 | 真实 project backend 集成测试（主撤销 / 项目独立 / 仅 embed） |
| P1-03 | I6 | `hfPipeline` 前置 embed 授权重查（含失败重试） |
| P1-04 | I2, I6 | 端点绑定以事实源 `llm` 声明为准；自定义端点默认 HTTPS；重定向逐跳校验 |
| P1-05 | I7 | restricted 受限状态，不回退 legacy 全局库 |

## 边界（如实声明）

- `remote-policy.json` 的新鲜度 = 最近一次插件 apply 成功。cordis 对配置变更重放 apply 是宿主契约；
  apply 内写失败会在插件日志与审计流留痕（`remote_policy_source_write_failed`），子进程读到的是
  最近一次成功写入的声明。相较 env 快照（进程存续期内永不更新），本机制使「长驻期间 YAML 修改」
  可实时生效；「宿主完全死亡且文件陈旧」是协同边界，由下一轮宿主启动收敛。
- `LM_POLICY_SOURCE` 指向的文件与 settings.json 同在库目录治理下：能写该文件的主体本就能写
  settings.json，威胁模型内不新增攻击面。
- 测试纪律：行为断言一律走真实函数执行 / 真实 spawn / 真实 fetch stub（loopback + 合成数据）；
  静态字符串匹配仅作辅助证据，不单独证明安全行为；测试不得注入 `LM_REMOTE_DISABLED`
  掩盖分路径授权缺陷。
