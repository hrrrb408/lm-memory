# dsh-lm-memory：Windows / Desktop 发布验收

**当前状态：未完成发布验收。** 下表是待执行的真机步骤，不是发布记录。本轮只复核源码、宿主文档和 macOS 隔离测试；未打包、安装、发布或打开 Desktop，也未访问生产 profile、记忆库或模型服务。

## 1. 先产包，再验包

- [ ] 从**干净的候选提交**打包，记下 commit、`node --version`、`npm --version` 和候选 manifest 版本。核对已有 tag/制品的来源；若候选内容不同，使用明确的新候选版本，不把新字节标作已存在的发布。当前工作区 manifest 仍为 `0.17.3`，而现有 `v0.17.3` tag 指向 `1ab313c`，不是本次查看的工作树。
- [ ] 在候选源码根目录执行 `npm pack --ignore-scripts --json --pack-destination <已创建的空制品目录>`。必须实际生成 `dsh-lm-memory-<manifest版本>.tgz`；留存 pack JSON、文件名、字节数和 SHA-256（Windows `Get-FileHash -Algorithm SHA256`；macOS `shasum -a 256`）。`npm pack --dry-run`、本地目录链接、源码测试、现有 tag 都不能替代包。
- [ ] 用 `tar -tf <候选tgz>` 核对 `package/` 下的 manifest、bundle patch、Host/Client 入口、`plugin/lib/startup.mjs`、两个 `task-recall` 模块、`server/memory-server.mjs`、`server/viewer.mjs` 和所需运行时模块。不应包含测试用库、凭据或本机采集。Windows 与 macOS 用同一 SHA-256，核对实际载入的是该包，不是市场版或工作区链接。这里产的是 **插件 npm 包**，不是 DSH Desktop 安装器；记下另行提供的真实 Desktop 安装器版本、架构和来源，不声称已经发布插件。

## 2. 建空环境，先证明没有连生产

- [ ] 每种 OS/架构用干净 VM、快照或专用 OS 测试账户的实际 Desktop 安装；不复制登录态、环境密钥、浏览器资料或常用 `desktop` profile。正常 Desktop 启动可能接管既有实例，**不要**在生产账户里用 `HOME`、`DSH_HOME` 或 CLI `--profile` 覆盖来假定实现了隔离。确认 profile、安装依赖/缓存、工作区、日志、`memoryDir` 均在测试根；至少一轮根路径带空格和非 ASCII 名称，例如 `LM Release 验收`。
- [ ] 禁止非回环出站；依赖提前准备在测试环境的离线缓存或隔离镜像中，不放通生产凭据或端点。用隔离 Desktop 的 **Plugins** 安装候选本地 tarball spec（`file:` 加绝对路径），记录安装与激活两种结果；安装器拒绝该 spec、缺依赖或要求批准构建脚本时记阻塞，不换市场包、不放宽隔离、不加兼容豁免来凑通过。
- [ ] 在**测试 profile** 覆盖 `dsh-lm-memory` 的完整 config：`memoryDir` 为绝对夹具路径、`viewer` 为指定的空闲非默认端口 `P`、`minUserMessages: 2`、`allowRemote: false`、`extract: false`、`refresh: false`，并保持 `taskRecall` 关闭。Host 启动环境设置 `LM_REMOTE_DISABLED=1`、`LM_EMBED=0`；确认 MCP 侧也保留 `LM_EMBED=0`（需要时仅为测试 MCP 行补充，保留已声明的动态 command/args/目录与注入）。先验证候选的 `engines.dsh` 匹配实测宿主，不从 manifest 范围推定全范围已测。
- [ ] 不用聊天调用生产模型。通过隔离的 stdio MCP 客户端用测试 shim 执行 `initialize`、`tools/list`，再 `memory_remember` 写唯一合成标记 `LM-RELEASE-<run-id>`（`kind: fact`），用 `memory_list` 核对。使用 Desktop 侧独立的工具清单/诊断证明其实际注册；直接 stdio 成功不能代替这项。保留同一夹具作为重启/升级持久性证据，其他用例恢复快照或新建库和端口。

## 3. Windows 与 macOS Desktop 逐项记录

| 用例 | 步骤与通过条件 | 留证 |
|---|---|---|
| 缺 Node | 从空快照安装候选后，真正退出 Desktop，清除 `DSH_NODE`，确认继承的 `PATH`、启动器和平台默认 Node 路径均无可用独立 Node（Windows 含 `ProgramW6432`、`ProgramFiles`、`C:\Program Files` 的 `nodejs\node.exe`；macOS 含 Homebrew/`/usr/local`）。启动后 Desktop 仍可用，显示缺 Node 诊断，无 `lm_memory` MCP 工具、无新 Viewer。生成 shim 本身不等于启动成功。 | Host 诊断、候选位置、工具清单、P 无监听。 |
| 旧 Node | 仅提供真实低于 22.16 的独立 Node（如便携版 22.15.x），用绝对路径设置 `DSH_NODE`，彻底退出后以该环境启动 Desktop。应拒绝旧版并同样降级；若还有可用后备 Node，另列为“回退成功”，不能算作降级样本。 | 实测版本、Host 实际尝试/采用的路径、工具与端口状态。 |
| 可用 Node | `DSH_NODE` 指向 Node ≥22.16（推荐 24+），`node -e "console.log(process.version, process.execPath, typeof require('node:sqlite').DatabaseSync)"` 应输出绝对路径和 `function`。从同一环境启动 Desktop，不能只在终端确认版本。Windows 另外试标准 Node 安装路径、无 `DSH_NODE` 情形。 | Desktop 进程选中的 Node 绝对路径，夹具 `bin/lm-memory-server.mjs`（指向已安装候选的 server），MCP 实际注册、握手版本与文档列出的 10 项工具、夹具标记读写。 |
| 自定义 Viewer | 选空闲非默认 `P`；通过 Desktop **设置 → 记忆库** 查看计数及标记，点击“打开完整管理页”。宿主 bridge 返回 `{port:P,status:"ready"}`；真实 `dsh-app://app` 页面成功读 `http://127.0.0.1:P/api/memories`，返回正确 CORS 头；链接指向同一端口。不访问默认 `7640`。另用 `viewer: 0` 与无效端口各跑一次，预期禁用，无 Viewer 请求或链接。 | 网络日志/截图（只有夹具内容）、bridge JSON、Viewer `/api/version` 的版本/PID/配置指纹，监听地址为 `127.0.0.1`。不能用手动 `curl` 伪造 GUI 成功。 |
| 不明占用 | 在 Desktop 启动前用已知夹具 PID 占用 P。用合法 fixture Node 在独立终端运行 `node -e "require('node:http').createServer((q,r)=>{console.log(q.url);r.writeHead(404).end()}).listen(0,'127.0.0.1',function(){console.log(this.address().port,process.pid)})"`，把打印的端口设为 P。允许 Host 探测 `/api/version`；占用者必须存活且不接到来自 Settings 的 `/api/memories`，UI 不展示其数据/打开链接，MCP 不受影响。也可让夹具报**非匹配**版本指纹，预期 `stale`。 | 监听 PID 与启动前后一致、请求日志、bridge `offline`/`stale`、UI、Host 诊断。Windows 缺 POSIX 探针可能尝试 spawn 后绑定失败；不以相同日志措辞当通过条件。 |
| 退出、重启、禁用 | 写标记后真正退出、重开同一测试 profile（不是关窗口或只刷新设置页）。MCP 重新可用，shim 和同一库可读；同版本/同目录/同策略若 Viewer 仍存活，复用同 PID，不额外启动；若确认已退，允许重启但只能有一个监听。禁用 bundle 后按 Host 提示重启，检验不再提供工具或设置入口；重新启用后数据仍在。独立 Viewer 可因 detached 而继续存活，不宣称自动收尾。 | 操作状态 `applied`/`restart-required`、重启前后 PID/版本/目录、标记 ID、设置入口。 |
| 升级与恢复 | 从已记录来源和 SHA 的旧包起步、写标记，保留它的夹具 Viewer，再替换为候选包并完整重启；检查 shim 指向新安装、MCP 报新 manifest 版本、旧标记仍可读。另在安装路径不变时改测试库或本地策略，覆盖可确认归属的旧 Viewer：自动替换仅在能核实 PID/命令行时预期出现。Windows 当前没有原生所有权探针；macOS 升级改变安装路径也可能无法证明归属。此时旧 Viewer 应被隐藏、不被杀；仅人工确认是本次夹具的 PID 才停止它，再重启并确认新 Viewer 就绪。另可换空端口验证恢复，不手动停止未知进程。 | 旧/新包 SHA、两端 manifest 版本、旧/新路径、shim 与标记、PID/指纹、bridge 状态序列。区分“自动替换成功”“安全回退后手动恢复”“失败”。 |

注意：bridge 的 `ready` 依据回环 `/api/version` 报告的版本/配置指纹，不是 OS 级身份认证；终止旧进程才走单独的 PID 和完整命令行校验。占用用例证明非匹配/无版本响应的安全降级，不证明能抵御伪造一致指纹的任意本机程序。

端口/进程核对：Windows `Get-NetTCPConnection -LocalPort <P> -State Listen`，按 `OwningProcess` 用 `Get-CimInstance Win32_Process -Filter 'ProcessId = <PID>'` 校验命令行；macOS `lsof -nP -iTCP:<P> -sTCP:LISTEN`、`ps -ww -p <PID> -o command=`。使用有上限的等待（例如启动后 30 秒），记录超时，不把 spawn 日志当已监听。结束时先退出测试 Desktop，只停止本轮已核对路径/命令行的夹具进程，确认夹具监听及 MCP 子进程退出后再丢弃快照或清理测试根。保留脱敏证据：OS/架构、实际 DSH/Node 版本、包哈希、每项 `PASS` / `FAIL` / `未测`、退出状态、隔离及无外联的证明。任何目标平台未测或制品缺失，都不能签作该平台过关。

## 4. 本轮证据边界

| 层级 | 已观察 / 尚未验证 |
|---|---|
| 真实本机环境 | macOS 27.0.1（26A434）、Darwin arm64；Desktop 安装元数据及内置 CLI manifest 都是 `0.2.2-rc.3`；Shell Node `26.12.0`、npm `11.20.0`。有 UTM/`utmctl`，但本次检查的显式环境、仓库与常用 VM 目录未找到可用 Windows VM，未启动 UTM。Playwright CLI `1.61.0`、Chrome/Safari 已安装；会话无可调用的浏览器控制工具，未开浏览器或连现有生产 GUI。 |
| 本机源码测试 | 在 `LM_EMBED=0 LM_REMOTE_DISABLED=1` 下执行 `node --test tests/startup.test.mjs`：7/7（含 POSIX 缺/旧 Node 桩、真实外部 Node/stdio、模拟设置端）；`node server/viewer-e2e.mjs`：通过占用保护、匹配实例复用、可核实 PID 替换三项（真实 macOS `lsof`/`ps` 与夹具进程）。不是已安装候选包，更不是 Windows 或真实 Desktop UI。 |
| 仍未验证 | 实际候选 tarball 内容与安装、Windows 全部场景、真实 Desktop 协议页面与设置交互、实际 app 重启/禁用/升级和必要时手动恢复。GUI 停止会话仍未验；[真实 Headless 跨会话验收](dsh-native-memory-acceptance.md)使用实际 DSH/MCP/SQLite 和隔离模型协议桩，不为 GUI 与候选包验收签字。 |

依据：[包 manifest](../package.json)、[bundle 启动依赖与参数](../cordis.patch.yml)、[Node 查找](../plugin/lib/startup.mjs#L4-L31)、[Viewer 所有权与 bridge](../plugin/lib/index.js#L133-L225)、[设置页客户端](../plugin/client.js#L18-L49)、[Viewer Origin 边界](../server/viewer.mjs#L607-L648)、[启动测试](../tests/startup.test.mjs)、[Viewer E2E](../server/viewer-e2e.mjs)。DSH 接线参考本机 `0.2.2-rc.3` 随包的 [Plugin manager README](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-plugin-manager/README.md#L28-L77>) 和 [MCP client README](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-mcp-client/README.md#L25-L74>)；该版本升级指南中的 `BundleInfo.update` 不等于本地 tarball 有通用 Update 按钮。
