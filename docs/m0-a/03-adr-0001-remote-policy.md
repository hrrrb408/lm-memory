# ADR-0001：远程授权默认禁止与显式授权字段（M0-04/M0-05）

- 状态：Accepted（M0-A 分支 m0-a）
- 日期：2026-11-29
- 决策人：瑞邦（终审任务书 4.2/4.3 授权）

## 背景

v0.19.8 中远程授权语义不对称：legacy 模式未配置=默认允许外发（严格 `===false` 才拦），projectMemory 模式默认禁发（严格 `===true` 才放行）；三布尔键在 settings.json 存在时无条件整体接管；helper 存在 credentials.yaml 隐式兜底直读；子进程全量继承 HOME 等环境变量。终审 12 条原始发现中 #3/#5/#8/#10/#11 与此直接相关。

## 决策

1. **fail-closed 统一**：新增 `resolveRemotePolicy()` 作为唯一远程授权判定入口，两种模式默认值统一为禁止；配置任何异常（缺失/损坏/读取失败/未知版本/迁移冲突）一律按禁止处理并写审计事件。
2. **显式授权字段**：新增 `remoteAuthorizations`（按路径枚举：extract/conflictReview/profile/dream/embed/viewerRemote），带 grantedAt/note；旧 `allowRemote: true` 映射为 extract 路径授权；**旧隐式允许不迁移为授权**——迁移时降级禁用并记录。
3. **凭据来源显式化**：`credentialSources` 白名单（默认空=无凭据）；credentials-yaml 来源默认关闭；子进程 env 最小白名单（PATH/LM_MEMORY_DIR/显式 keyEnv；HOME 仅 credentials-yaml 显式开启时转发）。
4. **全出口挂接**：每个网络路径出口必须调用 resolveRemotePolicy，白名单外路径默认拒绝（防未来新增路径漏治理）。

## 备选与否决

- 否决「仅修 legacy 默认值」：不解决多路径各自为政与隐式凭据通道；
- 否决「删除三布尔键」：破坏既有用户 settings 兼容（任务书要求保留已明确授权功能）；
- 否决「配置损坏时回退默认配置文件」：回退语义复杂且易静默启用，违反 fail-closed。

## 影响

- 行为变更（兼容性）：legacy 用户升级后，若从未写过 settings.json，提炼外发将**从默认允许变为默认禁止**，需显式开启——这是本决策的目的（任务书 4.2「不得将旧版隐式允许当作明确授权」），迁移说明与降级审计事件必须显著。
- settings.json 新键向后兼容读取；旧键语义不变（allowRemote 继续作为 extract 授权）。
- 测试：新增 12 情形矩阵 + 基线套件不回归。

## R3 二审整改增量（P0-01/P0-02/P0-03：历史 env 不复活撤销 × 异常 fail-closed × 配置事务）

**优先级契约（代码注释与本文档双写，实现：settings.mjs resolveRuntimePolicy/mergeConfig）**：

> ① 全局紧急禁远 `LM_REMOTE_DISABLED=1`（只收紧）＞ ② 当前配置分路径状态（settings.json 在场且合法，声明即接管）＞ ③ YAML 显式授权（子进程经 LM_REMOTE_PATHS 正向通道获知，仅 settings 正常不存在时生效）＞ ④ 历史 env（仅收紧，绝不开启任何路径）＞ ⑤ 默认禁止。

- **历史 env 不得覆盖当前撤销（P0-01）**：`LM_REMOTE_PATHS` 降级为「插件代传的 YAML 快照线索」——仅在 settings.json **正常不存在**时承载 YAML 显式授权；settings 在场（无论内容）即由当前配置独家裁决，env 绝不开启任何路径。撤销的真相源 = 当前配置（settings/YAML 合并结果），与插件侧 mergeConfig 逐字段对齐。
- **配置异常 fail-closed（P0-02）**：非法 JSON / 未知 schema / 字段无效 / 读取失败 / 迁移冲突（未来版本）→ `readSettings` 一律返回 `degraded:true` → 全部远程路径拒绝，且不回退任何历史正向授权（env 快照一并失效）。**配置正常不存在 ≠ 配置异常**：前者允许可信 YAML 授予 extract。异常态下 mergeConfig 只强制远程开关关闭；模式开关（projectMemory 等）沿用 YAML 声明——异常≠用户全关，静默翻转模式会让写入换库。
- **配置事务协议（P0-03）**：迁移（migrateLegacyGrant）、设置保存/撤销（saveSettings）、设置页重置共用同一跨进程配置事务 `mutateSettingsTx`：文件锁（复用 server/file-lock.mjs 的 SQLite BEGIN IMMEDIATE，锁持有者崩溃由 OS 释放）＋ 锁内重读（决策基于临界区内最新落盘状态）＋ revision 单调递增（乐观并发检查 `expectedRevision`）＋ 唯一 tmp 名＋陈旧 tmp 清扫（残留不复活为最新写入）。边界（如实声明）：文件锁只约束「取锁的写者」；库内全部写路径统一走本事务消解交错，不取锁的野蛮写者超出 POSIX rename 无 CAS 的防御边界。
