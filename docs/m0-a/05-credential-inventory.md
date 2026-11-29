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
| LM_REMOTE_PATHS | 插件→子进程的显式授权正向通道（settings 接管语义合成；取代已废除的 LM_REMOTE_ALLOWED——历史 env 残留不构成放行，T5） |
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
| E1 提炼 LLM `BASE/chat/completions` | extract | resolveRemotePolicy（插件派发）+ LM_REMOTE_DISABLED（helper 兜底）+ keyEnv 白名单 | dispatchExtraction / spawnHelperJob / helper | 不写 job；已入队 job 保留（extract_skipped_remote_disabled） |
| E2 server 冲突复核 | conflictReview | LM_REMOTE_DISABLED + resolveRuntimePolicy('conflictReview') | reviewConflictsAsync | conflict_review_blocked_unauthorized / skipped |
| E3 viewer 画像 | profile | resolveRuntimePolicy('profile')（实时） | llm(prompt,'profile') | 降级空画像，零外呼 |
| E4 viewer 冲突复核 | conflictReview | resolveRuntimePolicy('conflictReview')（实时） | llmAvailable('conflictReview') | verdict 全 null，零外呼 |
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
