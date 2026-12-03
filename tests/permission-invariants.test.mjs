// M0-A 第四轮外审整改（基线 6c21566）—— 权限不变量 I1–I7 行为级测试。
// 对应契约：docs/m0-a/10-permission-invariants.md（先冻结契约，后整改代码）。
// 纪律：行为断言走真实函数执行 / 真实 spawn / 真实 fetch stub（loopback + 合成数据）；
// 静态字符串匹配仅辅助，不单独证明安全行为；本文件全部用例不得注入 LM_REMOTE_DISABLED 掩盖分路径缺陷。
// 整改 commit 绑定：5c0979c（T7 commit 绑定要求，沿用 R2/R3 两段式）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const settings = () => import('../plugin/lib/settings.mjs');
const temp = (t, prefix = 'lm-inv-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
const withGlobalRemote = (t) => {
  const saved = process.env.LM_REMOTE_DISABLED;
  delete process.env.LM_REMOTE_DISABLED;
  t.after(() => { if (saved !== undefined) process.env.LM_REMOTE_DISABLED = saved; else delete process.env.LM_REMOTE_DISABLED; });
};
const noStaleEnv = (t) => {
  // 历史残留 env 不参与任何断言（I1：env 不构成授权）。
  delete process.env.LM_REMOTE_PATHS;
  delete process.env.LM_REMOTE_ALLOWED;
};

// ---------- P0-01（I1/I3）：LM_REMOTE_PATHS 快照授权废除 → 实时可确认事实源 ----------

test('R4-P01-a 历史 env 快照不再是授权来源（settings 不存在时也不得独立授权）', async (t) => {
  const { resolveRuntimePolicy } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-inv-p01a-');
  const stale = { LM_REMOTE_PATHS: 'extract,profile,conflictReview', LM_REMOTE_ALLOWED: '1' };
  for (const p of ['extract', 'profile', 'conflictReview', 'embed']) {
    const r = resolveRuntimePolicy(dir, p, stale);
    assert.equal(r.allowed, false, `settings 不存在 + 历史 env 清单 → ${p} 仍必须拒绝（env 不是授权）`);
    assert.equal(r.grantedBy, null);
  }
});

test('R4-P01-b YAML 显式授权经事实源实时传递：授权→撤销在同一长驻进程内即时生效', async (t) => {
  const mod = await settings();
  const { resolveRuntimePolicy } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  assert.equal(typeof mod.writeConfigSource, 'function', '必须提供事实源写入 API（插件 apply 时实时重写）');
  const dir = temp(t, 'lm-inv-p01b-');
  mod.writeConfigSource(dir, { allowRemote: true }); // 模拟插件 apply：YAML 显式授权 extract
  assert.deepEqual(resolveRuntimePolicy(dir, 'extract', {}),
    { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, 'settings 正常不存在：事实源承载 YAML 授权');
  assert.equal(resolveRuntimePolicy(dir, 'profile', {}).allowed, false, '事实源未列路径不牵连');
  mod.writeConfigSource(dir, { allowRemote: false }); // 模拟宿主重新 apply：YAML 撤销（长驻进程不重启）
  const r = resolveRuntimePolicy(dir, 'extract', {});
  assert.equal(r.allowed, false, '事实源更新后同进程内撤销必须即时生效（env 快照做不到）');
  assert.equal(resolveRuntimePolicy(dir, 'profile', {}).allowed, false);
});

test('R4-P01-c 配置来源消失/损坏/未知版本 → 拒绝远程（I3 fail-closed，不回落缓存）', async (t) => {
  const mod = await settings();
  const { resolveRuntimePolicy } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  assert.equal(typeof mod.readConfigSource, 'function');
  // ① 来源消失（文件不存在）
  const d1 = temp(t, 'lm-inv-p01c-gone-');
  const c1 = mod.readConfigSource(d1, {});
  assert.equal(c1.valid, false, '事实源缺失 = 无法确认 YAML 决策');
  assert.equal(resolveRuntimePolicy(d1, 'extract', {}).allowed, false);
  // ② 来源损坏（非法 JSON）
  const d2 = temp(t, 'lm-inv-p01c-corrupt-');
  fs.writeFileSync(mod.configSourcePath(d2), '{"version":1,"allowRemote":true');
  assert.equal(mod.readConfigSource(d2, {}).valid, false);
  assert.equal(resolveRuntimePolicy(d2, 'extract', {}).allowed, false, '损坏事实源不得放行');
  // ③ 来源 schema 未知版本
  const d3 = temp(t, 'lm-inv-p01c-schema-');
  fs.writeFileSync(mod.configSourcePath(d3), JSON.stringify({ version: 99, allowRemote: true }));
  assert.equal(mod.readConfigSource(d3, {}).valid, false);
  assert.equal(resolveRuntimePolicy(d3, 'extract', {}).allowed, false);
  // ④ 显式 LM_POLICY_SOURCE 指向不可读位置 → 同样拒绝
  const d4 = temp(t, 'lm-inv-p01c-missing-src-');
  const r4 = resolveRuntimePolicy(d4, 'extract', { LM_POLICY_SOURCE: path.join(d4, 'no-such', 'remote-policy.json') });
  assert.equal(r4.allowed, false);
});

test('R4-P01-d settings 未声明 remoteAuthorizations → 事实源 YAML 声明原样生效；settings 声明即接管', async (t) => {
  const mod = await settings();
  const { resolveRuntimePolicy, saveSettings, writeConfigSource } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-inv-p01d-');
  saveSettings(dir, { allowRemote: false }); // settings 在场、合法、未声明 remoteAuthorizations
  writeConfigSource(dir, { remoteAuthorizations: { profile: { enabled: true } } });
  assert.deepEqual(resolveRuntimePolicy(dir, 'profile', {}),
    { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '未声明分路径时 YAML 声明沿用');
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).allowed, false, 'YAML 未授 extract 不放行');
  // settings 显式声明（含空对象 = 显式接管）→ 事实源失效
  saveSettings(dir, { remoteAuthorizations: {} });
  assert.equal(resolveRuntimePolicy(dir, 'profile', {}).allowed, false, '分路径显式接管后事实源失效');
  // settings 对 extract 显式 false + 事实源 allowRemote:true → 明确拒绝优先（I2 联动）
  const dir2 = temp(t, 'lm-inv-p01d2-');
  saveSettings(dir2, { allowRemote: false });
  writeConfigSource(dir2, { allowRemote: true });
  assert.equal(resolveRuntimePolicy(dir2, 'extract', {}).allowed, false, 'settings 在场接管 allowRemote：YAML true 不穿透');
});

// ---------- P0-02（I2）：明确路径拒绝优先（外审反例逐一复现） ----------

test('R4-P02-a 反例① allowRemote:true + extract.enabled:false → 必须拒绝（旧字段不得穿透明确拒绝）', async (t) => {
  const { resolveRemotePolicy, readSettings } = await settings();
  withGlobalRemote(t);
  const absent = readSettings(temp(t, 'lm-inv-p02a-'));
  const r = resolveRemotePolicy(
    { allowRemote: true, remoteAuthorizations: { extract: { enabled: false } } }, absent, 'extract');
  assert.equal(r.allowed, false, 'extract 显式 enabled:false 必须压倒 allowRemote:true（当前实现错误允许）');
  assert.equal(r.grantedBy, null);
});

test('R4-P02-b 反例② settings 显式拒绝 + YAML 允许同路径 → 必须拒绝（state 决策优先于 config）', async (t) => {
  const { resolveRemotePolicy, saveSettings, readSettings } = await settings();
  withGlobalRemote(t);
  const dir = temp(t, 'lm-inv-p02b-');
  saveSettings(dir, { remoteAuthorizations: { profile: { enabled: false } } }); // settings 明确拒绝 profile
  const state = readSettings(dir);
  const r = resolveRemotePolicy({ remoteAuthorizations: { profile: { enabled: true } } }, state, 'profile');
  assert.equal(r.allowed, false, 'settings.enabled:false 必须压倒 YAML enabled:true（当前实现错误允许）');
  assert.equal(r.grantedBy, null);
});

test('R4-P02-c 未声明与明确拒绝独立：settings 未声明时 YAML 允许照常生效（对照 M2 语义不回归）', async (t) => {
  const { resolveRemotePolicy, saveSettings, readSettings } = await settings();
  withGlobalRemote(t);
  const dir = temp(t, 'lm-inv-p02c-');
  saveSettings(dir, { allowRemote: false }); // 在场、合法、未声明 remoteAuthorizations
  const state = readSettings(dir);
  assert.equal(resolveRemotePolicy({ remoteAuthorizations: { conflictReview: { enabled: true } } }, state, 'conflictReview').allowed, true,
    '未声明 ≠ 明确拒绝：YAML 声明沿用');
  assert.equal(resolveRemotePolicy({ remoteAuthorizations: { extract: { enabled: false } } }, state, 'extract').allowed, false,
    '明确拒绝独立成立');
  assert.equal(resolveRemotePolicy({ allowRemote: true }, state, 'extract').allowed, false,
    'settings 在场接管 allowRemote：YAML allowRemote 不穿透');
});

// ---------- P0-03（I4）：锁基础设施不可用 → fail-closed 拒绝授权写入 ----------

// 真实 spawn：经 NODE_OPTIONS=--import 注入模块 hook，使 settings.mjs 的动态 import('server/file-lock.mjs')
// 真实失败（模块实例化即抛错）——覆盖「文件锁模块不可用 / Host 无 node:sqlite / SQLite 不可用」同因故障面。
// 不触碰仓库文件（零跨进程竞态）；hook 见 tests/fixtures/break-file-lock.mjs。
function spawnWithoutFileLock(t, dir, script) {
  const hook = path.join(ROOT, 'tests', 'fixtures', 'break-file-lock.mjs');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 20000, cwd: ROOT,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, NODE_OPTIONS: `--import=${hook}` },
  });
  return r;
}

test('R4-P03-a 文件锁模块不可用 → 授权变更被拒且零写盘（当前实现无锁写成功 = 红灯）', async (t) => {
  const { settingsPath } = await settings();
  const dir = temp(t, 'lm-inv-p03a-');
  const script = `const { saveSettings } = await import(${JSON.stringify(new URL('../plugin/lib/settings.mjs', import.meta.url).href)});
    const r = saveSettings(${JSON.stringify(dir)}, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } });
    console.log(JSON.stringify(r));`;
  const r = spawnWithoutFileLock(t, dir, script);
  assert.equal(r.status, 0, `子进程应正常退出：${r.stderr?.slice(0, 300)}`);
  const result = JSON.parse((r.stdout ?? '').trim().split('\n').pop());
  assert.equal(result.ok, false, '锁不可用必须 fail-closed 拒绝授权写入（当前实现降级无锁写成功）');
  assert.match(String(result.error), /锁|lock/i, '必须返回明确错误');
  assert.equal(fs.existsSync(settingsPath(dir)), false, '零写盘：拒绝路径不得产生 settings.json');
});

test('R4-P03-b 锁不可用时迁移同样被拒（不得把旧授权洗白落盘）', async (t) => {
  const dir = temp(t, 'lm-inv-p03b-');
  const script = `const { migrateLegacyGrant, settingsPath, readSettings } = await import(${JSON.stringify(new URL('../plugin/lib/settings.mjs', import.meta.url).href)});
    fs.writeFileSync(settingsPath(${JSON.stringify(dir)}), JSON.stringify({ version: 1, allowRemote: true }));
    const r = migrateLegacyGrant(${JSON.stringify(dir)}, () => {});
    console.log(JSON.stringify(r));`;
  const script2 = 'import fs from "node:fs";\n' + script;
  const r = spawnWithoutFileLock(t, dir, script2);
  assert.equal(r.status, 0, r.stderr?.slice(0, 300));
  const result = JSON.parse((r.stdout ?? '').trim().split('\n').pop());
  assert.deepEqual(result, { migrated: false, reason: 'lock-unavailable' }, '锁不可用：迁移必须被拒（fail-closed）');
});

test('R4-P03-c 持锁进程强杀（SIGKILL）→ OS 释放锁 → 设置 API 重试成功（基础设施故障恢复语义）', async (t) => {
  const { saveSettings, readSettings } = await settings();
  const dir = temp(t, 'lm-inv-p03c-');
  const lockFile = path.join(dir, '.queue-lock.sqlite');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    const { DatabaseSync } = await import('node:sqlite');
    const lock = new DatabaseSync(${JSON.stringify(lockFile)});
    lock.exec('PRAGMA busy_timeout=5000');
    lock.exec('CREATE TABLE IF NOT EXISTS guard (id INTEGER PRIMARY KEY)');
    lock.exec('BEGIN IMMEDIATE');
    console.log('held'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  holder.stdout.on('data', (d) => { out += d; });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !out.includes('held')) await new Promise((r) => setTimeout(r, 50));
  assert.ok(out.includes('held'), '持锁子进程未就绪');
  // 锁忙时正确报错（fail-closed，不静默覆盖）
  const busy = saveSettings(dir, { allowRemote: true });
  assert.equal(busy.ok, false, '锁忙时设置保存必须报错');
  assert.match(String(busy.error), /锁忙/);
  process.kill(holder.pid, 'SIGKILL'); // 强杀：无清理路径，锁由 OS/SQLite 释放
  await new Promise((r) => setTimeout(r, 400));
  const retried = saveSettings(dir, { allowRemote: true });
  assert.equal(retried.ok, true, `强杀释放锁后重试必须成功：${JSON.stringify(retried)}`);
  assert.equal(readSettings(dir).settings.allowRemote, true);
});

test('R4-P03-d 撤销在锁忙失败后重试落盘 → 旧迁移不得恢复授权（P0-03 收尾语义）', async (t) => {
  const { saveSettings, migrateLegacyGrant, readSettings } = await settings();
  const dir = temp(t, 'lm-inv-p03d-');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true })); // 旧授权在场
  const { DatabaseSync } = await import('node:sqlite');
  const lock = new DatabaseSync(path.join(dir, '.queue-lock.sqlite'));
  lock.exec('PRAGMA busy_timeout=150');
  lock.exec('CREATE TABLE IF NOT EXISTS guard (id INTEGER PRIMARY KEY)');
  lock.exec('BEGIN IMMEDIATE');
  const first = saveSettings(dir, { allowRemote: false }); // 撤销第一次尝试：锁忙失败
  assert.equal(first.ok, false);
  lock.exec('ROLLBACK'); lock.close();
  const retried = saveSettings(dir, { allowRemote: false }); // 重试成功
  assert.equal(retried.ok, true);
  const mig = migrateLegacyGrant(dir, () => {}); // 旧迁移不得复活已撤销授权
  assert.equal(mig.migrated, false, '撤销落盘后迁移不得恢复授权');
  assert.equal(readSettings(dir).settings.allowRemote, false);
});

// ---------- P1-02（I1/I6）：真实 project backend 集成（非两次独立目录调解析器） ----------
// 真实 spawn memory-server 子进程（生产同构 env：LM_MEMORY_DIR=项目库 × LM_POLICY_SOURCE=主库事实源），
// 行为锚 = server 派发器审计（dispatch_blocked_unauthorized）与 helper 真实外呼 loopback stub。

const SERVER = path.join(ROOT, 'server', 'memory-server.mjs');

async function spawnProjectBackend(t, projectDir, policySourcePath, env = {}, waitMs = 8000, predicate = () => false) {
  const log = path.join(projectDir, 'log.jsonl');
  const scrubbed = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: projectDir, LM_EMBED: '0', ...(policySourcePath ? { LM_POLICY_SOURCE: policySourcePath } : {}), ...env };
  const child = spawn(process.execPath, [SERVER], { env: scrubbed, stdio: ['pipe', 'ignore', 'ignore'] });
  const t0 = Date.now();
  let text = '';
  while (Date.now() - t0 < waitMs) {
    try { text = fs.readFileSync(log, 'utf8'); } catch {}
    if (predicate(text, Date.now() - t0)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  try { child.kill('SIGTERM'); } catch {}
  await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 2000); });
  try { return fs.readFileSync(log, 'utf8'); } catch { return ''; }
}

function plantBackendJob(t, dir, sessionId, stubURL, keyEnv, keyVal) {
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobName = `${sessionId}-2026-11-30T07-00-00-000Z.json`;
  fs.writeFileSync(path.join(jobsDir, jobName), JSON.stringify({
    sessionId, rev: '2026-11-30T07:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: [`P102 消息甲：${sessionId}`, 'P102 消息乙：明天交报告'],
    ...(stubURL ? { llm: { model: 'mock', baseURL: stubURL, apiKeyEnv: keyEnv } } : {}),
  }), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId, rev: '2026-11-30T07:00:00.000Z', jobFile: jobName }) + '\n');
  if (keyVal) process.env[keyEnv] = keyVal;
  t.after(() => { if (keyVal) delete process.env[keyEnv]; });
}

test('R4-P102 真实 project backend：仅授 embed 不授 extract / 项目独立权限 / 主设置撤销即时收敛', async (t) => {
  const { writeConfigSource, saveSettings } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const http = await import('node:http');
  // 主库事实源：YAML 只授 embed（未授 extract）
  const base = temp(t, 'lm-inv-p102-base-');
  fs.mkdirSync(base, { recursive: true });
  const policySource = path.join(base, 'remote-policy.json');
  writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { embed: { enabled: true } } });
  // loopback stub（合成数据 + 合成凭据；命中计数做零外呼/真实外呼的行为锚）
  let hits = 0;
  const stub = http.createServer((req, res) => { req.resume(); hits++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] })); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const stubURL = `http://127.0.0.1:${stub.address().port}/v1`;

  // ① 仅授 embed 不授 extract：项目库 settings 明确拒 extract（embed 沿用主库 YAML）→ 派发在 backend 被拒、零外呼
  const projA = temp(t, 'lm-inv-p102-projA-');
  fs.mkdirSync(projA, { recursive: true });
  saveSettings(projA, { remoteAuthorizations: { extract: { enabled: false } } });
  plantBackendJob(t, projA, 's-p102a', stubURL, 'LM_P102_KEY', 'p102-synthetic-key');
  const beforeA = hits;
  const logA = await spawnProjectBackend(t, projA, policySource, {}, 8000, (x) => x.includes('dispatch_blocked_unauthorized') || x.includes('job_dispatched'));
  assert.match(logA, /"op":"dispatch_blocked_unauthorized"/, '仅授 embed：project backend 派发器在 extract 路径拒绝并留审计');
  assert.equal(hits, beforeA, '零外呼（stub 未收到请求）');

  // ② 项目独立权限：项目库 B settings 显式授 extract → 派发放行 + helper 真实外呼 stub（主库 YAML 未授 extract 也不牵连）
  const projB = temp(t, 'lm-inv-p102-projB-');
  fs.mkdirSync(projB, { recursive: true });
  saveSettings(projB, { remoteAuthorizations: { extract: { enabled: true } } });
  plantBackendJob(t, projB, 's-p102b', stubURL, 'LM_P102_KEY', 'p102-synthetic-key');
  const beforeB = hits;
  // server env 必须携带合成凭据（helper 的 key 由 server childEnv 按名转发——生产链路同构）
  const logB = await spawnProjectBackend(t, projB, policySource, { LM_P102_KEY: 'p102-synthetic-key' }, 12000, (x) => x.includes('job_dispatched'));
  assert.match(logB, /"op":"job_dispatched"/, '项目库 B 自身 settings 授 extract：backend 派发放行（项目独立于主库 YAML）');
  const hitDeadline = Date.now() + 10000; // helper detached 异步外呼：轮询 stub 命中（真实外呼证明）
  while (Date.now() < hitDeadline && hits <= beforeB) await new Promise((r) => setTimeout(r, 200));
  assert.ok(hits > beforeB, `项目独立权限真实链路：stub 收到外呼（${hits - beforeB} 次）`);

  // ③ 主设置撤销即时收敛：项目库 C 无 settings（沿用主库）→ 主库事实源重写撤销 → backend 拒绝派发
  const projC = temp(t, 'lm-inv-p102-projC-');
  fs.mkdirSync(projC, { recursive: true });
  plantBackendJob(t, projC, 's-p102c', stubURL, 'LM_P102_KEY', 'p102-synthetic-key');
  writeConfigSource(base, { allowRemote: false }); // 模拟宿主重新 apply：YAML 撤销（长驻 backend 不重启即生效）
  const logC = await spawnProjectBackend(t, projC, policySource, {}, 8000, (x) => x.includes('dispatch_blocked_unauthorized') || x.includes('job_dispatched'));
  assert.match(logC, /"op":"dispatch_blocked_unauthorized"/, '主库撤销后（事实源重写）项目 backend 派发被拒（P0-01 场景④闭环）');
});

// ---------- P1-03（I6）：hfPipeline 初始化及每次（失败）重试前实时重验 embed 授权 ----------

const MOCK_HOOK = path.join(ROOT, 'tests', 'mock-embeddings.mjs');

async function callRemember(serverPath, tool) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'p103-probe', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: path.dirname(serverPath), LM_EMBED: '1' } }));
  try { await client.callTool({ name: 'memory_remember', arguments: { kind: 'fact', content: tool } }); }
  finally { await client.close().catch(() => {}); }
}

// 连接「已长驻」server 的 stdin 手写 MCP JSON-RPC（StdioClientTransport 会 spawn 新进程，连不到既有实例）。
async function callRememberViaStdin(child, name, args, timeoutMs = 30000) {
  let buf = '';
  const waitResponse = (id) => new Promise((resolve, reject) => {
    const onLine = (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === id) { child.stdout.off('data', onLine); resolve(msg); return; }
      }
    };
    child.stdout.on('data', onLine);
    setTimeout(() => { child.stdout.off('data', onLine); reject(new Error(`JSON-RPC timeout id=${id}`)); }, timeoutMs);
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'p103-stdin', version: '1' } } }) + '\n');
  await waitResponse(1);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  const r = await waitResponse(2);
  if (r.error) throw new Error(`tools/call failed: ${JSON.stringify(r.error).slice(0, 120)}`);
  return r;
}

test('R4-P103 embed 运行时门：初始化失败后的重试窗口内撤销 → 门实时收口（行为级 probe）', async (t) => {
  const { saveSettings } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-inv-p103-');
  fs.mkdirSync(dir, { recursive: true });
  const s = saveSettings(dir, { remoteAuthorizations: { embed: { enabled: true } } }); // 启动时 embed 已授权
  assert.equal(s.ok, true);
  const probe = path.join(dir, 'mock-probe.jsonl');
  const log = path.join(dir, 'log.jsonl');
  // LM_MOCK_FAIL=1：factory 每次初始化都失败 → embedderLoading 清空 → 每次触发都是「重试初始化」（必过门）
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '1', LM_MOCK_PROBE: probe, LM_MOCK_FAIL: '1', NODE_OPTIONS: `--import=${MOCK_HOOK}` };
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { if (fs.readFileSync(log, 'utf8').includes('"op":"embed_model_failed"')) break; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  const probesBefore = fs.existsSync(probe) ? fs.readFileSync(probe, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.ok(probesBefore.length >= 1, '启动预热在授权态完成第一次门复核');
  assert.ok(probesBefore.every((l) => JSON.parse(l).allowRemoteModels === true), '授权态门复核 allowRemoteModels=true（对照）');
  // 启动后撤销（同一长驻进程；下一次初始化之前）
  const revoke = saveSettings(dir, { remoteAuthorizations: { embed: { enabled: false } } });
  assert.equal(revoke.ok, true);
  // 触发重试初始化：同一长驻进程 stdin JSON-RPC 调 memory_remember → gate 实时复核 → 撤销态收口
  await callRememberViaStdin(child, 'memory_remember', { kind: 'fact', content: 'P103 撤销后重试初始化探针条目' });
  const probes = fs.readFileSync(probe, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const after = probes.slice(probesBefore.length);
  assert.ok(after.length >= 1 && after.every((p) => p.allowRemoteModels === false),
    `撤销后每次门复核都以 allowRemoteModels=false 收口（撤销后 ${after.length} 次，零下载尝试）`);
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /"op":"embed_gate_revoked"/, '运行时拦截留审计（embed_gate_revoked）');
  assert.match(text, /"op":"embed_model_failed"/, 'mock 失败留审计（重试路径真实发生）');
});

test('R4-P103b embed 失败重试路径：每次重试初始化都重新过授权门（行为级 probe × 2）', async (t) => {
  const { saveSettings } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-inv-p103b-');
  fs.mkdirSync(dir, { recursive: true });
  saveSettings(dir, { remoteAuthorizations: { embed: { enabled: true } } }); // 全程授权：验证门随每次初始化重查
  const probe = path.join(dir, 'mock-probe.jsonl');
  const log = path.join(dir, 'log.jsonl');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '1', LM_MOCK_PROBE: probe, LM_MOCK_FAIL: '1', NODE_OPTIONS: `--import=${MOCK_HOOK}` };
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { if (fs.readFileSync(log, 'utf8').includes('server_started')) break; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  // 失败 → embedderLoading 清空 → 再次触发初始化（记忆 2）→ 门再次执行（授权态保持 allowRemoteModels=true）
  await callRemember(SERVER, 'P103b 失败重试探针甲');
  await callRemember(SERVER, 'P103b 失败重试探针乙');
  const probes = fs.readFileSync(probe, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(probes.length, 2, `失败后重试必须重新初始化（重新过门），实际 ${probes.length}`);
  assert.ok(probes.every((p) => p.allowRemoteModels === true), '授权态下每次门复核都保持 allowRemoteModels=true');
  assert.match(fs.readFileSync(log, 'utf8'), /"op":"embed_model_failed"/, 'mock 失败留审计（重试路径真实发生）');
});

// ---------- P1-04（I2/I6）：重定向逐跳绑定 + 旧 Job 不得创建新授权（行为级 helper spawn） ----------

const HELPER = path.join(ROOT, 'plugin', 'lib', 'extract-helper.mjs');

function runHelper(t, dir, job, env = {}, waitMs = 30000) {
  const exitCode = new Promise((resolve) => {
    const ch = spawn(process.execPath, [HELPER, job], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', ...env }, stdio: 'ignore' });
    const poll = setInterval(() => { if (ch.exitCode !== null) { clearInterval(poll); resolve(ch.exitCode); } }, 150);
    setTimeout(() => { try { ch.kill('SIGKILL'); } catch {} clearInterval(poll); resolve(null); }, waitMs);
  });
  return exitCode;
}

test('R4-P104a 旧 Job 的 allowCustomEndpoint 声明不构成授权（当前可信配置决定绑定）', async (t) => {
  const { writeConfigSource } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-inv-p104a-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true }); // extract 授权在场：拒绝原因只能是绑定（隔离变量）
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-p104a.json');
  // 旧 Job（历史快照产物）自带 allowCustomEndpoint:true + 自选端点 —— R4 起该声明不再是授权
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-p104a', rev: '2026-11-30T08:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['P104a 消息甲', 'P104a 消息乙'],
    llm: { model: 'mock', baseURL: 'https://old-relay.example/v1', apiKeyEnv: 'LM_P104_KEY', allowCustomEndpoint: true },
  }), { mode: 0o600 });
  const code = await runHelper(t, dir, jobPath, { LM_P104_KEY: 'p104-synthetic-key' });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.notEqual(code, 0, '绑定拒绝必须非零退出（job 保留）');
  assert.equal(fs.existsSync(jobPath), true, 'job 保留');
  assert.match(text, /"op":"extract_endpoint_binding_rejected"/, '绑定拒绝留审计');
  assert.match(text, /"reason":"undeclared-custom-endpoint"/, '旧 Job 自带声明不再构成授权（当前可信配置未声明该端点）');
});

test('R4-P104b 跨源重定向拒绝：凭据不跟随、零二次命中（行为级）', async (t) => {
  const { writeConfigSource } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const http = await import('node:http');
  const dir = temp(t, 'lm-inv-p104b-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true });
  let mainHits = 0, otherHits = 0, otherAuth = null;
  const other = http.createServer((req, res) => { req.resume(); otherHits++; otherAuth = req.headers.authorization ?? null; res.end('{}'); });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => other.close(r)));
  const main = http.createServer((req, res) => { req.resume(); mainHits++; res.writeHead(302, { Location: `http://127.0.0.1:${other.address().port}/v1/chat/completions` }); res.end(); });
  await new Promise((r) => main.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => main.close(r)));
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-p104b.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-p104b', rev: '2026-11-30T08:05:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['P104b 消息甲', 'P104b 消息乙'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${main.address().port}/v1`, apiKeyEnv: 'LM_P104_KEY' },
  }), { mode: 0o600 });
  const code = await runHelper(t, dir, jobPath, { LM_P104_KEY: 'p104-synthetic-key' });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.notEqual(code, 0, '跨源重定向导致外呼失败 → job 保留非零退出');
  assert.equal(mainHits >= 1, true, '首跳已发生（loopback 绑定成立）');
  assert.equal(otherHits, 0, `跨源目标零命中（凭据不跟随，实际 ${otherHits}）`);
  assert.equal(otherAuth, null, '跨源目标零凭据');
  assert.match(text, /"op":"extract_redirect_cross_origin_rejected"/, '跨源重定向拒绝留审计');
});

test('R4-P104c 同源重定向跟随（对照）：绑定未变、凭据保留、链路完成', async (t) => {
  const { writeConfigSource } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const http = await import('node:http');
  const dir = temp(t, 'lm-inv-p104c-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true });
  let hits = 0, authSeen = null;
  const stub = http.createServer((req, res) => {
    req.resume(); hits++; authSeen = req.headers.authorization ?? null;
    if (hits === 1) { res.writeHead(302, { Location: '/v1/chat/completions?hop=2' }); return res.end(); } // 同源重定向（仅 path/query 变）
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-p104c.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-p104c', rev: '2026-11-30T08:06:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['P104c 消息甲', 'P104c 消息乙'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${stub.address().port}/v1`, apiKeyEnv: 'LM_P104_KEY' },
  }), { mode: 0o600 });
  const code = await runHelper(t, dir, jobPath, { LM_P104_KEY: 'p104-synthetic-key' });
  assert.equal(code, 0, '同源重定向链路应正常完成');
  // facts：首跳 302 + 同源第二跳 200；summary：facts 后 stub 计数已 ≠1 → 直接 200（单跳）
  assert.ok(hits >= 3, `同源重定向被逐跳跟随（facts 两跳 + summary，实际 ${hits}）`);
  assert.equal(authSeen, 'Bearer p104-synthetic-key', '同源重定向凭据保留（绑定端点未变）');
});

test('R4-P104d 事实源 llm 声明：非 loopback 自定义端点默认 HTTPS（http 声明拒绝，零外呼）', async (t) => {
  const { writeConfigSource } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-inv-p104d-');
  fs.mkdirSync(dir, { recursive: true });
  // 当前可信配置显式声明自定义端点，但用 http（非 loopback）→ 默认 HTTPS 策略拒绝
  writeConfigSource(dir, { allowRemote: true, llm: { baseURL: 'http://203.0.113.7/v1', apiKeyEnv: 'LM_P104_KEY', allowCustomEndpoint: true } });
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-p104d.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-p104d', rev: '2026-11-30T08:07:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['P104d 消息甲', 'P104d 消息乙'],
    llm: { model: 'mock', baseURL: 'http://203.0.113.7/v1', apiKeyEnv: 'LM_P104_KEY', allowCustomEndpoint: true },
  }), { mode: 0o600 });
  const code = await runHelper(t, dir, jobPath, { LM_P104_KEY: 'p104-synthetic-key' });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.notEqual(code, 0);
  assert.match(text, /"reason":"custom-endpoint-insecure"/, '非 loopback http 自定义端点必须被默认 HTTPS 策略拒绝');
  assert.equal(fs.existsSync(jobPath), true, 'job 保留');
});

// ---------- P1-05（I7）：settings 损坏且项目作用域无法确认 → restricted，不回退 legacy 全局库 ----------

test('R4-P105 restricted：损坏 settings + YAML 未声明项目模式 → 不注册 legacy 采集（不回退全局库）、状态可见', async (t) => {
  const mod = await settings();
  const apply = (await import('../plugin/lib/index.js')).default;
  const dir = temp(t, 'lm-inv-p105-');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"version":1,"projectMemory":true'); // 损坏
  const hooks = new Map();
  const provided = [];
  const routes = new Map();
  const ctx = {
    on(name) { hooks.set(name, true); },
    provide(name) { provided.push(name); },
    inject(names, cb) { if (names.includes('connection')) cb({ connection: { fetch: { register: (v) => { routes.set(v.path, v); return Promise.resolve(() => {}); } } }, effect: (fn) => fn() }); },
    effect(fn) { fn(); },
  };
  apply(ctx, { memoryDir: dir, allowRemote: false }); // YAML 未声明 projectMemory → 作用域无法确认
  assert.equal(hooks.size, 0, 'restricted：不注册任何 legacy 采集/热流 hooks（不回退全局库读写）');
  assert.deepEqual(provided, [], 'restricted：不发布 legacy 启动服务');
  assert.match(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8'), /"op":"remote_policy_restricted"/, '受限状态审计留痕');
  const route = routes.get('/api/lm-memory-settings');
  assert.ok(route, '设置页桥保留（修复入口）');
  const state = await (await route.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  assert.equal(state.restricted, true, 'restricted 状态对设置页可见');
  assert.ok(state.error, '损坏原因可见');
  // 对照：修复 settings 后（合法文件 + 未声明项目模式）→ legacy 正常注册
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, projectMemory: false, confirmedOutcomes: false, allowRemote: false, taskRecall: { enabled: false, sessionIds: [] } }));
  const hooks2 = new Map();
  apply({ on(name) { hooks2.set(name, true); }, provide() {}, inject() {}, effect() {} }, { memoryDir: dir, allowRemote: false });
  assert.equal(hooks2.get('workspace/session-stop'), true, '修复后 legacy 采集恢复（对照）');
});

test('R4-P105b YAML 显式项目模式 + 损坏 settings → 不 restricted（作用域可确认，项目模式照常）', async (t) => {
  const apply = (await import('../plugin/lib/index.js')).default;
  const dir = temp(t, 'lm-inv-p105b-');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"version":1,"projectMemory":true'); // 损坏
  const hooks = new Map();
  const registered = [];
  apply({
    on(name) { hooks.set(name, true); },
    provide(name) { registered.push(name); },
    inject(names, cb) { if (names.includes('tools')) cb({ on(name) { hooks.set(name, true); }, tools: { register: () => (() => {}) }, effect(fn) { fn(); } }); },
    effect(fn) { fn(); },
  }, { memoryDir: dir, projectMemory: true, allowRemote: false }); // YAML 显式项目模式
  assert.equal(hooks.get('agent/pre-step'), true, '项目模式生命周期 hooks 照常注册（作用域由 YAML 可信声明确认）');
  // degraded 的远程 fail-closed 走 stderr 可见性（既有行为）；restricted 的文件审计不得出现（作用域可确认）
  const p105bLog = fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '';
  assert.doesNotMatch(p105bLog, /"op":"remote_policy_restricted"/, '项目作用域可确认 → 不进入 restricted');
});
