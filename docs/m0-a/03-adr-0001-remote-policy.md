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
