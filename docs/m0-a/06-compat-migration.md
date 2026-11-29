# M0-A 兼容性与迁移影响说明

## 行为变更清单（升级 b9f69fa → m0-A 合并后）

| 用户画像 | 升级前行为 | 升级后行为 | 需要的动作 |
|---|---|---|---|
| 从未写过 settings.json、cordis 未写 allowRemote（旧版隐式允许提炼外发） | 提炼外发**默认允许** | **默认禁止**，审计流出现 `remote_policy_degraded` | 需远程提炼的用户：设置页勾选（grantedBy=user-settings）或 cordis 写 `allowRemote: true`（explicit-config） |
| settings.json 存在且 allowRemote: true（设置页勾选过） | 允许 | **继续允许**（迁移标 grantedBy=legacy-settings，字段落盘） | 无 |
| cordis YAML 显式 allowRemote: true | 允许 | 继续允许（explicit-config） | 无 |
| settings.json allowRemote: false | 禁止 | 禁止（不变） | 无 |
| viewer 手动 `node viewer.mjs` 启动（无 LM_REMOTE_DISABLED） | 有 key 即可外发画像/复核 | 无显式授权门 → 不外发；GET /api/conflicts 不再自动触发复核 | 需要时显式开启授权门/显式触发复核 |
| 禁远但无嵌入模型缓存 | 仍会连 huggingface 下载（E5 漏洞） | 不下载，降级纯词法 + audit `embed_remote_blocked`；有缓存则继续本地 | 需语义嵌入的用户预置缓存或显式授权 embed |
| credentials.yaml | env 无 key 时兜底直读 | 默认不读；`credentialSources` 显式声明后才读 | 依赖兜底的用户需显式声明来源 |

## 不变的部分

- 既有三布尔键语义（allowRemote true/false 显式值）与 settings.json 文件格式兼容（新字段向后兼容读取）；
- guards（checkSecret/外发脱敏）语义不变；
- 本地功能（召回/图谱/修正/遗忘/休眠/Viewer 本地 API）全部不变；
- task-recall 本地读保持可用（与远程开关解耦的决策仅记录注释，行为不变）。

## 迁移机制

- 读旧 settings.json：`allowRemote===true` 且无 grantedBy → 自动落盘 `grantedBy:"legacy-settings"`（视为设置页明确授权的历史延续）；
- 无 settings.json + cordis 无显式 true → 不迁移任何授权，降级事件入审计流（changes.jsonl），提示开启方式；
- 配置 schema version：缺失或 ≠1 → 按损坏处理（fail-closed），未来 schema 演进时在此分支做真实迁移。
