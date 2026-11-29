# M0-A 凭据来源清单与子进程环境白名单

## 凭据来源（credentialSources 白名单语义）

| 来源 | 默认 | 授权范围 | 消费点 |
|---|---|---|---|
| `env`（keyEnv 指向的进程变量） | 按需（keyEnv 配置即启用；键名须 `/^[A-Za-z_][A-Za-z0-9_]*$/`） | 仅对应路径（extract/conflictReview） | helper fetch Authorization；server resolveReviewKey |
| `credentials-yaml` | **关闭**（M0-05 核心：三处兜底直读全部移除） | 仅显式声明后，且 HOME 恰在此时转发 | 原三处：helper :58、server :504、viewer :38 |
| 未声明任何来源 | — | 无凭据 → 远程路径必然 fail-closed | — |

## 子进程环境白名单（server/child-env.mjs 单一事实源）

| 变量 | 保留条件 |
|---|---|
| PATH | 恒留（node/工具解析） |
| LM_MEMORY_DIR | 恒留（由调用方注入目标库路径） |
| LM_JOB_OWNER | helper 保留（租约断言） |
| LM_REMOTE_DISABLED / LM_REMOTE_ALLOWED | 恒留（策略刹车/正向门） |
| LM_EMBED / LM_EMBED_CACHE | embed 路径需要时 |
| SystemRoot / COMSPEC | win32 恒留 |
| LM_LLM_BASE / LM_LLM_MODEL | 仅显式模型覆盖配置时 |
| keyEnv 指向变量 | 仅对应路径获授权时 |
| HOME / USERPROFILE | **默认剥离**；仅 credentials-yaml 来源显式开启时转发（os.homedir() 兜底在此条件下才指向真实 HOME） |
| 其余全部继承变量 | 剥离（终审发现 #10：DSH_HOME 等不隐式传递） |

适用 spawn 点：server spawnHelperJob、plugin spawnViewer、viewer spawn server、projectServerEnv（同源实现）。task-recall worker 维持 `env:{}` 标杆不变。

## 凭据零泄漏断言（测试覆盖）

- 新增日志/错误文本经正则扫描（sk-/api_key=/token 模式）不得含凭据值；
- job payload、审计流、changes.jsonl、错误响应均为凭据值禁区（既有 checkSecret 拦截语义不变）；
- job/候选文件写盘权限收紧 0600（用户发言内容属敏感面，虽非凭据）。
