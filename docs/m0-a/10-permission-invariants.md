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
| R5-P0-01 | I3（扩展） | 撤销/收紧写入失败 → 授权不可确认态（`remote-policy.pending-revocation` + `policy-write-failed`） |
| R5-P0-02 | I2（继承层） | 项目 backend 实时合并主库 settings 明确决策（authorized-inherited / inherited-denied / inherited-unconfirmed） |
| R5-P0-03 | I5 | 真实客户端 revision 协议（expectedRevision / 409 不重提 / degraded 显式确认恢复） |
| R5-P1-01 | I1（澄清） | 全局禁远（零授权路径）≠ 单路径未授权；凭据仅随 extract 授权转发 |
| R5-P1-02 | I6 | 重定向逐跳重验；server conflictReview `redirect:'manual'` 拒 3xx |
| R5-P1-03 | I2, I6 | 绑定 = endpoint + keyEnv 成对声明；缺失字段拒绝，不从历史 Job 补足 |

## R5 定向整改补充语义（基线 29347ef；I1–I7 正文不变，以下为对既有不变量的实现级澄清与收紧）

### R5-1 撤销/收紧写入失败 → 授权不可确认态（对 I3 的扩展收紧）

`remote-policy.json` 重写失败且本次声明较旧事实源**收紧**（某路径旧允许、新不再允许）时：

1. 审计流留痕 `remote_policy_write_failed`（目标路径 + 失败原因类别 + deniedPaths）；
2. 持久标记文件 `remote-policy.pending-revocation`（紧邻事实源）落盘 → 子进程
   `resolveRuntimePolicy` 对「决策只能来自事实源」的路径一律拒绝（reason `policy-write-failed`），
   直到重写成功清除标记；settings 自身可实时复现的决策不受标记影响；
3. 宿主与用户可见：设置页 `policyWriteFailed:true` + console.error。

边界（如实声明）：**已发出的网络请求不可撤回**——本机制只阻断「此后」的授权判定；
非收紧（新增授权）写入失败不置标记：旧事实源最多维持原状（更严格方向），安全侧不劣化；
标记自身写失败时以 `marker-write-failed` 审计留痕，绝不假装安全。

### R5-2 项目 backend 继承裁决（对 I2 的逐路径澄清，方向只收紧）

继承授权的关系事实源 = 主库。项目 backend（`LM_POLICY_SOURCE` 指向主库）逐路径裁决序：

**项目独立 remoteAuthorizations**（true/false 都是决策，只覆盖自己声明的路径）＞
**主库 settings 明确决策**（撤销 → `inherited-denied`；degraded/不可读 → `inherited-unconfirmed`；
允许 → `authorized-inherited`；主 settings 在场即接管 allowRemote 兼容语义）＞
**主库 YAML（事实源实时读）** ＞ 默认拒绝。

审计流中「主库撤销继承权限」（inherited-*）与「项目独立授权」（authorized/explicit-denied）
reason 可区分，不混淆。主库目录 = 事实源文件所在目录；legacy 模式（同库）维持 R4 原语义不变。

### R5-3 设置客户端协议（对 I5 的实现要求）

真实设置客户端（plugin/client.js）必须：GET 保存 revision；POST 提交 `expectedRevision`；
成功后更新本地 revision；409 → 重新 GET 读取最新配置、**不自动重提旧配置**（UI 提示冲突）；
一切失败按服务端错误呈现（撤销失败不得显示成功）；损坏设置（degraded，revision:null）下
服务端要求显式 `confirmRecovery:true` 受控恢复，恢复后 revision 正常化。
reset 明确清空全部远程授权（含 remoteAuthorizations），宿主重放 apply 后不得重新继承 YAML。

### R5-4 全局禁远 ≠ 单路径未授权（对 I1 的澄清）

`LM_REMOTE_DISABLED=1` 仍是最外层只收紧刹车；其注入条件收敛为「零授权路径」。
任一路径授权（如仅 embed）→ 子进程不注入全局禁远，各路径由 `resolveRuntimePolicy`
实时裁决（embed 正向可用、extract 保持拒绝）；keyEnv 凭据仍仅随 extract 授权转发。

### R5-5 重定向逐跳重验与 conflictReview 禁重定向（对 I6 的补强）

- 同源重定向链的**每一跳**重发前实时重验分路径授权与凭据-端点绑定（首跳后撤销 → 后续重定向不外发）；
- server conflictReview 出口 fetch 改 `redirect:'manual'` 并拒绝任何 3xx（无业务重定向需要）；
  viewer llm 出口维持 `redirect:'error'`。

### R5-6 绑定成对声明（对 I2 × P1-04 的收紧）

「当前可信配置」的自定义端点声明必须 **baseURL + apiKeyEnv 成对在场**；缺失 keyEnv 字段 →
拒绝（`custom-endpoint-keyenv-missing`），绝不从历史 Job 的自选凭据补足。

## R6 定向收尾补充语义（基线 21f79a9；I1–I7 正文不变，以下为对既有不变量的实现级澄清与收紧）

### R6-1 收紧识别复用真实有效权限裁决（对 I3 的实现修正）

`writeConfigSource` 的收紧判定不再按「enabled:true 条目集合」差集，而是复用 `resolveRemotePolicy`
语义逐路径比较：旧事实源解析出的**有效权限** vs 新声明将产生的**有效权限**，任何路径 允许→不允许
即 `tightening=true`（自然覆盖「旧 allowRemote 授权 + 新式明确拒绝」的组合）；pending 标记落盘
逻辑与同一 tightening 判定一致化。全局禁远 `LM_REMOTE_DISABLED` 是运行时刹车，不参与收紧判定。

### R6-2 双写失败 → 进程内授权失效态（对 I3 的扩展收紧）

事实源写入失败**且** `remote-policy.pending-revocation` 标记自身写失败（双写失败）时，不得仅以
marker 是否存在判断故障：进程内置**模块级授权写入失效态**——本进程内事实源承载的路径视为不可确认
→ 拒绝（`policy-write-failed`），直到一次成功写入清除；settings 自身可实时复现的允许不受影响
（与 §R5-1 marker 语义一致）。宿主可见性复用 R5 机制（审计流 `remote_policy_write_failed` +
console.error + 设置页 `policyWriteFailed`）。

### R6-3 项目继承复用主库实际裁决（对 I2 的修正）

项目继承的 extract 分支不再重新实现旧字段放行规则：主 settings 未声明本路径时，继承基线 =
主库同一 `resolveRemotePolicy` 对「主 settings × 主事实源」的逐层合并裁决——主事实源 extract
显式决策（enabled:true/false 都是决策）**先于**旧字段 allowRemote 兼容层。外审反例：主
settings `allowRemote:true` + 主 YAML `extract.enabled:false` → 主库 explicit-denied，继承
不得返回 `authorized-inherited`。项目独立授权语义保留（项目显式 enabled:true 在自己作用域开启）。

### R6-4 reset = 六条路径有效权限明确关闭（对 I2 的收紧）

reset 落盘语义从「删除 remoteAuthorizations 键（= 未声明）」收紧为**显式全路径关闭**：
`allowRemote:false` + 全部六条路径 `remoteAuthorizations{enabled:false}`（声明即接管）。此后
宿主重放 apply 携带 YAML 新式分路径授权（含 allowRemote 兼容授予的 extract）不得在 reset 后
回退生效；重新开启须显式逐路径保存。

## R7 复验整改补充语义（基线 448784c；I1–I7 正文不变，以下为 R6 两项未决跨进程缺陷的定向收口）

### R7-1 撤销意图的 DB meta 持久通道（对 I3 的跨进程补全）

R6-2 的进程内失效态只覆盖发生写失败的进程；双写失败（事实源 rename EIO + 标记写 EIO）时盘上
无 marker，独立子进程（真实 settings.mjs 全新模块实例）按陈旧事实源继续放行——外审 R7 复验
实测复现。收口：收紧写入失败时撤销意图**同步持久化到 lm-memory 库 meta 表**
（`<事实源目录>/memory.db`，键 `remote_policy_state`，值 `{"state":"revocation-unconfirmed","since":…}`）
——与 JSON 事实源/标记文件**不同故障面**（不同文件 + SQLite 原生 VFS 不经 JS fs 写入层，
rename EIO 注入面打不到）。不可确认态判定扩展为：进程内失效态 → pending marker → **DB meta
撤销状态** → 正常裁决；一次成功写入清除 meta 状态（与 marker 同语义）。宿主可见性聚合
`revocationUnconfirmedActive`（marker ‖ 进程内 ‖ meta）接入设置页 `policyWriteFailed` 与审计
（`revocationCarrier` 记录 marker/meta 载体分布）。跨进程可见性行为级实证：真实独立子进程判定
拒绝（R7-B1）；同一长驻 project backend 后续派发可靠拒绝 + loopback stub 零新增请求（R7-B1b）。
接口核验结论（为何不选宿主级停止）：DSH `ctx.jobs`（JobRegistry.kill）只覆盖注册在宿主作业表
内的作业，插件自产的 MCP backend / detached extract helper / viewer 子进程不在其中；
插件自管 `project-backends.close()` 只覆盖 MCP backend（helper 是 detached spawn，且停止后
新请求立即重 spawn）——停止均不构成可靠跨进程撤销，故选独立失效通道。

### R7-2 revocation-unconfirmed 拦截前移到继承裁决之前（对 I2/R6-3 的顺序修正）

外审 R7 复验反例：主 settings `allowRemote:false` + 陈旧事实源 `extract.enabled:true` + 项目无
独立授权 + 事实源重写失败（marker 正常落盘）→ 主库自身拒 `policy-write-failed`，但继承分支
`inherited.allowed`（陈旧事实源显式决策进入继承基线）的提前返回发生在不可确认态检查之前 →
项目继承仍 allowed。收口：unconfirmed 拦截**前移为统一入口**（项目独立决策判定之后、主库
settings 读取之前），继承分支整体覆盖——不可确认态下陈旧事实源承载的决策（sourceExtract）
不得进入继承基线，只有 settings 自身可实时复现的决策可放行：项目独立显式决策（语义不变，
`authorized`）、主库 settings 分路径决策（`authorized-inherited` / `inherited-denied`）、主库
旧字段（经 `resolveRemotePolicy` settings-only 裁决）；其余一律 `policy-write-failed`。
R6-3 的继承裁决规则与 R5 冻结的 reason 可区分性保持不变。

### R7 实现级注意事项（跨进程元状态读取）

meta 读路径**不缓存缺席态**：库文件可能由其他进程随后创建（B1b 实证：长驻 backend 在宿主建库
前缓存缺席态会永久失明，撤销通道失效）；仅成功打开的连接按库路径缓存（autocommit SELECT
每次判定可见最新已提交状态）。

## 边界（如实声明）

- `remote-policy.json` 的新鲜度 = 最近一次插件 apply 成功。cordis 对配置变更重放 apply 是宿主契约；
  apply 内写失败在插件日志与审计流留痕（R5 起：收紧写失败额外进入授权不可确认态，见 §R5-1；
  普通写失败审计名 `remote_policy_write_failed`，R4 旧名 `remote_policy_source_write_failed` 已并入），
  子进程读到的是最近一次成功写入的声明。相较 env 快照（进程存续期内永不更新），本机制使「长驻期间
  YAML 修改」可实时生效；「宿主完全死亡且文件陈旧」是协同边界，由下一轮宿主启动收敛；
  收紧写失败窗口由 §R5-1 的持久标记独立兜底（R7 起另有 §R7-1 DB meta 跨进程通道）。
- R6-2 边界（如实声明）：已发出的网络请求不可撤回——失效态只阻断「此后」的授权判定；
  进程内失效态只覆盖发生写失败的那个进程，跨进程传播依赖持久标记；不对任意 OS 级故障
  （如目录整体不可写、磁盘故障）提供无限保证——fail-closed 方向不劣化即为契约。
- R7-1 边界（如实声明）：DB meta 通道与 JSON 事实源/标记同为盘上持久态——JS fs 与 SQLite
  同盘同介质整盘故障时无持久载体，只剩进程内语义（跨进程不保证）；已发出的网络请求不可撤回
  （只阻断此后判定）；meta 读取故障回退 marker/进程内语义（不因 meta 故障放大拒绝面），
  meta 值非法 JSON 按 fail-closed 记为不可确认（直到一次成功写入清除）。
- `LM_POLICY_SOURCE` 指向的文件与 settings.json 同在库目录治理下：能写该文件的主体本就能写
  settings.json（meta 表在库目录 memory.db 内，同一边界内，不新增攻击面）。
- 测试纪律：行为断言一律走真实函数执行 / 真实 spawn / 真实 fetch stub（loopback + 合成数据）；
  静态字符串匹配仅作辅助证据，不单独证明安全行为；测试不得注入 `LM_REMOTE_DISABLED`
  掩盖分路径授权缺陷。
