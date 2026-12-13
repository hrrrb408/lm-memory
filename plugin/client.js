window.__ModuleLoader__.load({
	id: "dsh-lm-memory",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		const createElement = react.createElement;

		const inject = ["slots"];

		async function readJSON(url, signal) {
			const response = await fetch(url, { signal, redirect: "error", cache: "no-store" });
			if (!response.ok) throw new Error("HTTP " + response.status);
			return response.json();
		}

		// ===== R5 (P0-03, 不变量 I5)：设置客户端协议 —— 请求构造与保存流单一事实源 =====
		// 外审反例：GET 不存 revision、POST 不带 expectedRevision → 正常保存全 400。
		// 语义：①GET 保存返回的 revision；②POST 提交 expectedRevision；③成功后更新本地 revision；
		// ④409 → 重新 GET 读取最新配置，绝不自动重提旧配置（conflict 标记供 UI 提示）；
		// ⑤一切失败（含撤销失败）都不得呈现成功 —— flow 只返回 ok:false + 服务端错误；
		// ⑥损坏设置（degraded，revision:null）→ 服务端要求显式 confirmRecovery 恢复，恢复后 revision 正常化。
		// 导出供组件与 tests/settings-route.test.mjs（真实 settings 路由）共用同一构造逻辑。
		const SETTINGS_ENDPOINT = "./api/lm-memory-settings";

		function buildSettingsPayload(form, revision, extra = {}) {
			const ids = String(form?.sessionIds ?? "").split(/[\s,]+/).filter(Boolean);
			return {
				projectMemory: form?.projectMemory === true,
				confirmedOutcomes: form?.confirmedOutcomes === true,
				allowRemote: form?.allowRemote === true,
				taskRecall: { enabled: form?.taskRecallEnabled === true, sessionIds: ids },
				expectedRevision: Number.isSafeInteger(revision) ? revision : 0, // 0 = settings 尚不存在/损坏恢复的合法起点
				...extra,
			};
		}

		async function settingsSaveFlow({ fetchFn, form, revision, confirmRecovery = false, endpoint = SETTINGS_ENDPOINT }) {
			const post = await fetchFn(endpoint, {
				method: "POST", headers: { "Content-Type": "application/json" },
				body: JSON.stringify(buildSettingsPayload(form, revision, confirmRecovery ? { confirmRecovery: true } : {})),
			});
			const data = await post.json().catch(() => ({}));
			if (post.ok)
				return { ok: true, revision: Number.isSafeInteger(data?.revision) ? data.revision : null, restartRequired: data?.restartRequired === true };
			if (post.status === 409 && data?.degraded === true)
				return { ok: false, needsRecoveryConfirmation: true, error: data?.error ?? "HTTP 409" };
			if (post.status === 409) {
				let fresh = null, freshRevision = null;
				try {
					const g = await fetchFn(endpoint, { cache: "no-store" });
					fresh = await g.json();
					freshRevision = Number.isSafeInteger(fresh?.revision) ? fresh.revision : null;
				} catch {}
				return { ok: false, conflict: true, error: data?.error ?? "HTTP 409", revision: freshRevision, fresh };
			}
			return { ok: false, error: data?.error ?? ("HTTP " + post.status) };
		}

		// GET 状态 → 表单（初始读取与冲突后重新读取共用同一映射）
		function formFromState(data) {
			return {
				projectMemory: data?.settings?.projectMemory === true,
				confirmedOutcomes: data?.settings?.confirmedOutcomes === true,
				allowRemote: data?.settings?.allowRemote === true,
				taskRecallEnabled: data?.settings?.taskRecall?.enabled === true,
				sessionIds: (data?.settings?.taskRecall?.sessionIds ?? []).join(","),
			};
		}

		// GET 状态 → 主动警示（policyWriteFailed / degraded）；正常态返回 null
		function stateNotice(data) {
			if (data?.policyWriteFailed === true)
				return { kind: "warn", text: "授权收紧写入失败：撤销尚未安全落盘，相关远程授权处于不可确认态（已拒绝外发）。请重试保存或重启 DSH。" };
			if (!Number.isSafeInteger(data?.revision))
				return { kind: "warn", text: "设置文件损坏：" + (data?.error ?? "无法确认版本") + "。保存将以当前表单值恢复（服务端要求显式确认）。" };
			return null;
		}

		const SWITCHES = [
			{ key: "projectMemory", label: "项目记忆", hint: "按 Git 仓库隔离；开启后不再启用旧 MCP、旧采集与完整管理页" },
			{ key: "confirmedOutcomes", label: "确认结论入库", hint: "允许用「确认结论：/确认修复：」把上一轮助手原句存为项目事实或经验（需项目记忆）" },
			{ key: "allowRemote", label: "允许外发提炼", hint: "勾选＝明确授权外发（记录来源 user-settings）；不勾选或配置缺失/异常时一律默认禁止出网，旧版隐式允许不再继承" }, // M0-A: 显式授权语义提示
		];

		function Switch(props) {
			return createElement("label", {
				style: { display: "flex", gap: 10, alignItems: "flex-start", padding: "8px 0", cursor: "pointer" },
			},
				createElement("input", {
					type: "checkbox", checked: props.checked, disabled: props.disabled,
					onChange: (event) => props.onChange(event.target.checked),
					style: { marginTop: 3 },
				}),
				createElement("span", null,
					createElement("span", { style: { fontWeight: 500, fontSize: 13 } }, props.label),
					createElement("span", { style: { display: "block", fontSize: 12, color: "#777", lineHeight: 1.6 } }, props.hint))
			);
		}

		function MemorySection() {
			const [state, setState] = react.useState({ status: "loading", address: null, items: [] });
			const [form, setForm] = react.useState(null);
			const [notice, setNotice] = react.useState(null);
			const [revision, setRevision] = react.useState(null); // P0-03 ①：GET 保存返回的 revision
			const [recoveryArmed, setRecoveryArmed] = react.useState(false); // P0-03 ⑥：损坏恢复的显式确认（两段式）
			const local = () => (window.location.protocol === "dsh-app:" && window.location.hostname === "app") ||
				["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname);
			react.useEffect(() => {
				if (!local()) {
					setState({ status: "remote", address: null, items: [] });
					return;
				}
				const controller = new AbortController();
				const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
				const update = (next) => { if (!controller.signal.aborted) setState(next); };
				let address = null;
				readJSON("./api/lm-memory-settings", signal).then((data) => {
					if (controller.signal.aborted) return;
					setForm(formFromState(data));
					setRevision(Number.isSafeInteger(data?.revision) ? data.revision : null); // ① 存 revision
					const warn = stateNotice(data);
					if (warn) setNotice(warn);
					else if (data?.restartRequired) setNotice({ kind: "warn", text: "设置已保存，重启 DSH 后生效。" });
					else if (data?.error) setNotice({ kind: "warn", text: data.error });
				}).catch(() => { if (!controller.signal.aborted) setNotice({ kind: "warn", text: "无法读取功能开关" }); });
				readJSON("./api/lm-memory-viewer", signal).then(async ({ port, status, session, hostToken }) => {
					if (status === "disabled" && port === null) { update({ status, address, items: [] }); return; }
					if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid viewer port");
					const configuredAddress = "http://127.0.0.1:" + port;
					if (status === "offline" || status === "stale") { update({ status, address, configuredAddress, items: [] }); return; }
					if (status !== "ready") throw new Error("invalid viewer status");
					// SEC-PORT-01：管理页链接携带会话引导凭证（?s= → viewer Set-Cookie + 302 干净 URL）；
					// 面板自身数据预览经宿主 origin（dsh-app://app）通道，以 X-Viewer-Host 携带宿主凭证（双要素）。
					address = typeof session === "string" && session ? configuredAddress + "/?s=" + encodeURIComponent(session) : configuredAddress;
					const viewerHeaders = { ...(typeof hostToken === "string" && hostToken ? { "X-Viewer-Host": hostToken } : {}) };
					const data = await fetch(configuredAddress + "/api/memories", { cache: "no-store", headers: viewerHeaders, signal }).then((r) => r.json());
					if (!Array.isArray(data?.items) || !Number.isFinite(data?.total)) throw new Error("invalid viewer response");
					update({ status: "ok", address, total: data.total, items: data.items.slice(0, 6) });
				}).catch(() => update({ status: address ? "offline" : "unavailable", address, items: [] }));
				return () => controller.abort();
			}, []);
			const statusLabel = {
				loading: "读取中…",
				ok: "运行中 · " + state.total + " 条有效记忆",
				offline: "无法连接已配置的管理页：" + (state.configuredAddress ?? state.address),
				stale: "管理页配置或版本不匹配，请停止旧管理页后重启 DSH：" + state.configuredAddress,
				disabled: "管理页未启用",
				unavailable: "当前宿主未提供管理页地址",
				remote: "管理页仅限运行 DSH 的本机访问",
			};
			const kindLabel = { preference: "偏好", fact: "事实", procedure: "经验", todo: "待办", episode: "会话" };
			const update = (patch) => setForm({ ...form, ...patch });
			const save = async () => {
				setNotice({ kind: "info", text: "保存中…" });
				try {
					const needsRecovery = !Number.isSafeInteger(revision); // ⑥ revision null = 设置损坏（degraded）
					if (needsRecovery && !recoveryArmed) {
						setRecoveryArmed(true);
						setNotice({ kind: "warn", text: "设置文件损坏：保存将以当前表单值恢复（服务端要求显式确认）。再次点击「保存设置」确认恢复。" });
						return;
					}
					// ②④⑤：请求构造与冲突/恢复语义走 settingsSaveFlow（真实 fetch）
					const result = await settingsSaveFlow({
						fetchFn: (url, init) => fetch(url, { redirect: "error", cache: "no-store", ...init }),
						form, revision, confirmRecovery: needsRecovery,
					});
					if (result.ok) {
						setRecoveryArmed(false);
						setRevision(result.revision); // ③ 成功后更新本地 revision
						setNotice({ kind: "ok", text: result.restartRequired ? "已保存，重启 DSH 后生效。" : "已保存（无需重启）。" });
						return;
					}
					setRecoveryArmed(false);
					if (result.conflict) {
						// ④ 冲突：以重新 GET 的最新配置刷新表单与 revision，不自动重提旧配置
						if (result.fresh) { setForm(formFromState(result.fresh)); setRevision(result.revision); }
						setNotice({ kind: "warn", text: "设置已被其他窗口修改（revision 冲突）：已读取最新配置，请核对后重新提交。你的旧改动未自动重提。" });
						return;
					}
					if (result.needsRecoveryConfirmation) {
						setNotice({ kind: "warn", text: "服务端要求确认恢复：" + (result.error ?? "HTTP 409") });
						return;
					}
					// ⑤ 一切失败（含撤销失败）按服务端错误呈现，绝不显示成功
					setNotice({ kind: "warn", text: "保存失败：" + (result.error ?? "未知错误") });
				} catch (error) { setNotice({ kind: "warn", text: "保存失败：" + (error?.message ?? "未知错误") }); }
			};
			return createElement("div", { style: { display: "flex", flexDirection: "column", gap: 16, padding: "0 24px 24px" } },
				createElement("div", { style: { display: "flex", alignItems: "center", gap: 10 } },
					createElement("div", { style: { fontWeight: 600, fontSize: 14 } }, "记忆库"),
					createElement("span", { style: { fontSize: 12, color: state.status === "ok" ? "#2e7d32" : "inherit" } }, statusLabel[state.status])),
				createElement("div", { style: { fontSize: 13, color: "#666", lineHeight: 1.7 } },
					"跨会话长期记忆：偏好 / 事实 / 经验 / 待办 / 会话索引，带版本化与审计。新会话自动注入基线，agent 可随时检索。"),
				state.address ? createElement("div", null,
					createElement("a", {
						style: { cursor: "pointer", fontSize: 13, padding: "6px 16px", borderRadius: 8, border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit" },
						href: state.address, target: "_blank", rel: "noopener noreferrer",
					}, "打开完整管理页（搜索 · 修正 · 删除 · 用户画像）")) : null,
				form ? createElement("div", { style: { borderTop: "1px solid rgba(128,128,128,.25)", paddingTop: 12 } },
					createElement("div", { style: { fontWeight: 600, fontSize: 13, marginBottom: 4 } }, "功能开关"),
					createElement("div", { style: { fontSize: 12, color: "#777", marginBottom: 6 } }, "默认全部关闭，行为与旧版本一致。改动写入 memoryDir/settings.json，重启 DSH 后生效。"),
					SWITCHES.map((item) => createElement(Switch, {
						key: item.key, label: item.label, hint: item.hint,
						checked: form[item.key] === true, disabled: false,
						onChange: (value) => update({ [item.key]: value }),
					})),
					createElement("div", { style: { padding: "8px 0" } },
						createElement("label", { style: { display: "flex", gap: 10, alignItems: "flex-start", cursor: "pointer" } },
							createElement("input", {
								type: "checkbox", checked: form.taskRecallEnabled,
								onChange: (event) => update({ taskRecallEnabled: event.target.checked }),
								style: { marginTop: 3 },
							}),
							createElement("span", null,
								createElement("span", { style: { fontWeight: 500, fontSize: 13 } }, "任务候选提示（实验）"),
								createElement("span", { style: { display: "block", fontSize: 12, color: "#777", lineHeight: 1.6 } },
									"回溯型任务出现唯一字面锚点时，追加一个候选编号。改述、同义提问基本不命中，收益未验证。"))),
						createElement("input", {
							type: "text", value: form.sessionIds,
							placeholder: "授权会话 ID，逗号分隔（留空即不生效）",
							onChange: (event) => update({ sessionIds: event.target.value }),
							style: { marginTop: 6, width: "100%", fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit" },
						})),
					createElement("div", { style: { display: "flex", gap: 10, alignItems: "center", marginTop: 4 } },
						createElement("button", {
							onClick: save,
							style: { cursor: "pointer", fontSize: 13, padding: "6px 16px", borderRadius: 8, border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit" },
						}, "保存设置"),
						notice ? createElement("span", {
							style: { fontSize: 12, color: notice.kind === "warn" ? "#b26a00" : notice.kind === "ok" ? "#2e7d32" : "#666" },
						}, notice.text) : null)) : null,
				state.items.length ? createElement("div", { style: { fontSize: 12.5, color: "#666" } },
					"最近记忆：",
					createElement("div", { style: { marginTop: 6, display: "flex", flexDirection: "column", gap: 4 } },
						state.items.map((m) => createElement("div", { key: m.id },
							"[" + (kindLabel[m.kind] ?? m.kind) + "] " + String(m.content).slice(0, 60))))) : null
			);
		}

		function apply(ctx) {
			const register = () => ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "lm-memory",
				order: 45,
				label: "记忆库",
			}, MemorySection));
			if (ctx.effect) ctx.effect(register);
			else register();
		}

		exports.apply = apply;
		exports.inject = inject;
		// R5 (P0-03)：协议导出 —— 真实客户端请求构造/保存流对真实 settings 路由可测试
		exports.buildSettingsPayload = buildSettingsPayload;
		exports.settingsSaveFlow = settingsSaveFlow;
		exports.formFromState = formFromState;
		exports.stateNotice = stateNotice;
		return module.exports;
	}
});
