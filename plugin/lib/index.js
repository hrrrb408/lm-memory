// dsh-lm-capture v0.1 — cordis 纯函数插件，零依赖。
// 监听 workspace/session-stop 与 session/disposed，把会话里「真实用户输入」
// （source.kind === 'user'，排除 runtime-context 等注入）提炼成一条 episode，
// 追加到 ~/.dsh/memory/pending-episodes.jsonl；由 lm-memory MCP server 在启动/召回时入库。
// 纪律：任何异常都不得抛出宿主进程；只写 stderr；幂等（同一 session 只采一次）。
import fs from "node:fs";
import { boundedIndex } from "../../server/recall-utils.mjs";
import { BLOCKED_MEMORY_IDS_SQL } from "../../server/read-guard.mjs"; // III-B 任务 1：refresh 注入读侧权威（v2 反向传播统一阻断集）
// III-B 任务 1：node:sqlite 容错加载（宿主无该能力时注入过滤降级为放行——不破坏「宿主无 sqlite 降级」契约）
let DatabaseSync = null;
try { ({ DatabaseSync } = await import("node:sqlite")); } catch (e) { try { console.error("queue capture unavailable in Host: node:sqlite import failed"); } catch {} }
import { childEnv } from "../../server/child-env.mjs"; // M0-A (R2-3)：子进程环境白名单单一事实源
import { createTaskRecallHook } from "./task-recall.mjs";
import { createProjectRouter, registerScopedTools } from './project-tools.mjs';
import { createProjectBackends } from './project-backends.mjs';
import { confirmedOutcomes, episodicCandidates, isOutcomeConfirmation } from './confirmed-outcomes.mjs';
import { authorizedRemotePaths, configSourcePath, mergeConfig, migrateLegacyGrant, mutateSettingsTx, policyWriteFailureActive, readSettings, REMOTE_PATHS, resolveRemotePolicy, revocationUnconfirmedActive, saveSettings, SETTINGS_VERSION, settingsPath, writeConfigSource } from './settings.mjs';
import { filterTextsForLLM, filterEvidenceForLLM } from "../../server/guards.mjs"; // v0.15 外发前脱敏/剔除（与 server/helper 同源）+ II-P2 身份化条目过滤
import { encodeEvidenceIdentity, evidenceContentHash } from "../../server/evidence-foundation.mjs"; // II-P2 P2-G1：身份编码与原文哈希单一事实源（纯函数，无 db 依赖）
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const libDir = () => path.dirname(fileURLToPath(import.meta.url));

let MEM_DIR = process.env.LM_MEMORY_DIR || path.join(os.homedir(), ".lm-memory");
let legacyCapture;
function captureStore(dir) {
  return { dir, pending: path.join(dir, 'pending-episodes.jsonl'), marker: path.join(dir, 'captured-sessions.jsonl'), index: new Map(), confirmed: new Set(), loaded: false };
}

const log = (msg) => { try { console.error(`[lm-capture] ${msg}`); } catch {} };

// M0-A：apply 时的 settings 状态（含 degraded/grantedBy），供远程授权判定（resolveRemotePolicy）读取。
let appliedSettingsState = null;

const textHash = (texts) => createHash("sha256").update(texts.join("\u0000")).digest("hex").slice(0, 16);
function loadCaptureIndex(store) {
  try {
    for (const line of fs.readFileSync(store.marker, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (r?.sessionId) store.index.set(r.sessionId, r.hash ?? null); } catch {}
    }
  } catch {}
  store.loaded = true;
}
// v0.15：会话指纹幂等（外审实锤「同 session 二次 stop 的后续纠正不被采集」）。
// 同指纹 = 已采集；指纹变化（会话有新内容）= 允许重新采集，库侧由统一提交入口幂等去重。
function alreadyCaptured(store, sessionId, hash) {
  if (!store.loaded) loadCaptureIndex(store);
  return store.index.get(sessionId) === null || store.index.get(sessionId) === hash;
}
function markCaptured(store, sessionId, hash) {
  store.index.set(sessionId, hash);
  try { fs.appendFileSync(store.marker, JSON.stringify({ ts: new Date().toISOString(), sessionId, hash }) + '\n'); } catch {}
}

function extractSessionModel(session) {
  // 会话真实模型跟随：取最后一条 request/header 的 provider+model（会话中途换模型则以期末为准）
  try {
    let last = null;
    for (const e of session.ownEvents()) {
      if (e?.type === "request/header") last = e?.data?.header?.config ?? null;
    }
    return last && last.provider && last.model ? { provider: last.provider, model: last.model } : null;
  } catch { return null; }
}
// II-P2 P2-G1：身份化采集——每条产出 {identity, seq, rawText, rawHash, inputText, inputHash, workspace}。
// seq 取宿主事件信封（G1 实证稳定锚）；rawText=截断/归一化前原文；inputText=date 前缀组装形态（实际模型输入）；
// identity 按 E-1R 生产编码由 capture 端计算（输入仅来自宿主事件信封，Agent 不可自报——Server 端复算校验）。
// ownEvents 继承前缀排除 + source.kind==='user' 注入排除保持（不扩大采集范围）。
function extractUserEvidence(session, localConfirmations = false, workspace = "") {
  let events;
  try { events = session.ownEvents(); } catch (e) { log(`ownEvents failed: ${e.message}`); return null; }
  const items = [];
  for (const e of events) {
    if (e?.type !== "user/message") continue;
    if (e?.data?.source?.kind !== "user") continue; // 排除 runtime-context / time-context 等注入
    if (typeof e.seq !== "number") continue; // 无宿主 seq 锚的内容不采集（未知来源不获得自动学习资格）
    const text = (e.data.content || []).filter((c) => c?.type === "text").map((c) => c.text).join(" ").trim();
    if (text.length >= 2 && !(localConfirmations && isOutcomeConfirmation(text))) {
      const stamp = e.time ?? e.timestamp ?? e.ts ?? e.data?.timestamp;
      const d = stamp == null ? null : new Date(stamp);
      const date = d && !isNaN(d) ? d.toLocaleDateString("sv") : "unknown";
      const rawText = text;
      const inputText = `[message_date=${date}] ${text}`;
      const rawHash = evidenceContentHash(rawText);
      const inputHash = evidenceContentHash(inputText);
      const identity = encodeEvidenceIdentity(workspace, session.id, e.seq);
      items.push({ identity, seq: e.seq, rawText, rawHash, inputText, inputHash, workspace });
    }
  }
  return items;
}
// 兼容形态：从身份化条目导出 texts（会话摘要 rec 与 dispatchExtraction 既有消费继续可用）
function evidenceTexts(items) { return (items ?? []).map((it) => it.inputText); }

function extractUserTexts(session, localConfirmations = false) {
  let events;
  try { events = session.ownEvents(); } catch (e) { log(`ownEvents failed: ${e.message}`); return null; }
  const texts = [];
  for (const e of events) {
    if (e?.type !== "user/message") continue;
    if (e?.data?.source?.kind !== "user") continue; // 排除 runtime-context / time-context 等注入
    const text = (e.data.content || []).filter((c) => c?.type === "text").map((c) => c.text).join(" ").trim();
    if (text.length >= 2 && !(localConfirmations && isOutcomeConfirmation(text))) {
      const stamp = e.time ?? e.timestamp ?? e.ts ?? e.data?.timestamp;
      const d = stamp == null ? null : new Date(stamp);
      const date = d && !isNaN(d) ? d.toLocaleDateString("sv") : "unknown";
      texts.push(`[message_date=${date}] ${text}`);
    }
  }
  return texts;
}

import { resolveNode, spawnViewer, viewerArgs, viewerPort } from "./startup.mjs";

// A Host without node:sqlite can still load the plugin and start a compatible external
// server. Keep queue writes fail-closed when the Host itself cannot acquire the lock.
let appendQueue;
try {
  ({ appendQueue } = await import("../../server/file-lock.mjs"));
} catch (error) {
  log(`queue capture unavailable in Host: ${error?.message ?? error}`);
  appendQueue = () => { throw error; };
}

function writeServerShim(config) {
  let tempPath;
  try {
    const realServer = ["../../server/memory-server.mjs", "../../../server/memory-server.mjs"]
      .map((r) => path.join(libDir(), r)).find((p) => fs.existsSync(p));
    if (!realServer) { log("server shim skipped: memory-server.mjs not found"); return null; }
    const binDir = path.resolve(MEM_DIR, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const shimPath = path.join(binDir, "lm-memory-server.mjs");
    const content = [
      "#!/usr/bin/env node",
      "// Auto-generated by dsh-lm-memory plugin — rewritten at every host start. Do not edit.",
      "// MCP uses this stable launcher; the absolute server path comes from the installed plugin.",
      'import { pathToFileURL } from "node:url";',
      // v0.15.1 系统级禁外发；M0-A 默认拒绝翻转（ADR-0001）：无任何显式授权路径即注入——
      // settings 缺失/损坏/degraded 的旧版隐式允许一律不继承，未显式授权 = 系统级禁外发。
      // M0-A-R4 (P0-01, I1)：env 快照授权通道废除 —— shim 只携带「事实源文件位置」（LM_POLICY_SOURCE，
      // 部署信息非授权内容）；授权内容由子进程每次判定时实时读取 remote-policy.json 确认。
      // 历史 LM_REMOTE_PATHS 不再注入也不再消费；LM_REMOTE_DISABLED 保留（只收紧的刹车）。
      ...(authorizedRemotePaths(config, appliedSettingsState).length === 0
        ? ['process.env.LM_REMOTE_DISABLED = "1"; // M0-A: 未显式授权 → 系统级禁外发（默认拒绝）']
        : [`process.env.LM_POLICY_SOURCE = ${JSON.stringify(configSourcePath(MEM_DIR))}; // M0-A-R4: YAML 授权事实源位置（内容实时读取确认）`]),
      `await import(pathToFileURL(${JSON.stringify(realServer)}).href);`,
      "",
    ].join("\n");
    tempPath = shimPath + "." + randomUUID() + ".tmp";
    fs.writeFileSync(tempPath, content, { flag: "wx" });
    fs.renameSync(tempPath, shimPath);
    tempPath = null;
    log("server shim written: " + shimPath);
    return shimPath;
  } catch (e) {
    log("shim write error: " + (e?.message ?? e));
    return null;
  } finally {
    if (tempPath) { try { fs.rmSync(tempPath, { force: true }); } catch {} }
  }
}

// ===== viewer 旧版自动升级（v0.10）=====
// 病灶：viewer 是 detached 进程，DSH app 重启杀不掉它；旧 viewer 占着端口且它 spawn 的
// MCP server 子进程也是旧代码（无 announce）→ 管理页写操作永远不进变更热流。
// 探测 /api/version 中的版本和启动配置标识；只替换 OS 确认由此安装启动的进程。
// 无法确认归属的 listener 保持原样，不把其地址发给设置面板。
const execFileSyncSafe = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8", timeout: 3000 }).trim(); } catch { return ""; } };
function pkgVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(libDir(), "../../package.json"), "utf8")).version || "0.0.0"; } catch { return "0.0.0"; }
}
function canReplaceVersion(installed, wanted) {
  if (installed === wanted) return true;
  const [a, preA] = installed.split("-", 2), [b, preB] = wanted.split("-", 2);
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) { if (pa[i] !== pb[i]) return pa[i] < pb[i]; }
  // Do not guess the ordering of distinct prerelease labels.
  return Boolean(preA && !preB);
}
async function probeViewer(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(1500), redirect: "error" });
    if (r.ok) {
      const remote = await r.json();
      if (typeof remote?.version === "string" && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(remote.version)) return remote;
    }
  } catch {}
  return null;
}
function matchesViewer(remote, want) {
  return remote?.version === want.version && remote.startupKey === want.startupKey;
}

async function ensureFreshViewer(port, node, viewerPath, want) {
  const remote = await probeViewer(port);
  if (matchesViewer(remote, want)) return false;
  const listener = () => execFileSyncSafe("lsof", ["-a", "-ti4TCP:" + port, "-sTCP:LISTEN"])
    .split("\n").map(Number).filter((n) => Number.isSafeInteger(n) && n > 1);
  const listeners = listener();
  if (!remote && !listeners.length) return true;
  const [pid] = listeners;
  // The loopback response is not proof of ownership. Require the real listener and
  // exactly our executable, installed script, port, and managed-launch marker.
  const command = [node, ...viewerArgs(viewerPath, port)].join(" ");
  if (listeners.length === 1 && remote?.pid === pid && typeof remote.startupKey === "string"
      && canReplaceVersion(remote.version, want.version)
      && execFileSyncSafe("ps", ["-ww", "-p", String(pid), "-o", "command="]) === command) {
    try { process.kill(pid, "SIGTERM"); log(`stale managed viewer (pid ${pid}) terminated`); } catch {}
    await new Promise((r) => setTimeout(r, 500));
    if (!listener().length && !(await probeViewer(port))) return true;
  }
  log(`viewer startup blocked on ${port}: existing listener is unverified, newer, or could not be stopped`);
  return false;
}

// Owner-only bridge for the Settings page: read the switches, save them, and
// say whether a restart is needed. Nothing here reads memories or the viewer.
// M0-A-R4 (P1-01, 不变量 I5)：响应携带 revision；一切更新必须提交 expectedRevision，
// 过期 revision 写入 → 409 冲突拒绝（旧读者不得覆盖较新用户决策）；
// reset 明确清空全部远程授权（不保留旧 remoteAuthorizations），同样受 revision 约束。
// M0-A-R4 (P1-05, I7)：restricted 受限状态在响应中可见（settings 损坏 + 作用域不可确认）。
function registerSettingsApi(ctx, applied, opts = {}) {
  const snapshot = JSON.stringify(applied.settings);
  const state = () => {
    const current = readSettings(MEM_DIR);
    return {
      settings: current.settings,
      error: current.error,
      revision: current.revision, // P1-01：单调版本号（每次落盘 +1；无可用版本为 null）
      restricted: opts.restricted === true, // P1-05：受限状态可见（配置损坏 + 项目作用域无法确认）
      // R5 (P0-01)：授权不可确认态可见 —— 撤销/收紧写入失败（pending-revocation 标记在场）。
      // M0-A-R6 (B)：双写失败（标记自身写失败）→ 进程内授权写入失效态同样可见（不只以 marker 判断故障）。
      // M0-A-R7 (B1)：DB meta 撤销状态同样可见（跨进程失效载体；宿主重载后 marker 已丢而 meta 载体仍在）。
      policyWriteFailed: (() => { try { return revocationUnconfirmedActive(MEM_DIR); } catch { return policyWriteFailureActive(); } })(),
      applied: {
        projectMemory: applied.settings.projectMemory,
        confirmedOutcomes: applied.settings.confirmedOutcomes,
        allowRemote: applied.settings.allowRemote,
        taskRecall: applied.settings.taskRecall,
      },
      restartRequired: JSON.stringify(current.settings) !== snapshot,
      file: settingsPath(MEM_DIR),
    };
  };
  try {
    ctx.inject?.(["connection"], (host) => {
      const dispose = host.connection.fetch?.register({
        path: "/api/lm-memory-settings",
        methods: ["GET", "POST"],
        requestBody: "buffered",
        fetch: async (request) => {
          if (request.method === "GET") return Response.json(state(), { headers: { "Cache-Control": "no-store" } });
          let body;
          try { body = await request.json(); } catch { return Response.json({ error: "请求体不是合法 JSON" }, { status: 400 }); }
          if (body == null || typeof body !== "object")
            return Response.json({ error: "请求体必须是对象" }, { status: 400 });
          // I5：乐观并发 —— 无 expectedRevision 或非法值一律 400（必须先 GET 获取当前 revision；
          // 0 = settings 尚不存在时的合法起点）。过期 revision → 409。
          const expectedRevision = body.expectedRevision;
          if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
            return Response.json({ error: "更新必须提交 expectedRevision（先 GET 获取当前值）" }, { status: 400 });
          // R5 (P0-03, I5)：损坏（degraded）设置下的受控恢复 —— POST 必须显式 confirmRecovery:true，
          // 防止过期/不知情客户端在损坏态盲目覆盖；恢复成功后 revision 正常化（null→0 起点→1）。
          if (readSettings(MEM_DIR).degraded === true && body.confirmRecovery !== true)
            return Response.json({ error: "设置文件损坏（degraded）：恢复写入需显式确认（confirmRecovery:true）", degraded: true }, { status: 409 });
          if (typeof body.reset === "boolean") {
            // P1-01：reset 纯净重写。M0-A-R6 (D)：reset 语义 = 六条路径有效权限**明确关闭**——
            // 显式写入 allowRemote:false + 全路径 remoteAuthorizations{enabled:false}（声明即接管，
            // 之后 YAML 显式授权不得在 reset 后回退生效），不保留旧 remoteAuthorizations。
            const reset = mutateSettingsTx(MEM_DIR, () => ({ next: {
              version: SETTINGS_VERSION, projectMemory: false, confirmedOutcomes: false, allowRemote: false,
              taskRecall: { enabled: false, sessionIds: [] },
              remoteAuthorizations: Object.fromEntries(REMOTE_PATHS.map((p) => [p, { enabled: false }])),
            } }), { expectedRevision });
            if (!reset.ok) return Response.json({ error: reset.error, fields: reset.fields }, { status: reset.reason === 'conflict' ? 409 : 400 });
            return Response.json(state());
          }
          const payload = { ...body };
          delete payload.expectedRevision; // 协议字段不进 schema 校验
          const result = saveSettings(MEM_DIR, payload, { expectedRevision });
          if (!result.ok) return Response.json({ error: result.error, fields: result.fields }, { status: result.reason === 'conflict' ? 409 : 400 });
          return Response.json(state());
        },
      });
      if (dispose && host.effect) host.effect(() => dispose);
    });
  } catch (error) { log(`settings bridge unavailable: ${error?.message ?? error}`); }
}

function initializeStartup(ctx, config) {
  const port = viewerPort(config?.viewer);
  if (config?.viewer && !port) log("viewer disabled: expected an integer port from 1 to 65535");
  const memoryDir = path.resolve(MEM_DIR);
  const version = pkgVersion();
  // M0-A 默认拒绝翻转 + T1 分路径授权：无任何显式授权路径（resolveRemotePolicy 全拒）→ viewer 按禁远启动；
  // 有授权路径 → 注入 LM_REMOTE_PATHS 正向清单（不再注入 LM_REMOTE_ALLOWED——撤销后历史 env 不得放行，T5）。
  // startupKey 含 remoteDisabled，授权翻转会让存量 viewer 在下次启动被判 stale 自动升级——这正是期望行为。
  const authorizedPaths = authorizedRemotePaths(config, appliedSettingsState);
  const remoteDisabled = authorizedPaths.length === 0;
  const want = { version, startupKey: createHash("sha256").update(JSON.stringify([version, memoryDir, remoteDisabled])).digest("hex") };
  try {
    // DSH 0.2.2: this exact route uses the authenticated owner-only /api bridge,
    // including Desktop's dsh-app://app carrier. No memory or directory is proxied.
    ctx.inject?.(["connection"], (host) => host.connection.fetch?.register({
      path: "/api/lm-memory-viewer",
      methods: ["GET"],
      requestBody: "buffered",
      fetch: async () => {
        const remote = port ? await probeViewer(port) : null;
        const status = !port ? "disabled" : !remote ? "offline" : matchesViewer(remote, want) ? "ready" : "stale";
        // SEC-PORT-01：会话与宿主凭证随 bridge 下发（bridge 经 DSH owner-only 鉴权）——
        // 面板链接 ?s= 引导浏览器会话；面板 fetch 以 X-Viewer-Host 携带 hostToken（宿主通道双要素）。
        // 凭证文件由 viewer 启动写入（chmod 0600）；读取失败 → null（旧版 viewer 无鉴权不受影响）。
        let session = null, hostToken = null;
        if (status === "ready" && port) {
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(memoryDir, ".viewer-session"), "utf8"));
            if (raw?.port === port && typeof raw.token === "string") session = raw.token;
            if (raw?.port === port && typeof raw.hostToken === "string") hostToken = raw.hostToken;
          } catch {}
        }
        return Response.json({ port, status, session, hostToken }, { headers: { "Cache-Control": "no-store" } });
      },
    }));
  } catch (error) { log(`viewer address bridge unavailable: ${error?.message ?? error}`); }
  const shimPath = writeServerShim(config);
  const node = resolveNode({ log });
  if (!node) return;
  if (shimPath) {
    // The DSH MCP row waits for this service, including when a shim cannot be written.
    try { ctx.provide?.("lmMemoryStartup", { node, shimPath, memoryDir }); }
    catch (error) { log(`MCP startup registration error: ${error?.message ?? error}`); }
  }
  if (!port) return;
  const viewerPath = ["../../server/viewer.mjs", "../../../server/viewer.mjs"]
    .map((r) => path.join(libDir(), r)).find((p) => fs.existsSync(p));
  if (!viewerPath) { log("viewer skipped: viewer.mjs not found"); return; }
  void ensureFreshViewer(port, node, viewerPath, want).then((shouldStart) => {
    if (!shouldStart) return;
    // M0-A (R2-3/T4)：viewer 进程 env 白名单收敛（此前 {...process.env} 全量，宿主一切 *_KEY 可达）——
    // 同一 childEnv 单一事实源；viewer 自身的外呼门另由 resolveRuntimePolicy 每次实时判定。
    spawnViewer(node, viewerPath, port, childEnv(process.env, {
      allowRemote: !remoteDisabled, // 授权 → viewer 进程可按实时事实源传递给 server 子进程
      set: {
        LM_MEMORY_DIR: memoryDir,
        LM_VIEWER_STARTUP_KEY: want.startupKey,
        // M0-A-R4 (P0-01, I1)：viewer 正向通道 = LM_POLICY_SOURCE（事实源位置，非授权内容）；
        // 未授权（remoteDisabled）注入 LM_REMOTE_DISABLED=1。缺席不再等于放行；
        // LM_REMOTE_PATHS / LM_REMOTE_ALLOWED 已废除——历史 env 残留不构成放行（T5/I1）。
        ...(remoteDisabled ? { LM_REMOTE_DISABLED: "1" } : { LM_POLICY_SOURCE: configSourcePath(memoryDir) }),
      },
    }), log);
  }).catch((error) => log(`viewer ensure error: ${error?.message ?? error}`));
}

function dispatchExtraction(session, texts, config, dir, evidenceInputs = null) {
  try {
    // v0.15 allowRemote 开关；M0-A 默认拒绝翻转（ADR-0001）：唯一判定见 settings.mjs resolveRemotePolicy ——
    // allowRemote !== true 一律拦截（settings 缺失/损坏/degraded 的旧版隐式允许不再继承）；extract===false 语义保留。
    if (config?.extract === false || texts.length < 2) return true;
    const policy = resolveRemotePolicy(config, appliedSettingsState);
    if (!policy.allowed) {
      log(`extraction blocked: remote not authorized (${policy.grantedBy ?? policy.reason}) ${session.id}`); // 不含凭据值
      return true;
    }
    const jobsDir = path.join(dir, 'extraction-jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    // v0.16 文件名带 rev（第七轮外审实锤竞态：文件名固定为 sessionId 时，续聊的新 dispatch 覆盖同一路径，
    // 旧 worker（仍在跑几十秒 LLM）完成时 rmSync 删掉的是【新任务】）——rev 入名 = 每次派发独立文件，互不覆盖。
    // v0.16.1：rev 含冒号/点号，Windows 文件名非法 → 清洗为安全字符。
    const rev = new Date().toISOString();
    const jobFile = path.join(jobsDir, `${session.id}-${rev.replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(jobFile, JSON.stringify({
      protocol: 'ii-p2', // P2-FIX-2：显式协议版本——新协议任务缺 evidenceInputs/inputSnapshot = 损坏（fail-closed），不静默降级旧协议
      sessionId: session.id,
      rev, // v0.15.3 来源 revision：job 创建时固定——重跑同 job 复用同一 rev，
      // 候选 eid 与版本序都从它派生（复核实锤：helper 每次跑换新身份+刷新时间，旧 job 重跑会退回新摘要）
      date: new Date().toLocaleDateString("sv"),
      cwd: session.header?.cwd ?? "",
      texts,
      evidenceInputs: Array.isArray(evidenceInputs) && evidenceInputs.length ? evidenceInputs : undefined, // II-P2 P2-G1：身份化输入清单（无 seq 锚的旧采集形态缺省=旧协议任务，不经证据门）
      llm: typeof config?.llm === "object" ? config.llm : {}, // {model, baseURL, apiKeyEnv} 显式配置优先
      sessionModel: extractSessionModel(session) || undefined, // 会话真实模型（request/header），未显式配置时跟随
    }), { mode: 0o600 }); // M0-A (R2-5)：job 含用户原文，落盘即 0600（与 settings.json 同级）
    // v0.16.2 任务协议（第九轮复核实锤：插件直接 spawn 绕过登记/领取，双 worker 出现在首次执行）：
    // 插件只写「待派发通知」，server 消费通知后执行「登记→原子领取→spawn」，与恢复器完全同一入口。
    appendQueue(path.join(dir, 'pending-jobs.jsonl'), { sessionId: session.id, rev, jobFile: path.basename(jobFile) });
    log(`extraction dispatched: ${session.id} (${texts.length} msgs)`);
    return true;
  } catch (e) {
    log(`extract dispatch error: ${e?.message ?? e}`);
    return false;
  }
}

function capture(session, config, store = legacyCapture) {
  if (!store) return;
  try {
    if (config?.projectMemory === true && config.confirmedOutcomes === true) {
      for (const outcome of confirmedOutcomes(session)) {
        // Stable event identity is deduped by the existing transactional consumer.
        if (store.confirmed.has(outcome.eid)) continue;
        appendQueue(path.join(store.dir, 'pending-memories.jsonl'), outcome);
        if (store.confirmed.size >= 2048) store.confirmed.clear();
        store.confirmed.add(outcome.eid);
      }
      // M3（Phase 3）：情景记忆候选——同通道同一事务性消费端去重（B2v 宿主信号切分管线）
      for (const epi of episodicCandidates(session)) {
        if (store.confirmed.has(epi.eid)) continue;
        appendQueue(path.join(store.dir, 'pending-memories.jsonl'), epi);
        if (store.confirmed.size >= 2048) store.confirmed.clear();
        store.confirmed.add(epi.eid);
      }
    }
    const cwd0 = session.header?.cwd ?? session.meta?.cwd ?? "";
    const evidenceItems = extractUserEvidence(session, config?.projectMemory === true && config.confirmedOutcomes === true, cwd0);
    if (!evidenceItems || !session?.id) return;
    const rawTexts = evidenceTexts(evidenceItems);
    // v0.15 外发前防线：脱敏/剔除发生在任何落盘（会话卡首末句、提炼 job）之前——
    // 修复外审实锤「原始文本先写 job/pending，SECRET 检查来不及」。
    // II-P2 P2-G2：身份化条目过滤（同源语义）——optout 条目整条剔除（不进模型输入），secret 条目占位替换+inputHash 重算（rawHash 原文绑定不变）。
    const filtered = filterEvidenceForLLM(evidenceItems, (op, d) => log(`${op} ${JSON.stringify(d)}`), (t) => evidenceContentHash(t));
    const { dropped, redacted } = filtered;
    const evidenceInputs = filtered.entries.map(({ identity, seq, rawHash, inputHash, inputText, workspace }, pos) => ({ identity, seq, rawHash, inputHash, inputText, workspace, position: pos })); // position=实际输入数组下标（发言时间顺序，P2-FIX 最终收口：权威绑定位置+identity+input_hash）
    const texts = evidenceTexts(filtered.entries);
    if (dropped || redacted) log(`filtered before persist: ${dropped} dropped, ${redacted} redacted`);
    if (!texts.length) return;
    const hash = textHash(texts);
    if (alreadyCaptured(store, session.id, hash)) return;
    const min = Number.isFinite(config?.minUserMessages) ? config.minUserMessages : 2;
    if (texts.length < min) return;
    const cwd = session.header?.cwd ?? session.meta?.cwd ?? "";
    const date = new Date().toLocaleDateString("sv"); // v0.16 本地时区日期（第七轮外审实锤：UTC 截断使凌晨写入的日期回退一天）
    const first = texts[0].replace(/\s+/g, " ").slice(0, 120);
    const last = texts[texts.length - 1].replace(/\s+/g, " ").slice(0, 80);
    const rec = {
      sessionId: session.id,
      kind: "episode",
      content: `会话 ${date}｜${cwd || "未知目录"}｜${texts.length} 条用户输入｜首问「${first}」｜末问「${last}」`,
      tags: "auto-capture",
      eventDate: date,
      capturedAt: new Date().toISOString(),
    };
    fs.mkdirSync(store.dir, { recursive: true });
    appendQueue(store.pending, rec);
    if (dispatchExtraction(session, texts, config, store.dir, evidenceInputs)) markCaptured(store, session.id, hash);
    log(`captured ${session.id} (${texts.length} user msgs)`);
  } catch (e) {
    log(`capture error: ${e?.message ?? e}`);
  }
}

// ===== lm-refresh（v0.10）：记忆变更实时推送给「已开会话」 =====
// 病灶：会话只在启动时读一次记忆快照（current.md），之后记忆库的更新对它不可见，
// 旧会话要碰壁才发现新流程。解法：agent/pre-step 瀑布管道里检查 changes.jsonl
// （server 侧 announce() 追加的变更热流），有新记忆就往本 step 的消息列表尾部
// 注入一条 user 消息（source.kind=lm-memory-refresh，同 time-context 形状），
// 模型在下一步立刻看到——持续记忆流 + 场景触发（前瞻记忆）的最小实现。
// 纪律：异常静默不抛宿主；per-session 字节 offset 幂等；无变更零成本（一次 stat）。
const refreshOffsets = new Map(); // legacy sessionId -> consumed offset
const seenEventIds = new Map();
const INJECT_OPS = new Set(["remember", "correct", "forget", "pin", "unpin", "wake"]);
const OP_LABEL = { remember: "新增", correct: "修正", forget: "删除", pin: "置顶", unpin: "取消置顶", wake: "唤醒" };
const KIND_LABEL = { preference: "偏好", fact: "事实", procedure: "经验", todo: "待办", episode: "会话" };

function readNewChanges(file, offset) {
  let st;
  try { st = fs.statSync(file); } catch { return { changes: [], newOffset: offset }; }
  let from = offset;
  if (st.size < from) from = 0; // 文件被清理/轮转 → 重头读
  if (st.size <= from) return { changes: [], newOffset: from };
  const buf = Buffer.alloc(st.size - from);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
  const text = buf.toString("utf8");
  const changes = [];
  let consumed = 0;
  const lines = text.split("\n");
  const complete = lines.slice(0, -1); // 末行可能半截（写方正在追加），不消费
  for (const line of complete) {
    consumed += Buffer.byteLength(line, "utf8") + 1;
    if (!line.trim()) continue;
    try { changes.push(JSON.parse(line)); } catch {}
  }
  return { changes, newOffset: from + consumed };
}

function buildDeltaText(changes) {
  const injectable = changes.filter((c) => INJECT_OPS.has(c.op));
  const dormantIds = changes.flatMap((c) => (c.op === "dormant" && Array.isArray(c.ids) ? c.ids : []));
  if (!injectable.length && !dormantIds.length) return null;
  const hhmm = (ts) => { try { const d = new Date(ts); return isNaN(d) ? String(ts).slice(11, 16) : d.toTimeString().slice(0, 5); } catch { return ts; } };
  const clip = (s, n) => { s = String(s ?? ""); return s.length > n ? s.slice(0, n) + "…" : s; };
  const lines = injectable.slice(0, 8).map((c) => {
    const idpart = c.new_id ?? c.id;
    return `- [${hhmm(c.ts)} ${OP_LABEL[c.op] ?? c.op}]${c.kind ? `[${KIND_LABEL[c.kind] ?? c.kind}] ` : " "}${clip(c.content, 160)}${idpart != null ? `（id=${idpart}${c.version ? ` v${c.version}` : ""}）` : ""}${c.reason ? `｜原因：${clip(c.reason, 60)}` : ""}`;
  });
  let out = "【记忆库实时更新】本会话运行期间，记忆库写入了以下变更（晚于本会话启动时加载的记忆快照）：";
  if (lines.length) out += "\n" + lines.join("\n");
  if (injectable.length > 8) out += `\n- …另有 ${injectable.length - 8} 条变更（memory_list 可查全量）`;
  if (dormantIds.length) out += `\n- 另有 ${dormantIds.length} 条长期未召回的记忆转入休眠（默认召回不包含；scope=dormant 可查）。`;
  out += "\n与当前任务相关的（尤其流程/坑/铁律类）一律以最新内容为准，需要全文调 memory_recall；标记「删除」的条目不要再引用；无关则忽略本条。";
  return boundedIndex(out, 8192, 40);
}

// III-B 任务 1：refresh 注入读侧权威——返回当前失效记忆 id 集合（invalidated 位 + 统一阻断 SQL）。
// DB 不存在（全新安装无记忆）→ 空 Set（无失效=全部放行）；其他读取异常 → 空 Set + 留痕（不抛宿主）。
function blockedInjectionIds(dir) {
  try {
    const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const ids = db.prepare(`SELECT id AS v FROM memories WHERE invalidated = 1
      UNION
      SELECT id FROM memories WHERE id IN (${BLOCKED_MEMORY_IDS_SQL})`).all().map((r) => Number(r.v));
    db.close();
    return { ids: new Set(ids), ok: true };
  } catch (e) {
    return { ids: null, ok: false }; // G3：无法确认（查询失败）——调用方全阻断
  }
}

function refreshHook(config, directory = () => MEM_DIR, offsets = refreshOffsets, seenIds = seenEventIds) {
  return async (payload, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind === "reject" || payload?.signal?.aborted) return decision;
      if (config?.refresh === false) return decision;
      const sid = payload?.agent?.session?.id ?? payload?.agent?.id;
      if (!sid) return decision;
      const dir = directory(payload);
      if (!dir) return decision;
      const file = path.join(dir, 'changes.jsonl');
      let st;
      try { st = fs.statSync(file); } catch { return decision; } // 无热流文件=尚无变更
      let offset = offsets.get(sid);
      if (offset === undefined) { offsets.set(sid, st.size); return decision; }
      const { changes, newOffset } = readNewChanges(file, offset);
      offsets.set(sid, newOffset);
      // v0.15.3：稳定事件身份去重——单次遍历内「检查即登记」，同批重复 eid 与跨 offset 重发都只应用一次
      // （复核实锤：先过滤整批再统一登记，批内两条相同 eid 会漏网注入两次）
      let seen = seenIds.get(sid);
      if (!seen) { seen = new Set(); seenIds.set(sid, seen); }
      const fresh = [];
      for (const c of changes) {
        if (!c.eid || !seen.has(c.eid)) { fresh.push(c); if (c.eid) seen.add(c.eid); }
      }
      // III-B 任务 1：refresh 注入读侧权威——失效记忆的携带内容事件（correct/wake）不得注入。
      // 直查 memory.db 只读连接（插件与库同机同用户；复用 Server 统一阻断 SQL——环/多 origin/悬空/撤销 fail-closed）。
      const auth = blockedInjectionIds(dir);
      if (!auth.ok) { log(`refresh blocked: auth unavailable — injecting nothing (fail-closed)`); return decision; } // G3 无法确认全阻断
      const blocked = auth.ids;
      const safe = blocked.size
        ? fresh.filter((c) => c.content == null || !(blocked.has(Number(c.old_id)) || blocked.has(Number(c.new_id ?? c.id))))
        : fresh;
      const text = safe.length ? buildDeltaText(safe) : null;
      if (!text) return decision;
      log(`refresh push to session ${String(sid).slice(0, 8)}…: ${changes.length} changes`);
      return {
        ...decision,
        messages: [...decision.messages, {
          role: "user",
          id: randomUUID(),
          content: [{ type: "text", text }],
          source: { kind: "lm-memory-refresh", form: "snapshot", sections: [{ name: "lm-memory-refresh", text }] },
        }],
      };
    } catch (e) { log(`refresh error: ${e?.message ?? e}`); return decision; }
  };
}

function registerProjectLifecycle(ctx, router, config, signal) {
  const active = new WeakMap();
  const sessions = new Map();
  const stores = new Map();
  const offsets = new Map(), seenIds = new Map();
  const refresh = refreshHook(config, payload => active.get(payload?.agent?.session)?.dir, offsets, seenIds);
  const automatic = createTaskRecallHook(config, session => !signal.aborted && active.get(session)?.dir);
  const finish = session => {
    const state = active.get(session);
    if (!signal.aborted && state && config.capture !== false) capture(session, config, state.store);
  };
  ctx.on('agent/pre-step', async (payload, next) => {
    const session = payload?.agent?.session;
    if (!signal.aborted && !payload?.signal?.aborted && session && !active.has(session)) {
      const dir = await router.bind(session);
      if (dir && !signal.aborted && !payload?.signal?.aborted) {
        let store = stores.get(dir);
        if (!store) { store = captureStore(dir); stores.set(dir, store); }
        active.set(session, { dir, store });
        sessions.set(session.id, session);
      }
    }
    return refresh(payload, automatic ? () => automatic(payload, next) : next);
  });
  ctx.on('workspace/session-stop', ({ sessionId } = {}) => { const session = sessions.get(sessionId); if (session) finish(session); });
  ctx.on('session/disposed', session => {
    finish(session);
    if (sessions.get(session?.id) === session) sessions.delete(session.id);
    offsets.delete(session?.id); seenIds.delete(session?.id);
    active.delete(session);
  });
}

// 项目 server 子进程环境：白名单转发 + 显式嵌入/外发开关（导出以便单测）。
// M0-A (R2-3)：白名单收窄单一事实源（server/child-env.mjs）—— HOME/USERPROFILE 不再转发
//（credentials.yaml 兜底读已关闭；模型缓存由 LM_EMBED_CACHE / LM_MEMORY_DIR 显式锚定，不依赖 HOME）。
// M0-A-R4 (P0-01, I1)：policySource —— 与 legacy shim 同一正向通道语义（YAML 授权事实源的「位置」）；
// 项目 server 子进程每次判定实时读取（主库 settings 撤销/YAML 撤销 → 事实源重写 → 长驻 backend 即时生效）。
// LM_REMOTE_PATHS 快照通道已废除，永不注入、永不消费。
export function projectServerEnv(processEnv, { allowRemote, keyEnv, embed, policySource }) {
  return childEnv(processEnv, { allowRemote, keyEnv, embed, set: policySource ? { LM_POLICY_SOURCE: policySource } : {} });
}

// M0-A-R5 (P1-01, I1 澄清)：项目 backend 授权计划 —— 区分「全局禁远」与「单路径未授权」。
// 外审反例：startProjectTools 以 extract 权限决定 childEnv 全局禁远 → 仅授权 embed 时 backend 被注入
// LM_REMOTE_DISABLED=1，embed 正向也不可用。修复语义：
//   · allowRemote = 存在任一授权路径（零授权才注入全局禁远；LM_REMOTE_DISABLED 依旧只收紧，其缺席永不等于放行）；
//   · keyEnv 仅随 extract 授权转发（单路径未授权 ≠ 全局禁远；分路径门 resolveRuntimePolicy 在子进程实时裁决）；
//   · I6 不变：凭据存在性与凭据-端点绑定仍在每次实际外呼前重验。
export function projectBackendRemotePlan(config, state = null) {
  const allowed = (p) => resolveRemotePolicy(config, state, p).allowed;
  const extractAllowed = allowed('extract');
  return {
    allowRemote: REMOTE_PATHS.some(allowed),
    extractAllowed,
    keyEnv: extractAllowed ? config?.llm?.apiKeyEnv : undefined,
  };
}

function startProjectTools(ctx, config, signal) {
  signal.throwIfAborted();
  const base = path.resolve(config.memoryDir || process.env.LM_MEMORY_DIR || path.join(os.homedir(), '.lm-memory'));
  const command = resolveNode({ log });
  if (!command) return;
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const router = createProjectRouter(base);
  // M0-A-R3（需求7）：project 与 legacy 同一授权解析契约；M0-A-R5 (P1-01)：授权计划区分全局禁远与
  // 单路径未授权（embed-only → backend 不注入 LM_REMOTE_DISABLED，embed 正向可用、extract 分路径门拒绝）。
  const plan = projectBackendRemotePlan(config, appliedSettingsState);
  // M0-A-R4 (P0-01)：项目 backend 子进程的 YAML 授权事实源 = 主库 remote-policy.json（位置显式注入）。
  // 主库 YAML 撤销 → 插件重新 apply 重写事实源 → 长驻项目 backend 实时拒绝（需求 P0-01 场景④）。
  const policySource = configSourcePath(base);
  // 项目库默认关本地双语嵌入（省内存/CPU）。projectEmbed: true 才启用；
  // 关闭时语义召回、emb 相似度冲突发现与图谱 similar 边都不可用（FTS 字面检索仍在）。
  const embed = config.projectEmbed === true && process.env.LM_EMBED !== '0';
  const backends = createProjectBackends({ command, server: path.join(libDir(), '../../server/memory-server.mjs'),
    env: projectServerEnv(process.env, { allowRemote: plan.allowRemote, keyEnv: plan.keyEnv, embed, policySource }) });
  const close = () => { void backends.close(); };
  signal.addEventListener('abort', close, { once: true });
  try {
    const unregister = registerScopedTools(ctx, router, backends, signal);
    if (signal.aborted) { unregister(); return; }
    signal.addEventListener('abort', unregister, { once: true });
    registerProjectLifecycle(ctx, router, { ...config, allowRemote: plan.extractAllowed }, signal);
    log('scoped memory tools loaded');
  } catch (error) {
    close();
    throw error;
  }
}

export default function apply(ctx, config) {
  try {
    if (config?.memoryDir) MEM_DIR = String(config.memoryDir);
    // The settings page writes settings.json; it only overrides the switches it
    // owns, and takes effect on the next start.
    const state = readSettings(MEM_DIR);
    appliedSettingsState = state; // M0-A：授权判定数据源（degraded → resolveRemotePolicy 一律禁止）
    // M0-A (T3)：旧授权迁移落盘（grantedBy:'legacy-settings' 原子写回 + 审计流事件）——幂等（已标记即跳过）；
    // 默认生成值/损坏文件/未知版本一律不迁移（不得把默认生成值洗白成历史授权）。
    migrateLegacyGrant(MEM_DIR, (op, data) => {
      try { fs.appendFileSync(path.join(MEM_DIR, 'log.jsonl'), JSON.stringify({ ts: new Date().toISOString(), op, by: 'plugin:lm-memory', ...data }) + '\n'); } catch {}
    });
    if (state.degraded) log(`remote_policy_degraded: ${state.error}`); // fail-closed 可见性（远程一律禁止）
    // M0-A-R4 (P0-01, I1/I3)：YAML 授权事实源实时重写 —— cordis config 变化 → 宿主重放 apply →
    // remote-policy.json 更新 → 长驻子进程每次判定实时读取确认（env 快照通道已废除）。
    // 用原始 config（未经 settings 接管），接管语义由子进程 resolveRuntimePolicy 与插件侧同一契约执行。
    // M0-A-R5 (P0-01, I3 扩展)：撤销/收紧写入失败 → 授权不可确认态（持久标记由 writeConfigSource 落盘，
    // 子进程 resolveRuntimePolicy 对事实源承载路径一律拒绝，直到重写成功清除）：审计留痕（目标路径+失败类别）
    // + console.error + 设置页 policyWriteFailed（宿主与用户可见）。已发出的网络请求不可撤回，仅阻断后续判定。
    const sourceWrite = writeConfigSource(MEM_DIR, config ?? {});
    if (!sourceWrite.ok) {
      log(`remote_policy_write_failed: ${sourceWrite.error}`);
      try { fs.appendFileSync(path.join(MEM_DIR, 'log.jsonl'), JSON.stringify({
        ts: new Date().toISOString(), op: 'remote_policy_write_failed', by: 'plugin:lm-memory',
        target: configSourcePath(MEM_DIR), category: sourceWrite.category ?? 'unknown',
        tightening: sourceWrite.tightening === true, deniedPaths: sourceWrite.deniedPaths ?? [],
        pendingRevocation: sourceWrite.pendingRevocation === true,
        // M0-A-R7 (B1)：跨进程失效载体可见（marker/meta；审计可核对双写失败时的兜底通道）
        metaRevocationState: sourceWrite.metaRevocationState === true,
        revocationCarrier: sourceWrite.revocationCarrier ?? null,
        error: sourceWrite.error,
      }) + '\n'); } catch {}
    }
    if (!legacyCapture || legacyCapture.dir !== MEM_DIR) legacyCapture = captureStore(MEM_DIR);
    config = mergeConfig(config ?? {}, state);
    // M0-A-R4 (P1-05, 不变量 I7)：settings 损坏且项目作用域无法确认（YAML 未显式 projectMemory:true）
    // → 进入 restricted 受限状态：不回退 legacy 全局库读写（不启动全局服务/采集/热流），
    // 仅保留设置页桥（用户可见状态 + 修复入口）。YAML 显式项目模式不受影响（作用域可确认）。
    if (state.degraded && config.projectMemory !== true) {
      log(`remote_policy_restricted: ${state.error}`);
      try { fs.appendFileSync(path.join(MEM_DIR, 'log.jsonl'), JSON.stringify({ ts: new Date().toISOString(), op: 'remote_policy_restricted', by: 'plugin:lm-memory', reason: String(state.error).slice(0, 160) }) + '\n'); } catch {}
      registerSettingsApi(ctx, state, { restricted: true });
      return;
    }
    registerSettingsApi(ctx, state);
    if (config?.projectMemory === true) {
      // No legacy startup service, capture, global deltas or Viewer in scoped mode.
      ctx.inject(['tools'], scoped => scoped.effect(() => {
        const lifetime = new AbortController();
        try { startProjectTools(scoped, config, lifetime.signal); }
        catch (error) { log(`scoped memory startup failed: ${error?.message ?? error}`); }
        return () => lifetime.abort();
      }));
      return;
    }
    try { initializeStartup(ctx, config); }
    catch (error) { log(`startup error: ${error?.message ?? error}`); }
    // 悬浮按钮已移除：设置 → 记忆库 是正式入口（用户反馈悬浮球多余）
    const sessions = new Map();
    const byId = (sessionId) => {
      try { return ctx.sessions?.get?.(sessionId) ?? sessions.get(sessionId) ?? null; } catch { return sessions.get(sessionId) ?? null; }
    };
    const track = (session) => {
      if (!session?.id) return;
      sessions.set(session.id, session);
      if (globalThis.__lmCaptureSessions) globalThis.__lmCaptureSessions.add(session);
    };
    globalThis.__lmCaptureSessions ??= new Set();
    globalThis.__lmCaptureConfig ??= config;
    ctx.on("session/created", (session) => { track(session); log(`event: session/created ${session?.id}`); });
    ctx.on("workspace/session-stop", ({ sessionId } = {}) => {
      log(`event: workspace/session-stop ${sessionId}`);
      const session = sessionId ? byId(sessionId) : null;
      if (session) capture(session, config);
    });
    ctx.on("session/disposed", (session) => {
      log(`event: session/disposed ${session?.id}`);
      try { refreshOffsets.delete(session?.id); } catch {}
      try { seenEventIds.delete(session?.id); } catch {}
      capture(session, config);
    });
    // lm-refresh：每个 step 前检查记忆变更热流，有新记忆就注入 delta（config.refresh=false 关闭）
    ctx.on("agent/pre-step", refreshHook(config));
    const taskRecallHook = createTaskRecallHook(config, MEM_DIR);
    if (taskRecallHook) ctx.on("agent/pre-step", taskRecallHook);
    // headless/一次性进程：进程退出时同步落盘（桌面常驻进程下由上面的实时事件覆盖）
    if (!globalThis.__lmCaptureExitHooked) {
      globalThis.__lmCaptureExitHooked = true;
      process.on("exit", () => {
        try {
          for (const session of globalThis.__lmCaptureSessions) capture(session, globalThis.__lmCaptureConfig);
        } catch {}
      });
    }
    log("plugin loaded");
  } catch (e) {
    log(`apply error: ${e?.message ?? e}`);
  }
}
