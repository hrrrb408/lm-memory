# M0-A 隐私授权矩阵（路径 × 模式 × 配置态）

> R2 一审整改后与实现全量对齐（实现：`plugin/lib/settings.mjs resolveRemotePolicy` / `resolveRuntimePolicy`；测试：`tests/remote-gate.test.mjs` R1a-R1f/T2a/T2c/T3/T4/T5/E5d-g）。

## 判定语义（唯一入口 resolveRemotePolicy(config, state, path)，优先级从高到低）

1. **全局禁远**：进程 env `LM_REMOTE_DISABLED=1` → 一切路径拒绝（reason=`remote-disabled`），优先于任何分路径允许（含 extract）；
2. **degraded**（settings.json 读取异常/损坏/未知版本/未来版本迁移冲突）→ 一切路径拒绝（reason=`settings-degraded`）；
3. **extract**：`allowRemote===true`（旧字段映射，cordis YAML 或 settings.json）**或** `remoteAuthorizations.extract.enabled`；
4. **其余白名单路径**（conflictReview/profile/dream/embed/viewerRemote）：仅 `remoteAuthorizations.<path>.enabled===true`，各路径独立、互不牵连，旧字段**不映射**；
5. **白名单外路径**一律拒绝（reason=`unknown-path`），防未来新增路径漏治理。

## 授权事实源与传递通道

| 通道 | 事实源 | 生效位置 | 时效 |
|---|---|---|---|
| settings.json | `allowRemote`（extract）+ `remoteAuthorizations`（分路径，per-path grantedBy/grantedAt） | 插件（mergeConfig 接管 YAML）与子进程（resolveRuntimePolicy 实时读） | **实时**（撤销即时生效，无需重启） |
| cordis YAML | `allowRemote: true` / `remoteAuthorizations` | 插件进程；子进程经 shim/spawn 注入的 `LM_REMOTE_PATHS` 正向通道传递 | 下次插件启动（shim 每次宿主启动重写） |
| 系统刹车 | `LM_REMOTE_DISABLED=1` | 全部进程（shim 未授权注入 / childEnv 宿主禁远继承 / 手动 env） | 进程生命周期 |

已废除：`LM_REMOTE_ALLOWED` 正向凭证（R2 整改）——viewer/server 均不再消费；历史 env 残留不构成放行（T5 断言）。

## 路径 × 授权态矩阵

`explicit` = cordis YAML 显式写或 settings.json 显式授权；`legacy-implicit` = 无任何显式授权痕迹（**不放行**）；`degraded` = 配置读取异常/损坏/未知版本/迁移冲突。

| 网络出口 | 路径键 | 仅旧 allowRemote:true | 仅 remoteAuthorizations.<path>:true | 全局禁远 LM_REMOTE_DISABLED=1 | degraded（任意模式） |
|---|---|---|---|---|---|
| E1 提炼 LLM | extract | **允许**（grantedBy=explicit-config/legacy-settings/user-settings） | 允许（remoteAuthorizations.extract） | 禁止 | 禁止+审计 |
| E2 server 冲突复核 | conflictReview | **拒绝**（旧字段不映射；审计 conflict_review_blocked_unauthorized） | 允许 | 禁止 | 禁止+审计 |
| E3 viewer 画像 | profile | **拒绝**（POST /api/profile/refresh 显式触发≠授权，降级空画像） | 允许 | 禁止 | 禁止+审计 |
| E4 viewer 冲突复核（GET） | conflictReview | **拒绝**（不再自动外呼；verdict 全 null） | 允许 | 禁止 | 禁止+审计 |
| E5 HF 模型下载 | embed | **拒绝**（allowRemoteModels=false → 降级纯词法 + audit embed_remote_blocked）；双模型已本地缓存 → 继续本地（不受授权影响） | 允许下载 | 禁止（同左） | 禁止+降级+audit |
| E6/E7 回环探测/设置面板 | — | 非外发（127.0.0.1），不受本矩阵管辖 | — | — | — |
| dream（后台巩固） | dream | 拒绝（路径键已预留，当前无外呼实现） | 预留（enabled 可写，当前无消费点） | — | — |

## 凭据与授权的关系（有凭据 ≠ 有授权）

- 凭据仅 env 来源（keyEnv 按名转发；childEnv 白名单）；`credentials.yaml` 兜底直读已关闭。
- **有凭据无授权 → 不外发**：helper 收到 LM_REMOTE_DISABLED=1（childEnv 由 resolveRuntimePolicy 判定）→ `extract_skipped_remote_disabled`，job 保留；server conflictReview 同理。
- **有授权无凭据 → 不外发**：无 key → `extract_skipped_no_key` / viewer llm 返回空。
- 合成随机凭据全值扫描（T4d）：完整提炼链路后 MEM_DIR 全部落盘文件字节级零泄漏（不依赖已知密钥格式正则）。

## 授权撤销（T5）

- **实时门**：viewer/server 每次外呼前 resolveRuntimePolicy 实时读 settings.json——撤销即时生效，无需重启（T5b）。
- **重启链路**：撤销后重启 Worker/server，派发被 `dispatch_blocked_remote_disabled` 拦截、零 fetch、job 保留；恢复器与通知入口同一判定，不继承失效授权（T5a）。
- **历史 env 不放行**：`LM_REMOTE_ALLOWED` 已废除；`LM_REMOTE_PATHS` 由插件按「settings 接管后」的当前授权合成，撤销后新 spawn 不携带已撤销路径。
- **边界（不可撤回性）**：授权生效期间**已外发的内容**（已发送到远程模型的消息、已完成的模型下载）**不可撤回**——撤销只阻断后续外呼；审计流保留已发生外呼的事件记录（extract_done/job_dispatched 等）供事后核对。

## 环境隔离边界（T4 实测记录）

- 子进程 env 白名单（childEnv 单一事实源）剥离 HOME/USERPROFILE/DSH_HOME 与一切未声明变量；进程级断言（T4a）。
- **HOME 剥离 ≠ OS 文件访问隔离**：macOS 下 `os.homedir()` 在 HOME 缺失时经 getpwuid 回退到真实用户目录（T4a 实测记录），同 uid 进程对 `~/.dsh/.credentials.yaml` 仍有 OS 层读能力。结构性防线是「代码不读」（C1：三处兜底直读已删除 + 零泄漏扫描），**OS 层强制隔离必须由沙箱/netns 提供**（T8 Linux netns 证据：`--network none` 下 IPv4/IPv6/DNS 全断、loopback 可用、子进程继承）。
- 测试环境显式独立 HOME/DSH_HOME/LM_MEMORY_DIR/模型缓存；embed 前提防弹（E5b 前置断言缓存解析位置非空校验）。
