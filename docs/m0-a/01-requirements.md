# M0-A 需求说明：默认隐私策略统一 + 凭据通道治理

分支：`m0-a`（基线 b9f69fa）。依据：终审第二节 12 条原始发现（#3/#5/#8/#10/#11 直接相关）+ design-gates G4/G5 + m0-backlog M0-04/M0-05。约束：不发布、不部署、不升级生产插件；生产记忆库零接触。

## R1 远程授权统一判定（M0-04）

1. 新增唯一判定函数 `resolveRemotePolicy(mode, settings, config)`：legacy 与 project 两模式共用一套语义，默认值统一为**禁止**（fail-closed）。
2. 分路径治理，每个网络出口必须挂接策略判定，路径清单（与出口清单对应，见 design-material §1）：
   - `extract`（记忆提炼远程模型）
   - `conflictReview`（冲突复核远程模型）
   - `profile`（用户画像生成远程模型）
   - `dream`（后台巩固/梦境推理）
   - `embed`（嵌入模型远程下载与远程嵌入）
   - `viewerRemote`（Viewer 触发的远程处理）
   - 其他新路径默认禁止（白名单外一律拒绝）。
3. 授权表达：旧版三布尔键继续兼容读取；**新增显式授权字段**（如 `remoteAuthorizations: { <path>: { enabled: true, grantedAt, note } }`）——旧版隐式允许（settings 未写时的 legacy 默认放行）不算明确授权，迁移时降级为禁用并在审计流记录降级事件。
4. fail-closed：settings.json 缺失/损坏/读取异常/未知 schema 版本/迁移冲突 → 全部路径按禁止处理，并向审计流写降级事件；**不得静默启用任何远程处理**。
5. 用户已明确授权的合法远程功能保留：settings 中显式 `allowRemote: true`（旧字段）视为对该开关既有语义的明确授权并映射到 `extract` 路径；其余路径需新字段显式开启。

## R2 凭据通道治理（M0-05）

1. **隐式 credentials.yaml 读取默认关闭**：helper 兜底直读路径（index.js:61）改为仅在显式配置（如 `credentialSources: ["credentials-yaml"]`）下启用；默认关闭后该通道不读取。
2. 凭据来源显式配置：`credentialSources` 枚举（`env` / `credentials-yaml`），授权范围随来源声明；未声明来源 = 无凭据 = 远程路径必然 fail-closed。
3. 子进程最小环境白名单：spawn 时 env 采用显式白名单（`PATH` 必要项、`LM_MEMORY_DIR`、显式 keyEnv 指向的变量、`HOME` 仅当 credentials-yaml 来源显式开启时才转发——否则不转发）；其余继承变量一律剥离（回应终审发现 #10）。
4. 隔离面：HOME、DSH_HOME、LM_MEMORY_DIR、transformers 模型缓存（`LM_CACHE_DIR` 类变量）在子进程中显式指向沙箱/声明目录，不得隐式继承用户目录。
5. 凭据不泄漏：凭据值不得进入 console 日志、审计流、changes.jsonl、错误响应、任务队列 payload；错误信息只含来源类别不含值。
6. 全入口覆盖：治理范围包含但不止于 extraction helper——viewer API、conflict、dream、embed、profile 全部入口逐个核验（见 design-material §5）。

## R3 测试与证据要求

1. 红灯先行：先写复现当前缺陷的测试（legacy 默认放行、credentials.yaml 隐式读取、HOME 全量转发）。
2. 测试矩阵（12 情形，见任务书 4.4）全部落为自动化断言。
3. 网络隔离证据：优先强制层（沙箱执行环境禁网声明）；不可靠则如实标 BLOCKED，**零采样不构成通过**（终审发现 #11）。
4. 兼容与迁移：旧 settings.json（含三布尔键）行为兼容矩阵 + 迁移降级事件说明。

## 验收口径

- 全部测试绿 + 基线套件不回归（b9f69fa 基线 15 套件 PASS）；
- 隐私授权矩阵（路径×模式×配置态）文档化；
- 凭据来源清单文档化；
- commit + diff + 独立验收报告。
