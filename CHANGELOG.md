# Changelog — lm-memory

## [2.0.1] — 2026-12-20

- 阻止通过修正其他条目重新写入已遗忘内容，重复修正不再生成新版本。
- 为可核对的旧任务补充来源撤销关联，修正后的条目继承保护。远程禁用时保留无租约旧任务，等待授权处理。
- 改进个人库迁移，保留历史、来源、反馈、向量及抑制记录，拒绝覆盖已有库。原地升级无需执行迁移脚本。
- 修复项目模式采集、工具转发与本地管理页打包，补充从 0.19.9 升级的回归测试。

## [2.0.0] — 2026-12-14（正式发布）

### Security

- **SECURITY.md 新建**：威胁模型（本地单用户边界如实）、身份与授权边界表（memory_identity_id/sessionId/anonymous-user-id/workspace 均非认证凭据——POC-01 契约红线）、核心安全机制八条、已知限制如实登记。
- **依赖供应链**：zod ^4.6.7 / transformers ^4.3.2 / sharp 0.35.6 / tar 8.1.7 精确直接依赖，`npm audit` 0（覆盖 cross-spawn 三公告含 w3gc 检测绕过）。
- **文件权限**：DB/WAL/SHM 0600；提炼任务文件与 Viewer 凭证文件 0600 原子替换。
- **依赖供应链**：npm audit 0（zod ^4.6.7 / transformers ^4.3.2 / sharp 0.35.6 / tar 8.1.7——cross-spawn 三公告全覆盖）。
- **SECURITY.md 新建**：威胁模型（本地单用户边界如实）、身份与授权边界表（五项均非认证凭据——POC-01 契约红线）、核心安全机制八条、已知限制如实登记。

### Added

- **M0-A 隐私与凭证治理**：远程调用显式授权链（事实源声明+端点绑定+拒绝优先+撤销检查+默认 fail-closed）；本地模式零未授权外发（网络隔离验收）。
- **M0-B 任务权威**：extract_jobs 账本+BEGIN IMMEDIATE 事务+租约（30min）+BCR-4 僵尸接管（10s 级）+BC-3 迁移门五步+回执结算（同事务全量核对）。
- **M0-C 遗忘机制**：memory_forget（逻辑删除 tombstone+hard 物理擦除）+suppression 内容级防复活+MC-1A 任务级来源撤销。
- **MC-1B.1-i 精确内容防复活**：四类抑制记录统一防复活（fail-closed，Agent 任何声明不解除）。
- **MC-1B.2 可信重学授权**：relearn_grants 表+Viewer `/api/relearn-grant` 用户显式授权端点（一次性消费）——Agent 工具面零通道；Evidence 撤销权威独立。
- **II-P1/P2/P3 证据权威**：Evidence 五表（evidence/alias/snapshots/manifests/deps）+可信采集 Helper 输入绑定+提交原子持久化（记忆行与完整来源依赖同事务）。
- **III-A 派生来源继承**：correct/supersede 的来源依赖继承+撤销传播。
- **III-B 读侧权威**：Evidence 撤销 COMMIT 后读侧 CTE 即时拦截（全部检索路径汇聚点——不依赖后台消费者）+失效物化位+深层 alias/环/缺失 fail-closed（read-guard v2 反向传播）。
- **III-C 失效任务消费**：pending_invalidations 消费器（四形态锚+残迹物化清理+幂等+崩溃恢复三注入点+双实例 BEGIN IMMEDIATE 互斥+生命周期物化）。
- **MC-2 派生索引一致性**：index-consistency 检测/修复器（FTS 孤儿/缺失、passage/edges 孤儿、emb 计数；rebuild 周期收敛挂载 12h 巡检）。
- **MC-4 管理操作权威**：Viewer 管理端点审计在场（relearn_grant_issued）+404/409/400 防护验收。
- **MC-5 限定范围 Purge**：Viewer `/api/purge`（confirm:true 双保险+scope 白名单 session/memory+派生索引同清+Evidence 独立+防复活保留）。
- **MC-6 M0-C 综合验收**：全链端到端（提交→遗忘→拒→授权→放行→purge→防复活仍拒→审计完整）。
- **M1 记忆库主身份契约**：v6/v7 迁移（memory_identity_id 库级 UUID+last_seen_host 双活检测+provenance.agent_scope 写入来源记录+expires_at/expires_source/expires_confidence 窗口感知三列）——身份随库走，双活告警不自动合并。
- **M2 作用域路由**：projectId 物理锚定（git checkout root 哈希——worktree/独立克隆独立）；session 字符串不构成隔离边界（如实语义）。
- **M3 情景记忆**：B2v 事件分割管线生产化（episodic-rules R1-R9 纯规则零 LLM+episodic-split 装条）+episodicCandidates 宿主信号接入采集链（POC-02 GO 结论落地：recall@5 +9.8pp p=1.2e-4）。
- **M5 多证据聚合排序**：aggregateRank 聚合层（edges 一跳传播+五防线：关联路径证据/superseded 权威/指纹去重/单 identity 上限/读侧权威前置）+related hopScore 聚合排序接入交付面（POC-04 Pilot GO：recall@5 uplift 100% p≈1.16e-11）。
- **M6 窗口感知 grace**：msUntilDormant 窗口分支（expires_at 已知→窗口判定+SETTLE 14 天候选参数；NULL→现行公式零回归；hit_count 不进窗口分支——Activation/Strength 解耦）+memory_remember L0 declared 参数。
- **MC-4 管理操作权威**：Viewer 管理端点操作权威验收（幂等 CAS 409/白名单 400/审计在场）+relearn-grant 404 防护。
- **SECURITY.md**：威胁模型/身份授权边界/核心机制/已知限制。
- **MCP 工具治理**：11 工具四项 Annotations 按 2.0 实际行为重审（recall 非纯只读/sleep openWorld/feedback 幂等=false 等）+catalog zod4 重建。

### Changed

- **Viewer 会话与宿主双凭证鉴权**（SEC-PORT-01）：?s= 引导 302+Set-Cookie HttpOnly/SameSite=Strict+宿主双要素（Origin 形态+X-Viewer-Host 实际权威）+/api/* 会话校验（/api/version 探测免鉴权保留实例指纹回显）+OPTIONS 严格预检（204 空体/其余 403）。
- **console 401 引导文案**与 viewer-e2e bridge 断言适配（session/hostToken 双凭证字段）。
- **recall related 一跳扩展**：hopScore 聚合排序（weight 衰减降序）+交付面剔除内部字段（{hits,related} 契约不变）。
- **relearn-grant**：不存在 id 404（原 TypeError 500 修复）+授权发放审计。

### Fixed

- **effectiveRevoked 悬空语义**：alias 行在场 origin 缺失 → alias_dangling fail-closed（原判「未注册=非撤销」）。
- **read-guard 深链漏判**：v2 反向传播语义（40 层深链 JS/SQL 判定一致——差分实测）。
- **refresh 注入读侧权威**：失效内容经热流注入的泄漏实锤修复（blockedInjectionIds 直查）。
- **fts5 MATCH 语法**：'-' 列排除操作符误用（引号短语规避）。
- **mem_au WHEN 守卫**：III-B FIX-2（撤销物化 UPDATE 不再破坏 FTS 索引——database disk image malformed 防御）。
- **fts5 'delete' 双重删除**：purge 移除手动命令（mem_ad 触发器自动处理——corrupt 防御）。
- **project-backends catalog**：expires_at 参数后快照刷新（pool.list 实际输出重抓）。

### 研究与评测（真实结果绑定）

- POC-02 事件分割 G2 裁决：B2v recall@5 +9.8pp（p=1.2e-4）——宿主信号切分 GO → M3 生产化。
- POC-03 动态激活：窗口感知 grace+去重续租两杠杆 GO → M6 生产化（08 约束 C1-C6 登记为设计前提）。
- POC-04 多证据聚合 Pilot：uplift=100%（p≈1.16e-11，合成语料 100 查询配对）——Confirm 扩量随 RC 后复验登记。
- R0-LEX：111 检索基线维持冻结（对照锚）。

### 与 v0.19.9 的能力对比

新增：证据权威体系（五表+撤销传播+读侧拦截）、任务权威与租约、内容防复活与可信重学、限定 Purge、记忆库主身份、情景记忆分割管线、多证据聚合排序、窗口感知休眠、派生索引一致性维护、MCP 工具治理与审计、SECURITY 文档。兼容：SQLite 单文件库、MCP 协议、DSH 插件集成、全部既有召回形态（词法+语义 RRF 融合）。
