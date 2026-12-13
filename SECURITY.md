# SECURITY.md — lm-memory 2.0

> 安全模型、权限边界、已知限制与安全机制说明。对应研发记录：`docs/goal/RISKS.md`（活跃风险）与各阶段验收文档。

## 威胁模型

lm-memory 是 **Local-first 单用户本地记忆系统**：数据、索引、审计与全部服务进程（memory-server / viewer）均在用户本机运行。

- **信任边界**：本机 OS 用户账户。同一 OS 用户下的其它进程**不在**信任边界内（它们拥有与 lm-memory 同等的文件系统权限——这是本地单用户软件的普遍边界，非本产品可单独消除）。
- **不设防形态**：跨 OS 用户的磁盘访问、物理接触、root 提权——超出威胁模型。
- **数据外发**：默认零外发。远程模型（嵌入/提炼）为可选增强，须满足 M0-A 显式授权链（`allowRemote` 事实源声明 + 端点绑定 + 拒绝优先 + 撤销检查 + 默认 fail-closed）。

## 身份与授权边界

| 项 | 语义 | 依据 |
|---|---|---|
| `memory_identity_id` | 记忆库主身份（库级 UUID，随库走）——**不是认证凭据** | POC-01 身份契约 |
| `sessionId` | 会话来源绑定（provenance）——**不是隔离边界**；隔离由 memoryDir 配置达成 | M2 验收 |
| `anonymous-user-id` | 宿主生成线索：相同→很可能同 home，不同→一定不同——**明确不作访问控制** | POC-01 契约红线 |
| workspace 名称 | 行为组合命名空间——**不是授权** | POC-01 契约 |
| Viewer 会话/宿主凭证 | 双 token（session/hostToken）+ HttpOnly/SameSite=Strict + OPTIONS 严格预检；`/api/version` 探测免鉴权仅回显实例指纹（非凭证） | SEC-PORT-01 |
| 重学授权（relearn_grants） | **RC 停用**（/api/relearn-grant 501——signing + consumption 全关闭） | MC-1B.2 fail-closed 恢复 |

## 核心安全机制

1. **遗忘防复活**：forget/correct 登记内容级 suppression——同内容重写终态拒绝；Evidence 撤销同步物化 `invalidated` 位 + 读侧统一 CTE（撤销 COMMIT 后任何读取路径立即不可提供，不依赖后台消费者）。
2. **可信重学授权**：suppression 命中时唯一例外=用户经 Viewer 显式授权（一次性消费）；Evidence 撤销权威独立于该授权（授权不解除撤销）。
3. **来源权威（Evidence 五表）**：提交原子绑定来源依赖；撤销传播（alias 闭包+派生记忆）；`pending_invalidations` 消费器做残迹物化清理（幂等/崩溃恢复/双实例互斥）——**异步清理非即时安全权威**。
4. **限定 Purge**：物理擦除仅经 Viewer 用户确认（`confirm:true`+scope 白名单）；MCP 工具面无 purge；防复活约束保留（擦除≠授权复活）。
5. **MCP 工具治理**：11 工具四项 Annotations（按 2.0 实际行为重审）；`memory_purge` 等不可逆操作不入 Agent 面。
6. **依赖供应链**：精确直接依赖版本 + `npm audit` 0（zod 4.6.7 / transformers 4.3.2 / sharp 0.35.6 / tar 8.1.7——覆盖 cross-spawn 三公告）。
7. **文件权限**：DB/WAL/SHM 0600；任务文件与凭证文件 0600 原子替换。
8. **迁移门**：schema_version 白名单 fail-closed（未知版本拒绝启动）；迁移五步顺序固定幂等。

## 已知限制（如实登记）

- 同 OS 用户进程可绕过 viewer 会话直接读库文件（见威胁模型）。
- Viewer 不默认读取宿主凭证文件；「环境变量存在」不构成授权（M0-A 既定，SEC-CRED-01 调查独立推进）。
- `msUntilDormant` 窗口分支的 `expires_at` 为 L0 declared（用户显式）；L2/L3 推断源（文本解析/LLM 推断）按契约不直接驱动休眠。
- **RC 安全降级汇总**：重学授权签发+消费全停用、Purge 入口停用、自动情景采集默认关闭（实验性）、POC-04 Confirm 延期（Pilot GO 不宣传为生产检索收益）。
- npm 发布触发 EOTP 2FA，受限 token 需人工认证（发布流程限制，非安全问题）。

## 漏洞报告

见仓库主 README 的联系渠道。请勿在公开 issue 中附真实记忆内容或密钥。
