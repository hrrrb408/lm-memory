# 安装版 DSH Headless 跨会话记忆验收

**通过范围**：在 macOS arm64 上，用已安装的 DSH `0.2.2-rc.3`（Desktop 随包的 Headless CLI）和独立 Node `26.12.0`，从空测试目录跑通真实记忆链路。使用当前源码包的真实 [bundle patch](../cordis.patch.yml) 和实际 `@deepseek-ai/dsh-mcp-client` stdio 配置；仅模型协议使用回环测试桩。不是 GitHub/npm 候选包安装、真实 Desktop GUI、Windows、实际模型质量或全量故障恢复验收。

## 观察到的事实

| 层级 | 可复核证据 |
|---|---|
| 宿主与挂载 | 隔离的 HOME、DSH_HOME、工作区、源码包链接和新 SQLite 库；没有手工建表、预灌事实或启动别的 GUI。新会话实际调用 DSH 注册的 `mcp__lm_memory__memory_recall`，而非测试程序代查数据库。 |
| 采集 | 两个不同实际会话，分别通过 Headless 创建、重开同一 Session 续聊并结束。插件生成各自的任务，按来源会话检查输入。合成的「别记」消息和仅由助手输出的标记没有进入提炼或来源证据；这不代表正常 DSH 会话日志不会记录它们。 |
| 提炼 → 提交 | 真 worker 向 loopback 发 4 次请求（每个会话原子提炼、摘要各一次）。两条事实来自测试输入，经真实候选队列写入 SQLite，而不是由测试脚本直接写库。每条 `source='auto-extract'`，账本各有一条 `done`，证据属于不同的正确来源 Session。 |
| 跨会话取证 | 第三个新会话的初始模型输入没有两个值。该会话通过 `memory_recall` 拿到两条事实，再通过真实 `memory_source` 拿到第一条的原始用户文本和源 Session。未调用反馈，`used_count=0`。测试桩只在工具结果符合断言后拼出两值，不宣称模型能自主判断何时查库或组合任意事实。 |
| 异常退出后冷读 | 两条事实入库、账本结清后，另开隔离 Headless；等它进入模型请求且 MCP 工具已注册，再只对脚本亲自启动的子进程发送 `SIGKILL`。确认实际退出信号，从同一测试目录另起全新 Headless，仍通过 MCP 找回两条事实。**这是已提交记忆的强杀持久性，不是写入中断或持有租约的 worker 恢复。** |

初次试跑出现「真实 MCP 已返回、事实却是空」：定位为测试桩把提炼指令误当成 `system` 消息，真实 helper 实际用 `user` 消息，桩因此误回了摘要文本。修正桩后链路通过，没有把夹具错误当成产品修复或修改生产代码。

## 复现

在有同版本安装版 DSH 路径和独立 Node 的 macOS 环境运行（脚本需要 DSH 提供的 `DSH_INSTALL_DIR`、`DSH_NODE_EXECUTABLE`，或显式传入已验证的同一安装版路径）：

```sh
node scripts/eval/dsh-native-memory-e2e.mjs
```

[探针源码](../scripts/eval/dsh-native-memory-e2e.mjs)会自己创建并清理测试目录，只带最小子进程环境、虚构凭据和回环模型端点；MCP 侧禁用嵌入预热、Viewer 禁用。[本次输出 JSON](evidence/dsh-native-memory-acceptance.json) 同时包含 `facts: 2`、`extractionProtocolRequests: 4` 与 `provenanceViaMcp`、`extractLedgerSettled`、`postCommitHeadlessSIGKILL`、`coldRestartRecall` 为 `true`。临时库不会保留，亦没有修改/重启当前 Desktop profile。

## 下一步未验收

1. **产品发版**：仍需同一候选 tarball 做真实 Windows 和 Desktop 设置界面、安装／升级／app 重启；本机未发现已配置 Windows 测试 VM。按 [Windows／Desktop 验收清单](dsh-desktop-release-check.md)执行，不以本次本地源码链接代替。
2. **异常恢复**：再做写入前/持有租约时的进程中断、失联和重放验证，量出回收时延；别把两条已提交事实的异常冷读当作此项通过。
3. **使用效果**：现在能把失败区分到采集、提炼、提交、检索和最终使用阶段。有了接线基线，再以隔离的合成任务比较真实模型的自动提炼完备率、召回命中率以及取到证据后是否用对。词面自动召回仍默认关闭。
