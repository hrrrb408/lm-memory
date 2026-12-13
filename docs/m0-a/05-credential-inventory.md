# M0-A 凭据来源清单与子进程环境白名单

## 凭据来源（credentialSources 白名单语义）

| 来源 | 默认 | 授权范围 | 消费点 |
|---|---|---|---|
| `env`（keyEnv 指向的进程变量） | 按需（keyEnv 配置即启用；键名须 `/^[A-Za-z_][A-Za-z0-9_]*$/`） | 仅对应路径（extract/conflictReview），且须路径授权成立 | helper fetch Authorization；server resolveReviewKey |
| `credentials-yaml` | **关闭**（M0-05 核心：三处兜底直读全部移除） | 仅显式声明后，且 HOME 恰在此时转发 | 原三处：helper :58、server :504、viewer :38 |
| 未声明任何来源 | — | 无凭据 → 远程路径必然 fail-closed | — |

凭据-端点绑定（server/llm-providers.mjs 单一事实源）：`zai-coding-cn → https://open.bigmodel.cn/api/coding/paas/v4 + ZAI_CODING_CN_API_KEY`；`deepseek-official/deepseek-api-key → https://api.deepseek.com/v1 + DEEPSEEK_API_KEY`；`agnes → https://apihub.agnes-ai.com/v1 + AGNES_API_KEY`。凭据只随对应 provider 的请求发出，无全局 key 池。

## 子进程环境白名单（server/child-env.mjs 单一事实源）

| 变量 | 保留条件 |
|---|---|
| PATH | 恒留（node/工具解析） |
| LM_MEMORY_DIR | 恒留（由调用方注入目标库路径） |
| LM_JOB_OWNER | helper 保留（租约断言） |
| LM_REMOTE_DISABLED | 恒留（系统级禁外发刹车；未授权/宿主禁远时显式注入） |
| LM_REMOTE_PATHS | 插件→子进程的 YAML 快照正向通道（settings 接管语义合成；取代已废除的 LM_REMOTE_ALLOWED）。**R3 语义降级：仅 settings.json 正常不存在时承载 YAML 显式授权（③层）；settings 在场/异常时绝不开启任何路径（仅收紧线索）——撤销后历史清单不复活授权（P0-01，M1）** |
| LM_EMBED / LM_EMBED_CACHE | embed 路径需要时 |
| SystemRoot / COMSPEC | win32 恒留 |
| LM_LLM_BASE / LM_LLM_MODEL | 仅显式模型覆盖配置时 |
| keyEnv 指向变量 | 仅对应路径获授权时 |
| HOME / USERPROFILE | **默认剥离**；仅 credentials-yaml 来源显式开启时转发（os.homedir() 兜底在此条件下才指向真实 HOME） |
| 其余全部继承变量 | 剥离（终审发现 #10：DSH_HOME 等不隐式传递） |

适用 spawn 点：server spawnHelperJob、plugin spawnViewer（R2 整改收敛：viewer 进程不再持有宿主全部 `*_KEY`）、viewer spawn server、projectServerEnv（同源实现）。task-recall worker 维持 `env:{}` 标杆不变。

## 网络出口统计表（R2 整改 T7；与 design-material §1 出口清单对应）

### 外网出口（受分路径授权治理，默认全部禁止）

| 出口 | 路径键 | 治理门 | 授权判定点 | 禁止时行为 |
|---|---|---|---|---|
| E1 提炼 LLM `BASE/chat/completions` | extract | resolveRemotePolicy（插件派发）+ **helper boot 门 + 每次外呼（含重试）前实时重验（R3）** + keyEnv 白名单 + **凭据-端点绑定（R3）** | dispatchExtraction / dispatchJob（R3 派发前复核）/ spawnHelperJob / helper（boot + 每次 attempt） | 不写 job / dispatch_blocked_unauthorized / extract_blocked_unauthorized / extract_revoked_mid_run / extract_endpoint_binding_rejected；job 一律保留 |
| E2 server 冲突复核 | conflictReview | LM_REMOTE_DISABLED + resolveRuntimePolicy('conflictReview') + **每次外呼（含重试）前实时重验（R3）** + **凭据-端点绑定（R3）** | reviewConflictsAsync（policy → binding → key → 每次 attempt 复核） | conflict_review_blocked_unauthorized / skipped_endpoint_binding / skipped_no_key / revoked_mid_run |
| E3 viewer 画像 | profile | resolveRuntimePolicy('profile')（实时，**每次外呼前重验（R3）**） | llm(prompt,'profile') 每次 attempt | 降级空画像，零外呼 |
| E4 viewer 冲突复核 | conflictReview | **GET /api/conflicts 永不复核（R3，零外呼）**；显式 POST /api/conflicts/review：授权门+凭据门+每次 attempt 实时重验 | conflictCandidatesReviewed（唯一复核入口） | 列表只回显缓存结论；显式复核降级 verdict=null + conflict_review_manual 审计 |
| E5 HF 模型下载 | embed | resolveRuntimePolicy('embed') → allowRemoteModels | memory-server hfEnv 块 | embed_remote_blocked / 加载失败审计，降级纯词法 |

### 本地回环（非外发，不受授权矩阵管辖）

| 出口 | 目标 | 说明 |
|---|---|---|
| E6 插件 viewer 探测 | `http://127.0.0.1:{port}/api/version` | 启动时 startupKey 一致性探测 |
| E7 设置面板 fetch | 宿主桥 /api/lm-memory-settings、viewer /api/memories（127.0.0.1） | DSH owner-only 桥 |
| viewer HTTP 服务 | 绑定 127.0.0.1 | Origin 读/写分级，写严格同源 |
| MCP stdio | 父子进程管道 | 非网络 |
| 测试 stub | 测试进程内 127.0.0.1 | 仅测试，非运行时路径 |

### 未来未实现路径（占位，当前零外呼）

| 项 | 状态 |
|---|---|
| `dream` 路径键 | 授权矩阵已预留（remoteAuthorizations.dream 可写），当前后台巩固为本地实现，无 LLM 外呼消费点 |
| `viewerRemote` 路径键 | 预留；viewer 当前按 profile/conflictReview 分路径判定 |
| `credentialSources: ["credentials-yaml"]` | 语义已文档化、通道已关闭，启用属后续里程碑 |

## 凭据零泄漏断言（测试覆盖）

- **T4d 全值扫描**：合成 64-hex 随机凭据注入 env 通道 + credentials.yaml 诱饵，跑完整提炼链路（helper 真实外呼 loopback stub、凭据只进 Authorization 头）后，MEM_DIR 全部落盘文件（memory.db/log.jsonl/job/候选/回执/changes）字节级 grep 零命中——不依赖已知密钥格式正则；
- 新增日志/错误文本经正则扫描（sk-/api_key=/token 模式）不得含凭据值；
- job payload、审计流、changes.jsonl、错误响应均为凭据值禁区（既有 checkSecret 拦截语义不变）；
- job/候选文件写盘权限收紧 0600（用户发言内容属敏感面，虽非凭据）。

## R3 凭据-端点绑定（需求8；矩阵 M10）

可信绑定表 = PROVIDER_MAP（provider → baseURL → apiKeyEnv 一一对应，server/llm-providers.mjs `resolveEndpointBinding`）。一个凭据值只允许发往：

1. **其绑定的可信端点**（binding=trusted）；
2. **显式声明的 loopback**（127.0.0.1 / localhost / [::1]，binding=loopback）——测试 stub 与本机网关例外；端点必须显式出现在 job.llm.baseURL 或 LM_LLM_BASE env 中才可能被解析，本身即显式声明；
3. **显式声明的自定义端点 + 自定义凭据**（binding=declared-custom）——`llm.allowCustomEndpoint:true`（cordis config.llm 原样透传进 job.llm，声明即用户显式责任）。

硬拒绝（声明与否均拒）：**可信 provider 凭据 → 非绑定端点的非 loopback 目标**（凭据-端点不匹配组合）。拒绝点在取凭据之后、任何外呼之前（凭据不附着、不发起 DNS/请求），审计 `extract_endpoint_binding_rejected` / `conflict_review_skipped_endpoint_binding`，job 保留。job 里的变量名与端点本身不构成凭据使用授权（远程授权仍由分路径 gate 独立判定）——本绑定只约束「哪个凭据可以去哪个端点」。

## R3 配置事务与外呼前重验（出口统计口径更新）

- 五大外网出口（E1-E5）授权判定点全部标注「每次外呼（含重试）前实时重验」（E5 为下载开关 boot 期判定＋审计留痕）；
- E4 的 GET 列表从「授权后自动复核」改为「永不复核」，出口口径中该行外呼只可能由显式 POST 触发；
- 配置事务（mutateSettingsTx：文件锁＋锁内重读＋revision＋唯一 tmp＋陈旧 tmp 清扫）覆盖迁移/保存/撤销/设置页保存与重置——撤销决策不再可能被迁移或旧读覆盖（P0-03，M4）。
