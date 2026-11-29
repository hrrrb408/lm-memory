# M0-A 隐私授权矩阵（路径 × 模式 × 配置态）

判定入口：`resolveRemotePolicy()`（fail-closed；唯一判定点）。`explicit` = cordis YAML `allowRemote: true` 或 settings.json 授权（含 grantedBy）；`legacy-implicit` = 无任何显式授权痕迹（**不再放行**）；`settings-only-false` = settings.json 显式 false；`degraded` = 配置缺失读取异常/损坏/未知版本/迁移冲突。

| 网络出口 | 路径键 | legacy+未配置 | legacy+settings(false) | legacy+explicit(true) | project 默认 | degraded（任意模式） |
|---|---|---|---|---|---|---|
| E1 提炼 LLM | extract | **禁止**（翻转） | 禁止 | **允许** | 禁止（需 allowRemote===true） | 禁止+审计 |
| E2 server 冲突复核 | conflictReview | 禁止（原=未禁远即发） | 禁止 | 允许（需 keyEnv/凭据来源声明） | 禁止 | 禁止+审计 |
| E3 viewer 画像 | profile | 禁止（原=有 key 即发） | 禁止 | 允许（viewer 授权门开启时） | 不适用（project 不启 viewer） | 禁止+审计 |
| E4 viewer 冲突复核（GET） | conflictReview | **不再自动外呼**（改显式触发） | 同左 | 允许（显式触发+授权） | 不适用 | 禁止+审计 |
| E5 HF 模型下载 | embed | 禁止（LM_REMOTE_DISABLED 时 allowRemoteModels=false）；有本地缓存→继续本地 | 同左 | 允许下载 | embed 默认关 | 禁止+降级纯词法+audit |
| E6/E7 回环探测/设置面板 | — | 非外发，不受管辖 | — | — | — | — |

授权表达（R1.3）：
- cordis YAML `allowRemote: true` → grantedBy `explicit-config`；
- settings.json 授权 → grantedBy `user-settings`；
- 存量 settings.json 已有 `allowRemote: true`（设置页勾选过）→ 迁移标 `legacy-settings`，继续有效；
- 旧隐式允许（无 settings + cordis 未写 true）→ **无授权**，迁移期降级禁用 + 审计事件 `remote_policy_degraded`。
