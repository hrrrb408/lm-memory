# 下一轮升级验收：启动降级、任务召回与跨会话取证

这是源码工作区验收，未发布、未重启常用 DSH profile，也未迁移或读写生产记忆库。运行验收命令必须使用隔离环境或脚本自建临时目录。

| 范围 | 验收方法 | 结论边界 |
|---|---|---|
| 启动降级和配置一致性 | `npm test` 内的启动契约和 Viewer E2E | 缺失/低版本/可用 Node、宿主缺 SQLite、shim 写失败、子进程异步 spawn 失败；MCP 用包版本，注册数与文档对齐。Viewer 使用当前端口，持有端口但身份不明时不终止、不展示其数据。部分缺失/低版本场景由 POSIX 测试桩模拟，不能替代 Windows 真机。 |
| DSH 任务相关召回 | `node --test tests/task-recall.test.mjs` | SQLite 词法只读、凭据与退出标记、取消/超时、单会话与单条提示、状态过滤、不自动续租。不是语义搜索或访问控制。 |
| 安装版 DSH 路径 | `node scripts/eval/dsh-headless-memory-smoke.mjs` | macOS 已安装的 DSH `0.2.2-rc.3` Headless，以本机行程内 loopback 协议桩和临时 HOME/库运行。跨进程会话恢复、二次采集卡、默认关闭/指定会话/非指定会话和候选提示实际入模型请求。未测 Desktop GUI 会话的 stop 按钮、Windows 干净装包和真实模型效果。 |
| 历史跨会话评测 | [跨会话错题复核](next-cycle-cross-session.md) | 73 道错题中 66 道已有所有标注会话，重点区分缺必要片段与 reader/judge 失误。旧补证配对改变实际输入用量且伤及弃答，只决定下轮等量对照，不改变发布基线。 |

本次完整 `npm test` 15 组通过；单独运行安装版 Headless 探针通过；`npm pack --dry-run` 确认两份召回模块包含在分发清单中。

任务开关、锚点和已知边界见[任务召回指针实验](task-recall-experiment.md)。不应在多人/权限未隔离的项目里把试验白名单当作访问控制；默认仍关。后续结果分别见[等字节补证](longmemeval-equal-byte-results.md)、[真实 Headless 跨会话验收](dsh-native-memory-acceptance.md)与[独立的 Windows／Desktop 发布清单](dsh-desktop-release-check.md)。
