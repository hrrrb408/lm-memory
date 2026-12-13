// Viewer startup owns only the exact detached process it launched; unverified legacy
// listeners must survive, and the settings bridge must not point at their data.
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import apply from "../plugin/lib/index.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lm-viewer-e2e-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const oldProc = spawn(process.execPath, ["-e", `// legacy viewer.mjs stub (no /api/version)
  const server = require('node:http').createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.listen(0, '127.0.0.1', () => process.send(server.address().port));`
], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
const oldExited = once(oldProc, "exit");
const observedPids = new Set();
let route;
const ctx = {
  on() {},
  inject(_, register) { register({ connection: { fetch: { register: (r) => { route = r; } } } }); },
};

async function poll(fn, predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    try { const value = await fn(); if (predicate(value)) return value; } catch {}
    await sleep(100);
  } while (Date.now() < deadline);
  assert.fail("viewer condition not reached before deadline");
}

try {
  const [port] = await once(oldProc, "message");
  const url = `http://127.0.0.1:${port}/api/version`;
  const readVersion = async () => (await fetch(url, { signal: AbortSignal.timeout(1000) })).json();
  const bridge = async () => (await route.fetch()).json();
  const settings = { memoryDir: TMP, viewer: port };

  apply(ctx, settings);
  await sleep(750);
  assert.equal((await fetch(url)).status, 404);
  assert.equal(oldProc.exitCode, null);
  assert.equal(oldProc.signalCode, null);
  const b1 = await bridge(); assert.deepEqual({ port: b1.port, status: b1.status }, { port, status: "offline" }); assert.ok(b1.session === null && b1.hostToken === null, "offline 双凭证 null");
  console.log("✓ unverified legacy listener stays alive and hidden from settings");

  oldProc.kill("SIGTERM");
  await oldExited;
  apply(ctx, settings);
  const fresh = await poll(readVersion, (data) => data.version === version && typeof data.startupKey === "string");
  assert.ok(Number.isInteger(fresh.pid) && fresh.pid > 1);
  observedPids.add(fresh.pid);
  const bR = await bridge(); assert.deepEqual({ port: bR.port, status: bR.status }, { port, status: "ready" }); assert.ok(typeof bR.session === "string" && typeof bR.hostToken === "string", "ready 双凭证字符串");
  apply(ctx, settings);
  await sleep(750);
  assert.equal((await readVersion()).pid, fresh.pid);
  console.log("✓ spawned viewer reports matching version and repeated startup preserves it");

  let inspectable = false;
  try {
    const options = { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] };
    const listeners = execFileSync("lsof", ["-a", "-ti4TCP:" + port, "-sTCP:LISTEN"], options).trim().split("\n");
    inspectable = listeners.includes(String(fresh.pid)) && Boolean(execFileSync("ps", ["-ww", "-p", String(fresh.pid), "-o", "command="], options).trim());
  } catch {}
  const noRemote = { ...settings, allowRemote: false, memoryDir: path.join(TMP, "changed") };
  delete process.env.LM_REMOTE_DISABLED;
  apply(ctx, noRemote);
  // The mismatched process must not be offered to settings, even if it cannot be replaced.
  const state = await bridge();
  assert.ok(["offline", "stale"].includes(state.status), JSON.stringify(state));
  if (inspectable) {
    const replaced = await poll(readVersion, (data) => data.pid !== fresh.pid && data.startupKey && data.startupKey !== fresh.startupKey);
    observedPids.delete(fresh.pid);
    observedPids.add(replaced.pid);
    const bR2 = await bridge(); assert.deepEqual({ port: bR2.port, status: bR2.status }, { port, status: "ready" }); assert.ok(typeof bR2.session === "string" && typeof bR2.hostToken === "string", "replaced ready 双凭证");
    console.log("✓ changed directory/policy replaces only the exact managed viewer");
  } else {
    const bS = await bridge(); assert.deepEqual({ port: bS.port, status: bS.status }, { port, status: "stale" }); assert.ok(bS.session === null && bS.hostToken === null, "stale 双凭证 null");
    assert.equal((await readVersion()).pid, fresh.pid);
    console.log("✓ viewer remains hidden and untouched when lsof/ps cannot confirm ownership");
  }
} finally {
  if (oldProc.exitCode === null && oldProc.signalCode === null) oldProc.kill("SIGTERM");
  for (const pid of observedPids) { try { process.kill(pid, "SIGTERM"); } catch {} }
  fs.rmSync(TMP, { recursive: true, force: true });
}

// ---- M0-A（E3/E4 + T1/T5）：viewer 冲突复核/画像的分路径显式授权门 ----
// 未授权（settings.json 无 remoteAuthorizations、事实源无授权、未禁远的手动启动；历史 env 不消费）→
// GET /api/conflicts 只回规则候选（verdict 全 null），POST /api/profile/refresh 降级为空画像，零外呼。
// 带 LM_REMOTE_ALLOWED=1 历史 env 残留同样不外呼（viewer 不消费该变量——T5 撤销语义）。
// 本块仅在 M0-A 之后安全：旧版 viewer 会用本机真实凭据直连外网模型。
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-viewer-gate-"));
  const dbPath = path.join(dir, "memory.db");
  const init = spawn(process.execPath, [fileURLToPath(new URL("./memory-server.mjs", import.meta.url))],
    { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: "0" }, stdio: "ignore" });
  await sleep(1500); // 等真实 server 建好正式 schema（避免复制建表语句漂移）
  init.kill("SIGTERM");
  await Promise.race([once(init, "exit"), sleep(2000)]);
  const dbw = new DatabaseSync(dbPath);
  const vec = Buffer.from(new Float32Array([1, 0]).buffer); // 归一化向量 → cos=1 ≥ 0.85 阈值
  for (const [at, content] of [["2026-11-01T00:00:00Z", "旧方案使用守则与注意事项"], ["2026-11-02T00:00:00Z", "旧方案已废弃，全面改用新方案"]])
    dbw.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at, emb) VALUES (1,'fact',?,'','agent','active',?,?,?)").run(content, at, at, vec);
  dbw.close();
  const port = 19400 + (process.pid % 400);
  const env = { ...process.env, LM_MEMORY_DIR: dir, LM_REMOTE_ALLOWED: "1" }; // 历史授权 env 残留（T5 负样本）
  delete env.LM_REMOTE_DISABLED; delete env.LM_REMOTE_PATHS; // 证明门由授权文件/事实源决定，历史 env 残留不放行（R4：env 快照通道已废除）
  const vch = spawn(process.execPath, [fileURLToPath(new URL("./viewer.mjs", import.meta.url)), String(port)], { env, stdio: "ignore" });
  try {
    await poll(async () => fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(1000) }), (r) => r.ok, 10000);
    // SEC-PORT-01：建立会话（凭证文件 → ?s= → Set-Cookie）——后续数据端点带会话访问
    const sess = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch { return null; } })();
    let cookieHeader = '';
    if (sess?.token && sess.port === port) {
      const boot = await fetch(`http://127.0.0.1:${port}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' }).catch(() => null);
      cookieHeader = (boot?.headers?.get('set-cookie') ?? '').split(';')[0];
    }
    const conflicts = await (await fetch(`http://127.0.0.1:${port}/api/conflicts`, { headers: cookieHeader ? { Cookie: cookieHeader } : {} })).json();
    assert.ok(conflicts.total >= 1, JSON.stringify(conflicts));
    assert.equal(conflicts.unreviewed, conflicts.total);
    for (const p of conflicts.pairs) assert.equal(p.verdict, null); // 未授权 → 只回规则候选，无模型复核
    const profile = await (await fetch(`http://127.0.0.1:${port}/api/profile/refresh`, { method: "POST", headers: cookieHeader ? { Cookie: cookieHeader } : {} })).json();
    assert.equal(profile.summary, ""); // 未授权 → 画像降级为空（无外呼）
    console.log("✓ viewer conflicts/profile stay local without explicit remote authorization");
  } finally {
    try { process.kill(vch.pid, "SIGTERM"); } catch {}
    await sleep(200);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
