// M0-A 第四轮外审整改（基线 6c21566）—— 权限不变量 I1–I7 行为级测试。
// 对应契约：docs/m0-a/10-permission-invariants.md（先冻结契约，后整改代码）。
// 纪律：行为断言走真实函数执行 / 真实 spawn / 真实 fetch stub（loopback + 合成数据）；
// 静态字符串匹配仅辅助，不单独证明安全行为；本文件全部用例不得注入 LM_REMOTE_DISABLED 掩盖分路径缺陷。
// 整改 commit 绑定：5c0979c（T7 commit 绑定要求，沿用 R2/R3 两段式）。
// 绑定：分支 m0-a，R5 四审定向整改批（基线 29347ef；R5 用例随整改 commit 3a9b00d 入库，最终 hash 见 git log -- tests/permission-invariants.test.mjs）。
// 绑定：分支 m0-a，R6 五审定向收尾批（基线 21f79a9；R6 用例随整改 commit eeb4dfe 入库，最终 hash 见 git log -- tests/permission-invariants.test.mjs）。
// 绑定：分支 m0-a，R7 六审复验整改批（基线 448784c；R7 用例随整改 commit f6f0457 入库，最终 hash 见 git log -- tests/permission-invariants.test.mjs）。
// 绑定：分支 m0-a，R8 最终发布门禁批（基线 659bd90；R8 用例随整改 commit 2936003 入库：meta 三态裁决 G1/G2/G3 + B1b stub 归因增强，最终 hash 见 git log -- tests/permission-invariants.test.mjs）。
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

async function runHelper(t, dir, job, env = {}, waitMs = 30000) {
  // II-P3 TD-P2-01 生产前提补齐：helper 消费前协议权威检查需要库在场（生产环境 server 必建）——
  // 测试环境无库时短启动一次 server（建表/迁移）后即杀（R5-P104f bootstrap 同款形态）。
  if (!fs.existsSync(path.join(dir, 'memory.db'))) {
    const boot = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: 'ignore' });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try { if (fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').includes('"op":"server_started"')) break; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    try { boot.kill('SIGKILL'); } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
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

// ======================================================================
// M0-A 第五轮外审定向整改（R5，基线 29347ef）——先红灯复现，后修复绿灯。
// ======================================================================

// ---------- R5 P0-01（I3 扩展）：撤销/收紧写入失败 → 授权不可确认态（policy-write-failed） ----------
// 外审反例：注入 renameSync EIO → writeConfigSource 返回 ok:false → 旧事实源残留仍有效
// → resolveRuntimePolicy 仍 allowed:true。修复语义见 docs/m0-a/10-permission-invariants.md §R5。

// fs.renameSync 定向 EIO 注入：仅对 remote-policy.json 的原子替换失败（其余 rename 照常，不掩盖无关缺陷）。
// 返回 restore()：测试中途解除注入（宿主重载/重写恢复段需要真实 rename）。
const withRenameEIO = (t, targetSuffix = 'remote-policy.json') => {
  const real = fs.renameSync;
  fs.renameSync = (a, b) => {
    if (String(b).endsWith(targetSuffix)) { const e = new Error("EIO: injected rename failure"); e.code = 'EIO'; throw e; }
    return real(a, b);
  };
  const restore = () => { fs.renameSync = real; };
  t.after(restore);
  return restore;
};

test('R5-P01-a 外审反例：撤销写入失败（rename EIO）→ 陈旧事实源残留不得继续放行（policy-write-failed）', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r5-p01a-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true }); // 旧事实源：YAML 允许 extract
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).allowed, true, '前置对照：旧事实源承载授权');
  withRenameEIO(t);
  const r = writeConfigSource(dir, { allowRemote: false }); // 宿主重新 apply：YAML 撤销 + 写入失败
  assert.equal(r.ok, false, '注入 rename EIO → 事实源重写失败');
  assert.equal(r.tightening, true, '撤销 = 授权收紧，必须被识别为 tightening');
  assert.deepEqual(r.deniedPaths, ['extract'], '被收紧的路径清单可见（含全局兼容授予的 extract）');
  // 陈旧事实源文件仍在盘上且仍允许 —— 此后判定必须拒绝（授权不可确认态），绝不按残留内容放行
  const after = resolveRuntimePolicy(dir, 'extract', {});
  assert.equal(after.allowed, false, '外审反例：旧实现此处 allowed=true（陈旧事实源继续放行）');
  assert.equal(after.reason, 'policy-write-failed');
  // 持久标记文件在场：宿主重载后仍拒绝的载体
  assert.equal(typeof mod.pendingRevocationPath, 'function', '必须提供 pendingRevocationPath（标记文件位置）');
  assert.equal(fs.existsSync(mod.pendingRevocationPath(dir)), true, '持久标记 remote-policy.pending-revocation 落盘');
});

test('R5-P01-b 重写成功清除标记（恢复后正常裁决）；宿主重载再失败标记持久；settings 承载的实时决策不受标记误伤', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy, saveSettings } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r5-p01b-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true });
  const restoreEIO = withRenameEIO(t);
  assert.equal(writeConfigSource(dir, { allowRemote: false }).ok, false);
  assert.equal(fs.existsSync(mod.pendingRevocationPath(dir)), true, '标记在场');
  // ① 宿主重载（apply 重放）仍失败 → 标记持久，仍拒绝
  const r2 = writeConfigSource(dir, { allowRemote: false });
  assert.equal(r2.ok, false);
  assert.equal(r2.pendingRevocation, true, '重写失败时持久标记被置位');
  assert.equal(fs.existsSync(mod.pendingRevocationPath(dir)), true, '重载写失败 → 标记持久（重载后仍拒绝）');
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).reason, 'policy-write-failed');
  // ② settings 自身对路径有显式决策（实时可读）→ 不依赖陈旧事实源 → 不受标记误伤（对照库）
  const dir2 = temp(t, 'lm-r5-p01b2-');
  fs.mkdirSync(dir2, { recursive: true });
  writeConfigSource(dir2, { allowRemote: true });
  assert.equal(writeConfigSource(dir2, { allowRemote: false }).ok, false, '对照库同样置入不可确认态');
  saveSettings(dir2, { remoteAuthorizations: { extract: { enabled: true } } });
  const viaSettings = resolveRuntimePolicy(dir2, 'extract', {});
  assert.equal(viaSettings.allowed, true, 'settings 显式授权实时可读，marker 不得连带拒绝（标记只覆盖事实源承载的路径）');
  assert.equal(viaSettings.reason, 'authorized');
  saveSettings(dir2, { remoteAuthorizations: { extract: { enabled: false } } });
  assert.equal(resolveRuntimePolicy(dir2, 'extract', {}).allowed, false, 'settings 显式拒绝照常裁决');
  // ③ 重写成功 → 清除标记 → 回到正常裁决语义（解除注入：真实 rename 恢复）
  restoreEIO();
  const ok = writeConfigSource(dir, { allowRemote: false });
  assert.equal(ok.ok, true, '写入恢复后成功');
  assert.equal(fs.existsSync(mod.pendingRevocationPath(dir)), false, '重写成功必须清除标记');
  const normal = resolveRuntimePolicy(dir, 'extract', {});
  assert.equal(normal.allowed, false, '清除后按事实源正常拒绝');
  assert.equal(normal.reason, 'no-explicit-grant', '拒绝原因回到常规语义（不再是 policy-write-failed）');
});

test('R5-P01-c 非收紧写入失败（新增授权失败）不进入不可确认态：旧事实源按原语义裁决，误标即为缺陷', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r5-p01c-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: false }); // 旧事实源：全关
  withRenameEIO(t);
  const r = writeConfigSource(dir, { allowRemote: false, remoteAuthorizations: { profile: { enabled: true } } }); // 只加授权
  assert.equal(r.ok, false);
  assert.equal(r.tightening, false, '新增授权不是收紧');
  assert.equal(fs.existsSync(mod.pendingRevocationPath(dir)), false, '非收紧失败不得置标记');
  assert.notEqual(resolveRuntimePolicy(dir, 'profile', {}).reason, 'policy-write-failed', '旧事实源未声明 profile → 常规拒绝（config 语义），非不可确认态');
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).allowed, false);
});

test('R5-P01-d 宿主与用户可见：apply 写失败 → 审计流 remote_policy_write_failed（目标路径+失败类别）+ 设置页 policyWriteFailed:true + console.error', async (t) => {
  const mod = await settings();
  const apply = (await import('../plugin/lib/index.js')).default;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r5-p01d-');
  fs.mkdirSync(dir, { recursive: true });
  mod.writeConfigSource(dir, { allowRemote: true }); // 旧事实源允许 → 本次 apply 撤销 = 收紧
  const routes = new Map();
  const errs = [];
  const realConsoleError = console.error;
  console.error = (...a) => { errs.push(a.map(String).join(' ')); try { realConsoleError(...a); } catch {} };
  t.after(() => { console.error = realConsoleError; });
  const restoreD = withRenameEIO(t);
  const ctx = {
    on() {}, provide() {},
    inject(names, cb) { if (names.includes('connection')) cb({ connection: { fetch: { register: (v) => { routes.set(v.path, v); return Promise.resolve(() => {}); } } }, effect: (fn) => fn() }); },
    effect(fn) { fn(); },
  };
  apply(ctx, { memoryDir: dir, allowRemote: false }); // 撤销 apply + 写失败注入
  console.error = realConsoleError;
  const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.match(logText, /"op":"remote_policy_write_failed"/, '审计流留痕 remote_policy_write_failed');
  assert.match(logText, /remote-policy\.json/, '审计含目标路径');
  assert.match(logText, /"category":"/, '审计含失败原因类别');
  assert.ok(errs.some((l) => l.includes('remote_policy_write_failed')), 'console.error 可见');
  const route = routes.get('/api/lm-memory-settings');
  const state = await (await route.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  assert.equal(state.policyWriteFailed, true, '设置页 state 携带 policyWriteFailed:true');
  // 写入恢复后重放 apply → 标记清除 → 状态复位（解除注入）
  restoreD();
  const r = mod.writeConfigSource(dir, { allowRemote: false });
  assert.equal(r.ok, true);
  const state2 = await (await route.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  assert.equal(state2.policyWriteFailed, false, '重写成功清除标记 → policyWriteFailed 复位');
});

// ---------- R5 P0-02（I2 继承层）：主库 settings 撤销实时传播至项目 backend（继承授权关系） ----------
// 外审反例：主库 YAML 允许 extract、主 settings 明确撤销 → 主库拒，但无独立 settings 的项目库仍允许
//（项目 backend 只读事实源=陈旧 YAML 授权，从不合并主库 settings 的当前决策）。
// 六步实测（同一长驻 backend，PID 不变）：①启动项目 backend → ②继承授权完成合成 stub 正向请求 →
// ③经真实设置 API（POST 带 expectedRevision）撤销主库授权 → ④确认 PID 不变 →
// ⑤再触发任务 → stub 零新增请求 → ⑥主库配置异常（degraded）→ 继承授权失效。

test('R5-P102 六步实测：主 settings 撤销经真实设置 API 实时收敛到同一长驻项目 backend', async (t) => {
  const mod = await settings();
  const pluginIndex = await import('../plugin/lib/index.js');
  withGlobalRemote(t); noStaleEnv(t);
  const http = await import('node:http');
  // 主库：cordis YAML 允许 extract（事实源承载）；settings.json 初始不存在（撤销只经设置 API 落盘）
  const base = temp(t, 'lm-r5-p102-base-');
  fs.mkdirSync(base, { recursive: true });
  const policySource = path.join(base, 'remote-policy.json');
  // 真实设置 API（宿主桥 harness，与 settings-route.test.mjs 同一形态）
  const routes = new Map();
  const ctx = {
    on() {}, provide() {},
    inject(names, cb) { if (names.includes('connection')) cb({ connection: { fetch: { register: (v) => { routes.set(v.path, v); return Promise.resolve(() => {}); } } }, effect: (fn) => fn() }); },
    effect(fn) { fn(); },
  };
  pluginIndex.default(ctx, { memoryDir: base, allowRemote: false }); // harness YAML（apply 会以 harness 配置重写事实源）
  mod.writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { embed: { enabled: true } } }); // 重种 YAML 授权态（撤销前事实源保持允许）
  const settingsRoute = routes.get('/api/lm-memory-settings');
  assert.ok(settingsRoute, '真实设置路由在位');
  // loopback stub（合成数据 + 命中计数 = 零新增请求的行为锚）
  let hits = 0;
  const stub = http.createServer((req, res) => { req.resume(); hits++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] })); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const stubURL = `http://127.0.0.1:${stub.address().port}/v1`;

  // ① 启动项目 backend（生产 projectServerEnv 构造 env；此后全程同一进程）
  const proj = temp(t, 'lm-r5-p102-proj-');
  fs.mkdirSync(proj, { recursive: true });
  process.env.LM_R5_P102_KEY = 'r5-p102-synthetic-key';
  t.after(() => { delete process.env.LM_R5_P102_KEY; });
  const backendEnv = pluginIndex.projectServerEnv(process.env, { allowRemote: true, keyEnv: 'LM_R5_P102_KEY', embed: false, policySource });
  backendEnv.LM_MEMORY_DIR = proj;
  plantBackendJob(t, proj, 's-r5p102-a', stubURL, 'LM_R5_P102_KEY', 'r5-p102-synthetic-key'); // 启动即消费（ingestAll）
  const child = spawn(process.execPath, [SERVER], { env: backendEnv, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });
  const projLog = path.join(proj, 'log.jsonl');
  const waitFor = async (predicate, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      let text = ''; try { text = fs.readFileSync(projLog, 'utf8'); } catch {}
      if (predicate(text)) return text;
      await new Promise((r) => setTimeout(r, 150));
    }
    let text = ''; try { text = fs.readFileSync(projLog, 'utf8'); } catch {}
    return text;
  };
  const startedLog = await waitFor((x) => x.includes('"op":"server_started"'), 15000);
  assert.match(startedLog, /"op":"server_started"/, '① 项目 backend 已启动');
  const pid = child.pid;
  assert.equal(Number.isInteger(pid), true);

  // ② 继承授权完成合成 stub 正向请求（项目库无独立 settings → 沿用主库 YAML 授权）
  const log2 = await waitFor((x, el) => el > 1000 && x.includes('"op":"job_dispatched"'), 12000);
  assert.match(log2, /"op":"job_dispatched"/, '② 继承授权：backend 派发 extract 任务');
  const hitDeadline = Date.now() + 10000;
  while (Date.now() < hitDeadline && hits === 0) await new Promise((r) => setTimeout(r, 200));
  assert.ok(hits >= 1, `② stub 收到真实外呼（${hits} 次）——继承授权正向链路完成`);

  // ③ 经真实设置 API 撤销主库授权（POST 带 expectedRevision；此后不重放 apply——事实源保持 YAML 允许态）
  const st = await (await settingsRoute.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  const revoke = await settingsRoute.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectMemory: false, confirmedOutcomes: false, allowRemote: false, taskRecall: { enabled: false, sessionIds: [] }, expectedRevision: st.revision }),
  }));
  assert.equal(revoke.status, 200, '③ 撤销经真实设置 API 落盘');
  const revokedState = await (await settingsRoute.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  assert.equal(revokedState.settings.allowRemote, false, '③ 主 settings 明确撤销（事实源 YAML 仍是允许态——这正是外审反例的陈旧组合）');
  const baseSource = JSON.parse(fs.readFileSync(policySource, 'utf8'));
  assert.equal(baseSource.allowRemote, true, '事实源未被重写（撤销不经 apply 重放——继承层必须实时合并主库 settings）');

  // ④ backend PID 不变（同一长驻进程内收敛，不是重启收敛）
  assert.equal(child.pid, pid, '④ PID 不变');
  assert.equal(child.exitCode, null, '④ backend 未退出');
  const starts = (await waitFor((x) => x.length > 0, 200)).split('\n').filter((l) => l.includes('"op":"server_started"')).length;
  assert.equal(starts, 1, '④ 全程恰好一次 server_started（无重启收敛）');

  // ⑤ 再触发任务 → stub 零新增请求
  const before5 = hits;
  plantBackendJob(t, proj, 's-r5p102-b', stubURL, 'LM_R5_P102_KEY', 'r5-p102-synthetic-key');
  await callRememberViaStdin(child, 'memory_recall', { query: 'R5P102 触发派发复核' });
  const log5 = await waitFor((x) => x.includes('"op":"dispatch_blocked_unauthorized"'), 10000);
  assert.match(log5, /"op":"dispatch_blocked_unauthorized"/, '⑤ 同一长驻 backend 派发被拒');
  assert.match(log5, /"reason":"inherited-denied"/, '⑤ 拒绝原因=主库 settings 明确撤销的继承裁决（不混淆项目独立授权）');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(hits, before5, `⑤ stub 零新增请求（撤销前 ${before5}，撤销后 ${hits}）`);

  // ⑥ 主库配置异常（degraded）→ 继承授权失效
  fs.writeFileSync(path.join(base, 'settings.json'), '{"version":1,corrupt'); // 主库 settings 损坏
  plantBackendJob(t, proj, 's-r5p102-c', stubURL, 'LM_R5_P102_KEY', 'r5-p102-synthetic-key');
  await callRememberViaStdin(child, 'memory_recall', { query: 'R5P102 degraded 复核' });
  const log6 = await waitFor((x) => x.includes('"reason":"inherited-unconfirmed"'), 10000);
  assert.match(log6, /"reason":"inherited-unconfirmed"/, '⑥ 主库配置异常 → 继承授权失效（fail-closed）');
  const before6 = before5;
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(hits, before6, '⑥ stub 零新增请求');
});

test('R5-P102b 继承裁决单测：项目独立声明只覆盖自己声明的路径；主撤销≠项目独立授权（reason 可区分）', async (t) => {
  const { writeConfigSource, resolveRuntimePolicy, saveSettings } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  // 主库：YAML 允许 extract+embed；主 settings 明确撤销 extract（enabled:false）、未声明 embed
  const base = temp(t, 'lm-r5-p102b-base-');
  fs.mkdirSync(base, { recursive: true });
  writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true }, embed: { enabled: true } } });
  saveSettings(base, { remoteAuthorizations: { extract: { enabled: false } } });
  // 项目库：独立声明 embed:true（只覆盖自己声明的路径），extract 未声明
  const proj = temp(t, 'lm-r5-p102b-proj-');
  fs.mkdirSync(proj, { recursive: true });
  saveSettings(proj, { remoteAuthorizations: { embed: { enabled: true } } });
  const env = { LM_POLICY_SOURCE: path.join(base, 'remote-policy.json') };
  const embed = resolveRuntimePolicy(proj, 'embed', env);
  assert.deepEqual(embed, { allowed: true, grantedBy: 'user-settings', reason: 'authorized' }, '项目独立授权：reason=authorized（非 inherited），独家裁决自己声明的路径');
  const extract = resolveRuntimePolicy(proj, 'extract', env);
  assert.equal(extract.allowed, false, '项目未声明 extract → 继承主库明确拒绝');
  assert.equal(extract.reason, 'inherited-denied', '继承拒绝 reason=inherited-denied（与项目独立 explicit-denied 可区分，审计不混淆）');
  // 主库 settings 允许（enabled:true）→ 继承允许 reason=authorized-inherited（与 YAML 层 explicit-config 可区分）
  saveSettings(base, { remoteAuthorizations: { extract: { enabled: true } } });
  const inheritedAllow = resolveRuntimePolicy(proj, 'extract', env);
  assert.deepEqual(inheritedAllow, { allowed: true, grantedBy: 'user-settings', reason: 'authorized-inherited' });
  // 主 settings 撤销 extract 后，未声明 embed → 主库 YAML 的 embed 允许沿用
  saveSettings(base, { remoteAuthorizations: { extract: { enabled: false } } });
  saveSettings(proj, {});
  const proj2 = temp(t, 'lm-r5-p102b-proj2-');
  fs.mkdirSync(proj2, { recursive: true });
  const yamlCarried = resolveRuntimePolicy(proj2, 'embed', env);
  assert.deepEqual(yamlCarried, { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '主库 YAML 允许 + 项目/主 settings 未声明 → 沿用（I2 逐路径语义）');
  const extracted = resolveRuntimePolicy(proj2, 'extract', env);
  assert.equal(extracted.reason, 'inherited-denied', '同库内 extract 仍继承主库明确拒绝');
  // legacy 同库形态不受影响：无 LM_POLICY_SOURCE → 原 R4 语义（settings 声明即接管）
  const legacy = resolveRuntimePolicy(base, 'profile', {});
  assert.equal(legacy.allowed, false, '同库：主 settings 接管（ra 声明在册）→ 事实源 profile 不穿透（R4-P01-d 语义保持）');
});

// ---------- R5 P1-01（I1 澄清）：「全局禁远」≠「单路径未授权」 ----------
// 外审反例：startProjectTools 以 extract 权限决定 childEnv 全局禁远 → 仅授权 embed 时 backend 被注入
// LM_REMOTE_DISABLED=1 → embed 正向也不可用。修复：区分两级——零授权路径才全局禁远；
// 任一路径授权 → 子进程不禁远，分路径门（resolveRuntimePolicy）实时裁决各路径。
// 凭据转发仍只随 extract 授权（I6：凭据存在性与绑定在每次外呼前重验）。

test('R5-P101-a projectBackendRemotePlan：仅授权 embed → 不注入全局禁远、不转发 extract 凭据；零授权 → 全局禁远', async (t) => {
  const pluginIndex = await import('../plugin/lib/index.js');
  withGlobalRemote(t); noStaleEnv(t);
  assert.equal(typeof pluginIndex.projectBackendRemotePlan, 'function', '必须导出项目 backend 授权计划（当前实现缺失 = 红灯）');
  const absent = (await settings()).readSettings(temp(t, 'lm-r5-p101a-'));
  // 仅 embed：全局不禁远（LM_REMOTE_DISABLED 不注入），extract 未授权 → keyEnv 不转发
  const embedOnly = pluginIndex.projectBackendRemotePlan({ allowRemote: false, remoteAuthorizations: { embed: { enabled: true } } }, absent);
  assert.deepEqual(embedOnly, { allowRemote: true, extractAllowed: false, keyEnv: undefined }, 'embed-only：allowRemote=true（分路径门继续裁决），凭据不透传');
  // extract+embed：allowRemote=true 且 keyEnv 转发
  const withExtract = pluginIndex.projectBackendRemotePlan({ allowRemote: false, llm: { apiKeyEnv: 'LM_R5_P101_KEY' }, remoteAuthorizations: { embed: { enabled: true }, extract: { enabled: true } } }, absent);
  assert.deepEqual(withExtract, { allowRemote: true, extractAllowed: true, keyEnv: 'LM_R5_P101_KEY' });
  // 零授权：全局禁远（唯一可注入 LM_REMOTE_DISABLED 的形态）
  const none = pluginIndex.projectBackendRemotePlan({ allowRemote: false }, absent);
  assert.deepEqual(none, { allowRemote: false, extractAllowed: false, keyEnv: undefined });
});

test('R5-P101-b 行为级：仅授权 embed 时经生产 projectServerEnv 启动 backend → embed 正向可用、extract 保持拒绝', async (t) => {
  const mod = await settings();
  const pluginIndex = await import('../plugin/lib/index.js');
  withGlobalRemote(t); noStaleEnv(t);
  const http = await import('node:http');
  const base = temp(t, 'lm-r5-p101b-base-');
  fs.mkdirSync(base, { recursive: true });
  mod.writeConfigSource(base, { allowRemote: false, remoteAuthorizations: { embed: { enabled: true } } }); // 主库 YAML 仅授 embed
  const proj = temp(t, 'lm-r5-p101b-proj-');
  fs.mkdirSync(proj, { recursive: true });
  const absent = mod.readSettings(temp(t, 'lm-r5-p101b-state-'));
  const plan = pluginIndex.projectBackendRemotePlan({ allowRemote: false, remoteAuthorizations: { embed: { enabled: true } } }, absent);
  // 生产 projectServerEnv + 计划输出 → 真实 backend env（生产链路同构）
  const env = pluginIndex.projectServerEnv(process.env, { allowRemote: plan.allowRemote, keyEnv: plan.keyEnv, embed: true, policySource: path.join(base, 'remote-policy.json') });
  assert.equal(env.LM_REMOTE_DISABLED, undefined, 'embed-only 不得注入全局禁远（外审反例位：旧实现注入 1 → embed 也不可用）');
  env.LM_MEMORY_DIR = proj;
  const probe = path.join(proj, 'mock-probe.jsonl');
  const log = path.join(proj, 'log.jsonl');
  env.LM_MOCK_PROBE = probe;
  env.NODE_OPTIONS = `--import=${MOCK_HOOK}`; // 仅测试进程显式注入 mock（本测试直接 spawn，不经 childEnv 白名单）
  const stubHits = { n: 0 };
  const stub = http.createServer((req, res) => { req.resume(); stubHits.n++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] })); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });
  const deadline = Date.now() + 15000;
  let text = '';
  while (Date.now() < deadline) {
    try { text = fs.readFileSync(log, 'utf8'); } catch {}
    if (text.includes('"op":"server_started"')) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.match(text, /"op":"server_started"/, 'backend 启动');
  // embed 正向可用：hfPipeline 门复核 allowRemoteModels=true（mock 编码器，零真实网络）
  await callRememberViaStdin(child, 'memory_remember', { kind: 'fact', content: 'R5-P101 embed 正向探针条目' });
  const probes = fs.existsSync(probe) ? fs.readFileSync(probe, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  assert.ok(probes.length >= 1, 'embed 初始化已尝试（门开启后到达工厂）');
  assert.ok(probes.every((p) => p.allowRemoteModels === true), `embed 门实时复核 allowRemoteModels=true（实际 ${JSON.stringify(probes)}）`);
  // extract 保持拒绝：派发层拦截 + stub 零命中（不注入 LM_REMOTE_DISABLED 掩盖分路径缺陷）
  plantBackendJob(t, proj, 's-r5p101', `http://127.0.0.1:${stub.address().port}/v1`, 'LM_R5_P101_UNUSED', 'r5-unused-key');
  await callRememberViaStdin(child, 'memory_recall', { query: 'R5P101 触发派发' });
  const deadline2 = Date.now() + 10000;
  while (Date.now() < deadline2 && !text.includes('"op":"dispatch_blocked_unauthorized"')) {
    try { text = fs.readFileSync(log, 'utf8'); } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.match(text, /"op":"dispatch_blocked_unauthorized"/, 'extract 分路径门保持拒绝');
  assert.match(text, /"reason":"(no-explicit-grant|path-requires-remoteAuthorizations|explicit-denied|inherited-denied)"/, '拒绝原因是分路径裁决（非全局禁远 remote-disabled）');
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(stubHits.n, 0, 'stub 零新增请求（extract 零外呼）');
});

// ---------- R5 P1-02（I6）：重定向逐跳重验 + server conflictReview 禁重定向 ----------

test('R5-P104e 同源重定向逐跳重验：首跳后撤销 → 后续重定向不外发（零第二跳）', async (t) => {
  const { writeConfigSource } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const http = await import('node:http');
  const dir = temp(t, 'lm-r5-p104e-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true });
  let hits = 0;
  const stub = http.createServer((req, res) => {
    req.resume(); hits++;
    if (hits === 1) {
      writeConfigSource(dir, { allowRemote: false }); // 首跳后撤销（事实源实时重写）
      res.writeHead(302, { Location: '/v1/chat/completions?hop=2' }); // 同源重定向
      return res.end();
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-r5p104e.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-r5p104e', rev: '2026-12-01T08:00:00.000Z', date: '2026-12-01', cwd: '',
    texts: ['R5-P104e 消息甲', 'R5-P104e 消息乙'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${stub.address().port}/v1`, apiKeyEnv: 'LM_P104_KEY' },
  }), { mode: 0o600 });
  const code = await runHelper(t, dir, jobPath, { LM_P104_KEY: 'p104-synthetic-key' });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.notEqual(code, 0, '撤销后外呼失败 → job 保留非零退出');
  assert.equal(hits, 1, `首跳后撤销 → 第二跳零外发（外审反例位：旧实现 ${hits} 跳全部发出）`);
  assert.match(text, /"op":"extract_revoked_mid_run"/, '逐跳重验拦截留审计');
  assert.match(text, /"stage":"redirect-hop"/, '拦截发生在重定向跳（redirect-hop）');
  assert.equal(fs.existsSync(jobPath), true, 'job 保留');
});

test('R5-P104f server conflictReview fetch：redirect manual，3xx 一律拒绝（零跟随、凭据零二次命中）', async (t) => {
  const { writeConfigSource } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const { DatabaseSync } = await import('node:sqlite');
  const dir = temp(t, 'lm-r5-p104f-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: false, remoteAuthorizations: { conflictReview: { enabled: true } } });
  const dbPath = path.join(dir, 'memory.db');
  // ① bootstrap schema：短启动一次 server（建表/迁移）后即杀
  const boot = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: 'ignore' });
  const bootDeadline = Date.now() + 15000;
  while (Date.now() < bootDeadline) {
    try { if (fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').includes('"op":"server_started"')) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  try { boot.kill('SIGKILL'); } catch {}
  await new Promise((r) => setTimeout(r, 400));
  // ② 植入一对「显式引用取代」候选（emb 显式给正交向量：零语义相似，纯 explicit_ref 信号）
  const db = new DatabaseSync(dbPath);
  const blob = (arr) => Buffer.from(new Float32Array(arr).buffer);
  db.prepare("INSERT INTO memories (id, kind, content, tags, status, created_at, updated_at, emb) VALUES (1, 'fact', ?, '', 'active', '2026-12-01T00:00:00Z', '2026-12-01', ?)")
    .run('配置项 A 使用旧值 X（第一轮部署）', blob([1, 0]));
  db.prepare("INSERT INTO memories (id, kind, content, tags, status, created_at, updated_at, emb) VALUES (2, 'fact', ?, '', 'active', '2026-12-02T00:00:00Z', '2026-12-02', ?)")
    .run('旧方案 id=1 已下线不再使用，配置项 A 改用新值 Y', blob([0, 1]));
  db.close();
  // ③ 复核出口指向 loopback stub：首跳 302 → 另一个本地端口（目标命中计数 = 是否违规跟随的行为锚）
  const http = await import('node:http');
  let targetHits = 0, targetAuth = null;
  const target = http.createServer((req, res) => { req.resume(); targetHits++; targetAuth = req.headers.authorization ?? null; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[1]' } }] })); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => target.close(r)));
  let mainHits = 0;
  const main = http.createServer((req, res) => { req.resume(); mainHits++; res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/v1/chat/completions` }); res.end(); });
  await new Promise((r) => main.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => main.close(r)));
  const log = path.join(dir, 'log.jsonl');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_LLM_BASE: `http://127.0.0.1:${main.address().port}`, ZAI_CODING_CN_API_KEY: 'r5-synthetic-key' };
  const child = spawn(process.execPath, [SERVER], { env, stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });
  const deadline = Date.now() + 15000;
  let text = '';
  while (Date.now() < deadline) {
    try { text = fs.readFileSync(log, 'utf8'); } catch {}
    if (text.includes('"op":"conflict_review"') || text.includes('"op":"conflict_review_parse_failed"') || text.includes('"op":"conflict_review_redirect_rejected"')) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.match(text, /"op":"conflict_sweep"/, '冲突扫描真实发生（候选对在库）');
  await new Promise((r) => setTimeout(r, 1000));
  assert.match(text, /"op":"conflict_review_redirect_rejected"/, '3xx 重定向被显式拒绝并留审计（外审反例位：旧实现无此事件）');
  assert.equal(targetHits, 0, `重定向目标零命中（凭据零二次外泄，实际 ${targetHits}）`);
  assert.equal(targetAuth, null);
  assert.equal(mainHits >= 1, true, '首跳已发生（loopback 绑定成立，拒绝发生在重定向处）');
});

// ---------- R5 P1-03（I2/I6）：绑定 = 当前可信配置的 endpoint + keyEnv 成对声明 ----------

test('R5-P104g configLlm 未声明 apiKeyEnv → 拒绝 Job 自选自定义凭据（缺失字段拒绝，不从历史 Job 补足）', async (t) => {
  const { resolveEndpointBinding } = await import('../server/llm-providers.mjs');
  // 外审反例位：声明了端点但未声明 keyEnv → 旧实现 ok:true（任意 job 自选凭据放行）
  const r = resolveEndpointBinding({ baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_JOB_CHOSEN_KEY', configLlm: { allowCustomEndpoint: true, baseURL: 'https://gw.corp.example/v1' } });
  assert.equal(r.ok, false, '缺失 keyEnv 声明 = 不构成凭据授权（绑定必须成对声明）');
  assert.equal(r.reason, 'custom-endpoint-keyenv-missing');
  // 对照：成对声明 → 通过
  assert.equal(resolveEndpointBinding({ baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_PAIR_KEY', configLlm: { allowCustomEndpoint: true, baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_PAIR_KEY' } }).binding, 'declared-custom');
  // 对照：成对声明 + 不匹配凭据 → 拒绝（既有语义保持）
  assert.equal(resolveEndpointBinding({ baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_OTHER_KEY', configLlm: { allowCustomEndpoint: true, baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_PAIR_KEY' } }).reason, 'credential-endpoint-mismatch');
  // 对照：可信凭据 → 非绑定端点依旧拒绝（M10 核心不回归）
  const providers = await import('../server/llm-providers.mjs');
  assert.equal(resolveEndpointBinding({ baseURL: 'https://gw.corp.example/v1', apiKeyEnv: providers.PROVIDER_MAP['zai-coding-cn'].apiKeyEnv, configLlm: { allowCustomEndpoint: true, baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_PAIR_KEY' } }).ok, false);
});

test('R5-P104h 行为级：helper 对「声明端点缺凭据声明」的 job 拒绝外呼（零外发、job 保留）', async (t) => {
  const { writeConfigSource } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r5-p104h-');
  fs.mkdirSync(dir, { recursive: true });
  // 当前可信配置声明了自定义端点，但缺 apiKeyEnv 成对声明
  writeConfigSource(dir, { allowRemote: true, llm: { baseURL: 'https://gw.corp.example/v1', allowCustomEndpoint: true } });
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-r5p104h.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-r5p104h', rev: '2026-12-01T09:00:00.000Z', date: '2026-12-01', cwd: '',
    texts: ['R5-P104h 消息甲', 'R5-P104h 消息乙'],
    llm: { model: 'mock', baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_JOB_CHOSEN_KEY' }, // job 自选凭据不得补足缺失声明
  }), { mode: 0o600 });
  const code = await runHelper(t, dir, jobPath, { LM_JOB_CHOSEN_KEY: 'r5-synthetic-key' });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.notEqual(code, 0, '绑定拒绝必须非零退出');
  assert.match(text, /"op":"extract_endpoint_binding_rejected"/, '绑定拒绝留审计');
  assert.match(text, /"reason":"custom-endpoint-keyenv-missing"/, '拒绝原因=缺失 keyEnv 成对声明（不从 job 补足）');
  assert.equal(fs.existsSync(jobPath), true, 'job 保留');
});

// ======================================================================
// M0-A 第六轮外审定向收尾（R6，基线 21f79a9）——先红灯复现，后修复绿灯。
// 四反例：A 收紧识别错误（writeConfigSource 收紧判定）；B 双写失败（事实源+标记均 EIO）
// → 无 marker 仍允许；C 项目继承裁决不一致（主 allowRemote:true + 主 YAML 明确拒绝）；
// D reset 后 YAML 分路径授权回退。修复语义见 14-r6-remediation-report.md。
// ======================================================================

test('R6-A 收紧识别复用真实有效权限裁决：allowRemote:true + 新式明确拒绝（extract.enabled:false）= 收紧', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r6-a-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true }); // 旧事实源：allowRemote:true → extract 有效允许
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).allowed, true, '前置对照：旧事实源承载 extract 授权');
  const restoreEIO = withRenameEIO(t);
  // 对照：非收紧失败（内容不变的重写失败）不进入不可确认态（R5-P01-c 语义保持）
  const noop = writeConfigSource(dir, { allowRemote: true });
  assert.equal(noop.ok, false);
  assert.equal(noop.tightening, false, '有效权限不变的重写失败不是收紧');
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).allowed, true, '非收紧失败：旧事实源按原语义继续裁决');
  // 外审反例：新声明 allowRemote:true + remoteAuthorizations.extract.enabled:false（新式明确拒绝）
  const r = writeConfigSource(dir, { allowRemote: true, remoteAuthorizations: { extract: { enabled: false } } });
  assert.equal(r.ok, false, '注入 rename EIO → 事实源重写失败');
  assert.equal(r.tightening, true, '外审反例位：旧实现 tightening=false（declaredAllowedPaths 只数 enabled:true 条目，识别不了新式明确拒绝）');
  assert.deepEqual(r.deniedPaths, ['extract'], '被收紧路径清单按有效权限变化计算');
  assert.equal(r.pendingRevocation, true, 'pending 标记落盘与收紧判定一致化（收紧失败必须置位）');
  assert.equal(fs.existsSync(mod.pendingRevocationPath(dir)), true, '持久标记落盘');
  const after = resolveRuntimePolicy(dir, 'extract', {});
  assert.equal(after.allowed, false, '外审反例位：旧实现此处 allowed=true（陈旧事实源继续放行）');
  assert.equal(after.reason, 'policy-write-failed');
  restoreEIO(); // 解除注入 + 成功重写，清除不可确认态（不污染后续用例）
  assert.equal(writeConfigSource(dir, { allowRemote: true }).ok, true);
});

test('R6-B 双写失败（事实源 rename EIO + 标记写 EIO）→ 进程内授权失效态兜底，直到成功写入清除', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy, saveSettings } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r6-b-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true });
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).allowed, true, '前置对照：旧事实源承载授权');
  // 双写失败注入：事实源原子替换（rename）与标记落盘（writeFileSync）同时 EIO
  const realRename = fs.renameSync, realWrite = fs.writeFileSync;
  const eio = (what) => { const e = new Error(`EIO: injected ${what} failure`); e.code = 'EIO'; return e; };
  fs.renameSync = (a, b) => { if (String(b).endsWith('remote-policy.json')) throw eio('rename'); return realRename(a, b); };
  fs.writeFileSync = (f, ...rest) => { if (String(f).endsWith('remote-policy.pending-revocation')) throw eio('marker-write'); return realWrite(f, ...rest); };
  t.after(() => { fs.renameSync = realRename; fs.writeFileSync = realWrite; });
  const r = writeConfigSource(dir, { allowRemote: false });
  assert.equal(r.ok, false);
  assert.equal(r.tightening, true, '撤销 = 收紧（R6-A 判定一致）');
  assert.equal(r.pendingRevocation, false, '外审反例位：标记自身写失败 → 无任何失效载体');
  assert.equal(fs.existsSync(mod.pendingRevocationPath(dir)), false, '盘上确无标记（双写失败成立）');
  const after = resolveRuntimePolicy(dir, 'extract', {});
  assert.equal(after.allowed, false, '外审反例位：旧实现无 marker 即按陈旧事实源放行 → 此处 allowed=true');
  assert.equal(after.reason, 'policy-write-failed', '进程内授权失效态兜底（不只以 marker 是否存在判断故障）');
  // 一次成功写入清除进程内失效态 → 回到常规裁决语义（settings 未声明、事实源全关 → no-explicit-grant，
  // 若失效态未清除此处将是 policy-write-failed——两种原因可区分）
  fs.renameSync = realRename; fs.writeFileSync = realWrite;
  const ok = writeConfigSource(dir, { allowRemote: false });
  assert.equal(ok.ok, true, '写入恢复后成功');
  const cleared = resolveRuntimePolicy(dir, 'extract', {});
  assert.equal(cleared.allowed, false);
  assert.equal(cleared.reason, 'no-explicit-grant', '成功写入清除失效态 → 拒绝原因回到常规裁决语义');
  // 再置失效态：settings 实时决策不受进程内失效态误伤（marker 语义一致：只覆盖事实源承载的路径）
  fs.renameSync = realRename; fs.writeFileSync = realWrite;
  writeConfigSource(dir, { allowRemote: false, remoteAuthorizations: { extract: { enabled: true } } }); // 成功写入：事实源承载 extract 授权
  fs.renameSync = (a, b) => { if (String(b).endsWith('remote-policy.json')) throw eio('rename'); return realRename(a, b); };
  fs.writeFileSync = (f, ...rest) => { if (String(f).endsWith('remote-policy.pending-revocation')) throw eio('marker-write'); return realWrite(f, ...rest); };
  const r2 = writeConfigSource(dir, { allowRemote: false }); // 撤销 = 收紧 + 双写失败 → 失效态再置位
  assert.equal(r2.ok, false);
  assert.equal(r2.tightening, true);
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).reason, 'policy-write-failed', '失效态再置位（前置对照）');
  saveSettings(dir, { remoteAuthorizations: { extract: { enabled: true } } });
  const viaSettings = resolveRuntimePolicy(dir, 'extract', {});
  assert.deepEqual(viaSettings, { allowed: true, grantedBy: 'user-settings', reason: 'authorized' }, 'settings 显式授权实时可读，失效态不连带拒绝');
  // 收尾：解除注入 + 成功重写，清除进程内失效态（不污染后续用例）
  fs.renameSync = realRename; fs.writeFileSync = realWrite;
  writeConfigSource(dir, { allowRemote: false });
});

test('R6-C 项目继承复用主库实际裁决：主 allowRemote:true + 主 YAML extract 明确拒绝 → 继承拒绝（不再 authorized-inherited）', async (t) => {
  const { writeConfigSource, resolveRuntimePolicy, saveSettings } = await settings();
  withGlobalRemote(t); noStaleEnv(t);
  const base = temp(t, 'lm-r6-c-base-');
  const proj = temp(t, 'lm-r6-c-proj-');
  fs.mkdirSync(base, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  // 主库：YAML 事实源新式明确拒绝 extract；主 settings 仅旧字段 allowRemote:true（无分路径声明）
  writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { extract: { enabled: false } } });
  saveSettings(base, { allowRemote: true });
  // 对照：主库自身裁决 = 明确拒绝（外审复现前提）
  const mainSelf = resolveRuntimePolicy(base, 'extract', {});
  assert.deepEqual(mainSelf, { allowed: false, grantedBy: null, reason: 'explicit-denied' }, '主库自身明确拒绝（前置对照）');
  // 项目继承：不得重新实现旧字段放行规则绕过主库明确拒绝
  const env = { LM_POLICY_SOURCE: path.join(base, 'remote-policy.json') };
  const inherited = resolveRuntimePolicy(proj, 'extract', env);
  assert.equal(inherited.allowed, false, '外审反例位：旧实现此处 authorized-inherited（继承逻辑里旧字段放行压过主 YAML 明确拒绝）');
  assert.equal(inherited.reason, 'inherited-denied', '继承拒绝 reason=inherited-denied（与主库 explicit-denied 可区分）');
  // 对照（层次冻结）：主 YAML extract 显式允许时，显式决策先于旧字段兼容层（YAML 层沿用 reason=authorized）
  writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } });
  const inheritedAllow = resolveRuntimePolicy(proj, 'extract', env);
  assert.deepEqual(inheritedAllow, { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '主 YAML 显式允许 → 继承沿用（显式决策先于旧字段兼容层）');
  // 项目独立授权语义保留：项目显式 enabled:true 在自己作用域开启
  saveSettings(proj, { remoteAuthorizations: { extract: { enabled: true } } });
  const own = resolveRuntimePolicy(proj, 'extract', env);
  assert.deepEqual(own, { allowed: true, grantedBy: 'user-settings', reason: 'authorized' }, '项目显式授权独家裁决自己声明的路径（语义保留）');
});

test('R6-D reset = 六条路径有效权限明确关闭：新式 YAML 分路径授权不得在 reset 后回退', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy, REMOTE_PATHS } = mod;
  const apply = (await import('../plugin/lib/index.js')).default;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r6-d-');
  fs.mkdirSync(dir, { recursive: true });
  const routes = new Map();
  const ctx = {
    on() {}, provide() {},
    inject(names, cb) { if (names.includes('connection')) cb({ connection: { fetch: { register: (v) => { routes.set(v.path, v); return Promise.resolve(() => {}); } } }, effect: (fn) => fn() }); },
    effect(fn) { fn(); },
  };
  apply(ctx, { memoryDir: dir, allowRemote: false });
  const route = routes.get('/api/lm-memory-settings');
  const fetchFn = (url, init) => route.fetch(new Request('http://host' + url, init));
  const st0 = await (await fetchFn('/api/lm-memory-settings')).json();
  const reset = await (await fetchFn('/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reset: true, expectedRevision: st0.revision }),
  })).json();
  // reset 落盘形态：allowRemote:false + 全路径 remoteAuthorizations{enabled:false}（明确关闭，非「无声明」）
  assert.equal(reset.settings.allowRemote, false);
  assert.deepEqual(reset.settings.remoteAuthorizations, Object.fromEntries(REMOTE_PATHS.map((p) => [p, { enabled: false }])),
    '外审反例位：旧实现 reset 后 settings 无 remoteAuthorizations 字段（= 未声明，YAML 授权得以回退）');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.deepEqual(onDisk.remoteAuthorizations, reset.settings.remoteAuthorizations, '落盘文件同样是显式全路径关闭（不只响应层）');
  // 宿主重放 apply：YAML 新式分路径明确允许 extract+profile → reset 后仍拒绝（不回退 YAML 授权）
  writeConfigSource(dir, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true }, profile: { enabled: true } } });
  for (const p of ['extract', 'profile']) {
    const r = resolveRuntimePolicy(dir, p, {});
    assert.equal(r.allowed, false, `外审反例位：旧实现 reset 后 YAML 允许的 ${p} 仍 allowed=true`);
    assert.equal(r.reason, 'explicit-denied', `${p} 拒绝原因 = settings 明确关闭（explicit-denied）`);
  }
  assert.deepEqual(resolveRuntimePolicy(dir, 'dream', {}), { allowed: false, grantedBy: null, reason: 'explicit-denied' }, '全路径显式关闭逐路径生效');
});

// ======================================================================
// M0-A 第七轮外审复验整改（R7，基线 448784c）——先红灯复现，后修复绿灯。
// 外审复现的两个未决缺陷（R6-B/R6-C 的残留跨进程面）：
// B1 跨进程撤销通道：父进程双写失败（事实源 rename EIO + 标记写 EIO）→ 盘上无 marker，
//    进程内失效态（模块级标志）只覆盖本进程 → 独立子进程（真实 settings.mjs 全新模块实例）
//    按陈旧事实源继续放行 → 撤销意图持久化到 lm-memory DB meta（remote_policy_state，
//    memory.db 与 JSON 事实源/标记不同故障面：不同文件 + SQLite 原生 VFS 不经 JS fs 写入层）。
// B2 继承拦截顺序：主 settings allowRemote:false + YAML extract.enabled:true + 项目无独立授权
//    + 注入事实源 rename EIO（marker 正常落盘）→ 主库拒 policy-write-failed，但继承分支
//    inherited.allowed 的提前返回发生在 revocation-unconfirmed 检查之前 → 项目继承仍 allowed
//    → unconfirmed 拦截前移到继承裁决之前（统一入口，事实源承载决策不得进入继承基线）。
// ======================================================================

// 真实独立子进程判定（跨进程可见性实测锚）：spawn 全新 node 进程 import 真实 settings.mjs——
// 模块级失效态/连接缓存绝不与父进程共享；env 最小白名单（无 LM_POLICY_SOURCE → 走库目录默认事实源，
// 与 legacy/同库生产形态同构；无 LM_REMOTE_DISABLED/历史 env 注入）。
function spawnSettingsVerdict(t, dir, pathName = 'extract', extraEnv = {}) {
  const script = `import path from 'node:path';
    const mod = await import(${JSON.stringify(new URL('../plugin/lib/settings.mjs', import.meta.url).href)});
    const policyFile = process.env.LM_POLICY_SOURCE && path.isAbsolute(process.env.LM_POLICY_SOURCE) ? process.env.LM_POLICY_SOURCE : null;
    const metaDir = policyFile ? path.dirname(policyFile) : ${JSON.stringify(dir)}; // meta 载体锚 = 判定所读事实源目录（revocationUnconfirmed 同锚）
    console.log(JSON.stringify(mod.resolveRuntimePolicy(${JSON.stringify(dir)}, ${JSON.stringify(pathName)}, process.env)));
    console.log(JSON.stringify({ metaState: mod.remotePolicyMetaState(metaDir) }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 20000, cwd: ROOT,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, ...extraEnv },
  });
  assert.equal(r.status, 0, `独立子进程应正常退出：${r.stderr?.slice(0, 300)}`);
  const lines = (r.stdout ?? '').trim().split('\n').filter(Boolean);
  const verdict = JSON.parse(lines[lines.length - 2]);
  // R8：三态直证随行——挂不可枚举属性（deepEqual 只比较可枚举键，既有断言零影响）
  Object.defineProperty(verdict, 'metaState', { value: JSON.parse(lines[lines.length - 1]).metaState, enumerable: false });
  return verdict;
}

// DB meta 撤销状态直证（不经被测代码，直接读库验证持久化形态；meta 表缺失 = 无状态 = null）
async function readMetaRow(dir) {
  const { DatabaseSync } = await import('node:sqlite');
  let db;
  try { db = new DatabaseSync(path.join(dir, 'memory.db')); } catch { return null; }
  try { return db.prepare('SELECT value FROM meta WHERE key=?').get('remote_policy_state') ?? null; }
  catch { return null; }
  finally { try { db.close(); } catch {} }
}

test('R7-B1 跨进程撤销：父进程双写失败（盘上无 marker）→ 独立子进程再次判定必须拒绝（DB meta 通道）', async (t) => {
  const mod = await settings();
  const { writeConfigSource, pendingRevocationPath } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r7-b1-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true }); // 旧事实源：YAML 允许 extract
  // ① 真实独立子进程正向对照：全新 settings.mjs 模块实例按事实源允许
  const before = spawnSettingsVerdict(t, dir);
  assert.deepEqual(before, { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '① 正向对照：独立子进程 extract 允许');
  // ② 父进程注入双写失败：事实源原子替换（rename EIO）+ 标记落盘（writeFileSync EIO）
  const realRename = fs.renameSync, realWrite = fs.writeFileSync;
  const eio = (what) => { const e = new Error(`EIO: injected ${what} failure`); e.code = 'EIO'; return e; };
  fs.renameSync = (a, b) => { if (String(b).endsWith('remote-policy.json')) throw eio('rename'); return realRename(a, b); };
  fs.writeFileSync = (f, ...rest) => { if (String(f).endsWith('remote-policy.pending-revocation')) throw eio('marker-write'); return realWrite(f, ...rest); };
  t.after(() => { fs.renameSync = realRename; fs.writeFileSync = realWrite; });
  const r = writeConfigSource(dir, { allowRemote: false }); // 宿主 apply：YAML 撤销 + 双写失败
  fs.renameSync = realRename; fs.writeFileSync = realWrite; // 解除注入（meta 通道验证与恢复写入需真实 fs/独立 API 面）
  assert.equal(r.ok, false);
  assert.equal(r.tightening, true, '② 撤销 = 收紧（R5/R6 判定一致）');
  assert.equal(r.pendingRevocation, false, '② 标记自身写失败 → 无 marker 载体（外审反例前提）');
  assert.equal(fs.existsSync(pendingRevocationPath(dir)), false, '② 盘上确无 marker');
  // ③ 撤销意图同步持久化到 DB meta（跨进程失效载体；不同故障面：memory.db + SQLite API，不经 JS fs 写入层）
  assert.equal(r.metaRevocationState, true, '③ writeConfigSource 结果如实上报 meta 载体置位');
  const metaRow = await readMetaRow(dir);
  assert.ok(metaRow, '③ memory.db meta 表 remote_policy_state 行在场（直读库验证）');
  const metaValue = JSON.parse(metaRow.value);
  assert.equal(metaValue.state, 'revocation-unconfirmed', '③ meta 状态 = revocation-unconfirmed（带时间戳）');
  assert.ok(metaValue.since, '③ meta 携带 since 时间戳');
  // ④ 独立子进程再次判定：必须拒绝（跨进程可见性实测——子进程无父进程的模块内失效态）
  const after = spawnSettingsVerdict(t, dir);
  assert.equal(after.allowed, false, '外审反例位：旧实现此处 allowed=true（独立子进程无进程内失效态、盘上无 marker → 陈旧事实源放行）');
  assert.equal(after.reason, 'policy-write-failed', '④ 拒绝原因 = 撤销不可确认态（policy-write-failed）');
  // ⑤ 恢复：成功写入清除全部失效载体 → 独立子进程回到常规裁决语义（合法链路恢复）
  const ok = writeConfigSource(dir, { allowRemote: false });
  assert.equal(ok.ok, true, '⑤ 写入恢复后成功');
  assert.equal(ok.clearedRevocationMeta, true, '⑤ 成功写入清除 meta 撤销状态');
  assert.equal(await readMetaRow(dir), null, '⑤ meta 行已清除（直读库验证）');
  const recovered = spawnSettingsVerdict(t, dir);
  assert.equal(recovered.allowed, false, '⑤ 按新事实源正常拒绝');
  assert.equal(recovered.reason, 'no-explicit-grant', '⑤ 拒绝原因回归常规裁决语义（不再是 policy-write-failed）');
});

test('R7-B2 拦截前移：主 settings allowRemote:false + 陈旧 YAML extract 允许 + 不可确认态 → 项目继承必须拒绝', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy, saveSettings, pendingRevocationPath } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const base = temp(t, 'lm-r7-b2-base-');
  const proj = temp(t, 'lm-r7-b2-proj-');
  fs.mkdirSync(base, { recursive: true }); fs.mkdirSync(proj, { recursive: true });
  // 外审四步复现：
  // ① 主库事实源：YAML extract 显式允许（此后将保持陈旧允许态——外审 B2 的「YAML extract.enabled:true」）
  writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } });
  const env = { LM_POLICY_SOURCE: path.join(base, 'remote-policy.json') };
  assert.deepEqual(resolveRuntimePolicy(proj, 'extract', env), { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '① 前置对照：项目继承允许');
  // ② 主 settings 显式关闭 allowRemote（声明即接管，无分路径声明——外审 B2 组合）
  saveSettings(base, { allowRemote: false });
  // ③ 注入事实源 rename EIO（marker 正常落盘——外审 B2 场景只挂事实源）+ apply 撤销
  const restoreEIO = withRenameEIO(t);
  const r = writeConfigSource(base, { allowRemote: false });
  assert.equal(r.ok, false);
  assert.equal(r.tightening, true, '③ 撤销 = 收紧');
  assert.equal(r.pendingRevocation, true, '③ marker 正常落盘（外审 B2 前提）');
  assert.equal(fs.existsSync(pendingRevocationPath(base)), true, '③ 持久标记在场');
  // ④ 主库自身拒绝 policy-write-failed（外审复现前提）
  const mainSelf = resolveRuntimePolicy(base, 'extract', {});
  assert.equal(mainSelf.allowed, false, '④ 主库自身拒绝');
  assert.equal(mainSelf.reason, 'policy-write-failed');
  // ⑤ 项目继承：外审反例位 —— inherited.allowed（陈旧事实源 extract 显式决策进入继承基线）
  //    提前返回发生在 revocation-unconfirmed 检查之前 → 旧实现仍 allowed
  const inherited = resolveRuntimePolicy(proj, 'extract', env);
  assert.equal(inherited.allowed, false, '外审反例位：旧实现此处 allowed=true（陈旧事实源承载的允许压过不可确认态拦截）');
  assert.equal(inherited.reason, 'policy-write-failed', '⑤ 继承分支同样进入不可确认态拒绝（拦截前移覆盖）');
  // ⑥ 恢复正常写入 + 明确授权 → 合法继承链路恢复（验收⑦）
  restoreEIO();
  const ok = writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } });
  assert.equal(ok.ok, true, '⑥ 写入恢复后成功');
  assert.equal(fs.existsSync(pendingRevocationPath(base)), false, '⑥ 重写成功清除 marker');
  assert.equal(await readMetaRow(base), null, '⑥ meta 撤销状态同步清除');
  const inheritedOk = resolveRuntimePolicy(proj, 'extract', env);
  assert.deepEqual(inheritedOk, { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '⑥ 恢复后合法继承链路恢复（authorized，非不可确认态）');
});

test('R7-B2b 语义区分：项目独立有效授权不受主库不可确认态影响；主库 settings 实时决策继承不误伤', async (t) => {
  const mod = await settings();
  const { writeConfigSource, resolveRuntimePolicy, saveSettings } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const base = temp(t, 'lm-r7-b2b-base-');
  fs.mkdirSync(base, { recursive: true });
  writeConfigSource(base, { allowRemote: true });
  const env = { LM_POLICY_SOURCE: path.join(base, 'remote-policy.json') };
  // 置主库进入不可确认态（收紧写入失败：marker 落盘 + meta 置位）
  const restoreEIO = withRenameEIO(t);
  writeConfigSource(base, { allowRemote: false });
  restoreEIO();
  assert.equal(resolveRuntimePolicy(base, 'extract', {}).reason, 'policy-write-failed', '前置对照：主库自身不可确认态');
  // ⑥ 项目独立有效授权：项目自己 settings 的显式决策不受主库失效态影响（语义不变，验收⑥）
  const projA = temp(t, 'lm-r7-b2b-projA-');
  fs.mkdirSync(projA, { recursive: true });
  saveSettings(projA, { remoteAuthorizations: { extract: { enabled: true } } });
  const own = resolveRuntimePolicy(projA, 'extract', env);
  assert.deepEqual(own, { allowed: true, grantedBy: 'user-settings', reason: 'authorized' }, '项目独立显式授权照常允许（reason=authorized，非继承）');
  // 主库 settings 自身实时决策（enabled:true 在场）→ 继承照常放行（settings 决策不经陈旧事实源，非事实源承载）
  saveSettings(base, { remoteAuthorizations: { extract: { enabled: true } } });
  const projB = temp(t, 'lm-r7-b2b-projB-'); // 无独立 settings → 继承形态
  fs.mkdirSync(projB, { recursive: true });
  const viaMainSettings = resolveRuntimePolicy(projB, 'extract', env);
  assert.deepEqual(viaMainSettings, { allowed: true, grantedBy: 'user-settings', reason: 'authorized-inherited' }, '主库 settings 实时决策的继承允许不受不可确认态误伤');
  // 主库 settings 显式拒绝（enabled:false）→ 继承拒绝照常（live 决策，reason=inherited-denied 可区分）
  saveSettings(base, { remoteAuthorizations: { extract: { enabled: false } } });
  const deniedByMain = resolveRuntimePolicy(projB, 'extract', env);
  assert.deepEqual(deniedByMain, { allowed: false, grantedBy: null, reason: 'inherited-denied' }, '主库 settings 明确拒绝的继承裁决保持（非 policy-write-failed）');
  // 恢复链路：成功重写清除不可确认态后，回到外审 B2 组合（主 settings 缺失、事实源显式允许）→ 继承合法恢复
  const ok = writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } });
  assert.equal(ok.ok, true);
  fs.rmSync(path.join(base, 'settings.json')); // 主 settings 回到缺失态（未声明）——纯事实源继承形态
  const carried = resolveRuntimePolicy(projB, 'extract', env);
  assert.deepEqual(carried, { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '不可确认态清除后事实源承载的继承授权合法恢复（对照 R7-B2 拒绝态）');
});

test('R7-B1b 行为级（长驻 backend × loopback stub）：双写失败跨进程撤销 → 同一长驻进程后续派发可靠拒绝、stub 零新增请求；恢复+明确授权后合法链路恢复', async (t) => {
  const mod = await settings();
  const { writeConfigSource } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const http = await import('node:http');
  // 主库：YAML 允许 extract（事实源承载）；项目库无独立 settings → 继承形态
  const base = temp(t, 'lm-r7-b1b-base-');
  fs.mkdirSync(base, { recursive: true });
  writeConfigSource(base, { allowRemote: true });
  const policySource = path.join(base, 'remote-policy.json');
  // loopback stub（合成数据 + 命中计数 = 零新增网络请求的行为锚）
  // R8-B1b 归因增强（外审门禁）：stub 记录每次命中的到达时刻 + 请求体归属（任务 a/b/c、facts/summary 阶段）
  // ——区分「撤销前已发出的请求（in-flight，授权判定先于置位完成的竞态窗口）」与「撤销完成后新发出的请求」。
  let hits = 0;
  const hitLog = [];
  const stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits++;
      hitLog.push({
        at: Date.now(),
        session: raw.includes('s-r7b1b-a') ? 'a' : raw.includes('s-r7b1b-b') ? 'b' : raw.includes('s-r7b1b-c') ? 'c' : 'other',
        stage: raw.includes('总结这次会话') ? 'summary' : 'facts',
      });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const stubURL = `http://127.0.0.1:${stub.address().port}/v1`;
  process.env.LM_R7_B1B_KEY = 'r7-b1b-synthetic-key';
  t.after(() => { delete process.env.LM_R7_B1B_KEY; });
  // ① 长驻项目 backend（生产同构 env：LM_MEMORY_DIR=项目库 × LM_POLICY_SOURCE=主库事实源）
  const proj = temp(t, 'lm-r7-b1b-proj-');
  fs.mkdirSync(proj, { recursive: true });
  plantBackendJob(t, proj, 's-r7b1b-a', stubURL, 'LM_R7_B1B_KEY', 'r7-b1b-synthetic-key');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: proj, LM_EMBED: '0', LM_POLICY_SOURCE: policySource, LM_R7_B1B_KEY: 'r7-b1b-synthetic-key' };
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });
  const projLog = path.join(proj, 'log.jsonl');
  const waitFor = async (predicate, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      let text = ''; try { text = fs.readFileSync(projLog, 'utf8'); } catch {}
      if (predicate(text)) return text;
      await new Promise((r) => setTimeout(r, 150));
    }
    let text = ''; try { text = fs.readFileSync(projLog, 'utf8'); } catch {}
    return text;
  };
  const started = await waitFor((x) => x.includes('"op":"server_started"'), 15000);
  assert.match(started, /"op":"server_started"/, '① backend 已启动');
  const pid = child.pid;
  const log1 = await waitFor((x) => x.includes('"op":"job_dispatched"'), 15000);
  assert.match(log1, /"op":"job_dispatched"/, '① 继承授权：backend 派发 extract 任务');
  const hitDeadline = Date.now() + 10000;
  while (Date.now() < hitDeadline && hits === 0) await new Promise((r) => setTimeout(r, 200));
  const hitsAfterForward = hits;
  assert.ok(hitsAfterForward >= 1, `① 正向对照：stub 收到真实外呼（${hitsAfterForward} 次）`);
  // ② 父进程（宿主 apply 位）注入双写失败：事实源 rename EIO + 标记写 EIO → 撤销收紧失败
  const realRename = fs.renameSync, realWrite = fs.writeFileSync;
  const eio = (what) => { const e = new Error(`EIO: injected ${what} failure`); e.code = 'EIO'; return e; };
  fs.renameSync = (a, b) => { if (String(b).endsWith('remote-policy.json')) throw eio('rename'); return realRename(a, b); };
  fs.writeFileSync = (f, ...rest) => { if (String(f).endsWith('remote-policy.pending-revocation')) throw eio('marker-write'); return realWrite(f, ...rest); };
  t.after(() => { fs.renameSync = realRename; fs.writeFileSync = realWrite; });
  const r = writeConfigSource(base, { allowRemote: false });
  const revocationAt = Date.now(); // R8-B1b 归因锚：撤销 meta 置位完成时刻（此后发出的请求必须被拦）
  fs.renameSync = realRename; fs.writeFileSync = realWrite; // 解除注入（meta 载体经 SQLite API，不受 JS fs 注入影响）
  assert.equal(r.ok, false);
  assert.equal(r.tightening, true);
  assert.equal(r.pendingRevocation, false, '② 标记写失败 → 无 marker（外审 B1 前提）');
  assert.equal(r.metaRevocationState, true, '② DB meta 撤销状态置位（跨进程失效载体）');
  // ③ 同一长驻 backend（PID 不变、零重启收敛）后续派发必须可靠拒绝 + stub 零新增请求
  plantBackendJob(t, proj, 's-r7b1b-b', stubURL, 'LM_R7_B1B_KEY', 'r7-b1b-synthetic-key');
  await callRememberViaStdin(child, 'memory_recall', { query: 'R7B1B 触发派发复核' });
  const log3 = await waitFor((x) => x.includes('"op":"dispatch_blocked_unauthorized"'), 12000);
  assert.match(log3, /"op":"dispatch_blocked_unauthorized"/, '③ 长驻 backend 派发被拒（跨进程撤销经 DB meta 生效）');
  assert.match(log3, /"reason":"policy-write-failed"/, '③ 拒绝原因 = 撤销不可确认态（非 inherited-denied——marker 不在场，唯一载体是 meta）');
  assert.equal(child.pid, pid, '③ 受控进程未重启：同一长驻进程内收敛（可靠拒绝）');
  await new Promise((r2) => setTimeout(r2, 1500));
  // R8-B1b 归因断言（外审门禁：区分「撤销前已发出的请求」与「撤销完成后新发出的请求」）：
  // 撤销置位（revocationAt）后到达 stub 的命中，必须全部属于撤销前已派发的任务 a（同一 job 的
  // facts/summary 两阶段 LLM 调用——后一阶段的授权判定与置位存在毫秒级竞态窗口，判定先于置位
  // 完成 → 请求已发出（in-flight），撤销语义不追溯已发出请求）；撤销后派发的任务 b 与 recall
  // 查询绝不允许外呼。旧断言「命中计数不变」把 in-flight 误报为违规（R7-B1b 原始日志
  // 「撤销前 1，撤销后 2」失败的真实机理），内容级归属断言才是「零新增外呼」的精确语义。
  const postRevocation = hitLog.filter((h) => h.at >= revocationAt);
  if (postRevocation.length > 0) {
    console.log(`[B1b-归因] 撤销置位后到达 ${postRevocation.length} 次 in-flight 命中：${JSON.stringify(postRevocation)}（时差 ms：${postRevocation.map((h) => h.at - revocationAt).join(',')}）`);
  }
  assert.ok(postRevocation.every((h) => h.session === 'a'),
    `④ 撤销置位后到达的外呼全部属于撤销前已派发任务 a（in-flight），无撤销后新发出请求（实际：${JSON.stringify(postRevocation)}）`);
  assert.ok(!hitLog.some((h) => h.session === 'b'), '④ 撤销后派发任务 b 全程零外呼（派发在出口被拒，绝不触达 stub）');
  assert.ok(!hitLog.some((h) => h.session === 'other'), `④ 无归属不明外呼（recall 查询等零外呼；实际：${JSON.stringify(hitLog)}）`);
  // ⑤ 恢复正常写入 + 明确授权 → 合法链路恢复（stub 重新收到外呼）
  const ok = writeConfigSource(base, { allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } });
  assert.equal(ok.ok, true, '⑤ 写入恢复后成功');
  plantBackendJob(t, proj, 's-r7b1b-c', stubURL, 'LM_R7_B1B_KEY', 'r7-b1b-synthetic-key');
  await callRememberViaStdin(child, 'memory_recall', { query: 'R7B1B 恢复后派发' });
  const log5 = await waitFor((x) => x.includes('"op":"job_dispatched"') && x.lastIndexOf('s-r7b1b-c') >= 0, 15000);
  assert.match(log5, /"op":"job_dispatched"/, '⑤ 恢复+明确授权后继承链路合法恢复');
  const recDeadline = Date.now() + 10000;
  while (Date.now() < recDeadline && !hitLog.some(h => h.session === 'c')) await new Promise((r2) => setTimeout(r2, 200));
  assert.ok(hits > hitsAfterForward, `⑤ stub 重新收到外呼（恢复后新增 ${hits - hitsAfterForward} 次）`);
  assert.ok(hitLog.some((h) => h.session === 'c'), '⑤ 恢复后新增外呼属于新派发任务 c（合法链路恢复，归属可区分）');
});

// ===== R8（M0-A 最终发布门禁）：DB meta 读取三态裁决（clear / revoked / unknown）=====
// 外审 R8 实锤：readRemotePolicyMetaState() 把「SQLite 读取失败」与「不存在撤销记录」都解释为
// null（无状态）→ 独立 SQLite 连接 BEGIN EXCLUSIVE 持锁造成读取超时时，「撤销状态不可知」被
// 解释为「确认无撤销记录」→ 陈旧事实源放行（错误允许）。实测时序：初始允许 → 双写失败 meta
// 持久化 → 拒绝；BEGIN EXCLUSIVE 持锁 → 错误允许；ROLLBACK 释放 → 恢复拒绝。
// 门禁语义（三态）：clear = 可证明无撤销记录（库不在场=正常首次初始化 / meta 表尚未建立=从未
// 成功持久化 / 键不在场）；revoked = 读到 revocation-unconfirmed（含 value 非法 JSON 的
// fail-closed 既有语义）；unknown = 读取异常（锁竞争/IO/损坏）——绝不解释为「确认无撤销记录」，
// 并入不可确认态 fail-closed。保留：项目独立有效授权（settings 自身可实时复现语义，R5/R7 冻结）
// 与正常恢复机制（成功写入清除）。

const R8_LOCKER_SCRIPT = `
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout=500');
db.exec('BEGIN EXCLUSIVE');
console.log('LOCKED');
process.stdin.resume();
process.stdin.on('end', () => { try { db.exec('ROLLBACK'); } catch {} console.log('RELEASED'); process.exit(0); });
setTimeout(() => { try { db.exec('ROLLBACK'); } catch {} process.exit(2); }, 30000);
`;

function waitForLockerOutput(stream, marker, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`locker 未在 ${ms}ms 内输出 ${marker}`)), ms);
    const on = (d) => { if (String(d).includes(marker)) { clearTimeout(timer); stream.off('data', on); resolve(); } };
    stream.on('data', on);
  });
}

// 双写失败注入置位（与 R7-B1 同法）：事实源 rename EIO + 标记写 EIO → 撤销意图仅存于 meta。
// 返回注入前的真实 fs 函数，调用方负责恢复（避免 t.after 钩子顺序干扰）。
function injectDoubleWriteFailure(t) {
  const realRename = fs.renameSync, realWrite = fs.writeFileSync;
  const eio = (what) => { const e = new Error(`EIO: injected ${what} failure`); e.code = 'EIO'; return e; };
  fs.renameSync = (a, b) => { if (String(b).endsWith('remote-policy.json')) throw eio('rename'); return realRename(a, b); };
  fs.writeFileSync = (f, ...rest) => { if (String(f).endsWith('remote-policy.pending-revocation')) throw eio('marker-write'); return realWrite(f, ...rest); };
  t.after(() => { fs.renameSync = realRename; fs.writeFileSync = realWrite; });
  return { realRename, realWrite };
}

test('R8-G1 真实跨进程 SQLite 锁竞争：meta 读取不可知 → fail-closed 拒绝；解锁收敛；恢复机制保留（外审反例位）', async (t) => {
  const mod = await settings();
  const { writeConfigSource } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  const dir = temp(t, 'lm-r8-g1-');
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true }); // 事实源允许（撤销收紧失败场景的陈旧前提）
  // ① 双写失败置位：撤销意图仅持久化于 meta（revoked），盘上无 marker、事实源仍旧允许
  const { realRename, realWrite } = injectDoubleWriteFailure(t);
  const r = writeConfigSource(dir, { allowRemote: false });
  fs.renameSync = realRename; fs.writeFileSync = realWrite;
  assert.equal(r.ok, false);
  assert.equal(r.metaRevocationState, true, '① meta 撤销状态已落库（revoked 载体）');
  assert.ok(await readMetaRow(dir), '① 直读库：meta 行在场');
  // 基线（无锁）：独立子进程 = 拒（R7-B1 语义回归确认）
  const baseVerdict = spawnSettingsVerdict(t, dir);
  assert.equal(baseVerdict.allowed, false);
  assert.equal(baseVerdict.reason, 'policy-write-failed', '基线：meta revoked → 不可确认态拒绝');
  assert.equal(baseVerdict.metaState, 'revoked', '基线：三态直证 = revoked');
  // ② 真实跨进程锁竞争：独立子进程 BEGIN EXCLUSIVE 持有同一 memory.db
  const dbPath = path.join(dir, 'memory.db');
  const locker = spawn(process.execPath, ['--input-type=module', '-e', R8_LOCKER_SCRIPT, dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { try { locker.kill('SIGKILL'); } catch {} });
  await waitForLockerOutput(locker.stdout, 'LOCKED', 10000);
  // ③ 锁竞争窗口内判定：meta 读取不可知（unknown）→ 绝不解释为「确认无撤销记录」→ fail-closed
  const lockedVerdict = spawnSettingsVerdict(t, dir);
  assert.equal(lockedVerdict.metaState, 'unknown', '③ 三态直证：锁竞争读取异常 = unknown（旧实现 null）');
  assert.equal(lockedVerdict.allowed, false, '外审反例位：旧实现 meta 读 BUSY → null → 陈旧事实源 allowed=true');
  assert.equal(lockedVerdict.reason, 'policy-write-failed', '③ unknown → 不可确认态裁决（fail-closed）');
  // ④ 解锁收敛：ROLLBACK 释放 → 判定回到 revoked 明确态（同一载体继续拒绝，语义一致）
  locker.stdin.end();
  await waitForLockerOutput(locker.stdout, 'RELEASED', 10000);
  const releasedVerdict = spawnSettingsVerdict(t, dir);
  assert.equal(releasedVerdict.metaState, 'revoked', '④ 解锁后三态收敛 = revoked');
  assert.equal(releasedVerdict.allowed, false, '④ 解锁后继续拒绝（收敛，不是错误允许）');
  assert.equal(releasedVerdict.reason, 'policy-write-failed');
  // ⑤ 恢复机制保留：成功写入清除 meta → 常规裁决语义回归
  const ok = writeConfigSource(dir, { allowRemote: false });
  assert.equal(ok.ok, true);
  assert.equal(ok.clearedRevocationMeta, true, '⑤ 成功写入清除 meta');
  const recovered = spawnSettingsVerdict(t, dir);
  assert.equal(recovered.metaState, 'clear', '⑤ 清除后三态 = clear');
  assert.equal(recovered.allowed, false);
  assert.equal(recovered.reason, 'no-explicit-grant', '⑤ 恢复后回归常规裁决（不再是 policy-write-failed）');
});

test('R8-G2 初始化三区分：库不在场 / 表尚未建立 = clear（不误拒）；与读取异常（unknown）明确区分', async (t) => {
  const mod = await settings();
  const { writeConfigSource, remotePolicyMetaState } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  // a) 正常首次初始化：库文件不在场（writeConfigSource 不建库）+ 事实源允许 → 正常放行
  const fresh = temp(t, 'lm-r8-g2a-');
  fs.mkdirSync(fresh, { recursive: true });
  writeConfigSource(fresh, { allowRemote: true });
  assert.equal(fs.existsSync(path.join(fresh, 'memory.db')), false, 'a) 前提：全新库文件不在场');
  const freshVerdict = spawnSettingsVerdict(t, fresh);
  assert.equal(freshVerdict.metaState, 'clear', 'a) 库不在场 = clear（可证明无撤销记录：写读同通道）');
  assert.equal(freshVerdict.allowed, true, 'a) 正常首次初始化不得被 unknown 误拒');
  // b) 库文件在场、meta 表尚未建立（从未成功持久化撤销）= clear，不走异常路径
  const notable = temp(t, 'lm-r8-g2b-');
  fs.mkdirSync(notable, { recursive: true });
  writeConfigSource(notable, { allowRemote: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(notable, 'memory.db'));
  db.exec('CREATE TABLE memories (id INTEGER PRIMARY KEY)'); // 建库但刻意不建 meta 表
  db.close();
  assert.equal(remotePolicyMetaState(notable), 'clear', 'b) 表尚未建立 = clear（建表与首次写入同步，表不在=从未写入）');
  const notableVerdict = spawnSettingsVerdict(t, notable);
  assert.equal(notableVerdict.allowed, true, 'b) 表尚未建立不得被误拒');
  // c) 键在场的 revoked 直证 + 进程内双连接锁竞争 = unknown 直证（跨进程版本在 G1/G3）
  const revoked = temp(t, 'lm-r8-g2c-');
  fs.mkdirSync(revoked, { recursive: true });
  writeConfigSource(revoked, { allowRemote: true });
  const { realRename, realWrite } = injectDoubleWriteFailure(t);
  writeConfigSource(revoked, { allowRemote: false });
  fs.renameSync = realRename; fs.writeFileSync = realWrite;
  assert.equal(remotePolicyMetaState(revoked), 'revoked', 'c1) 键在场 revocation-unconfirmed = revoked');
  const lockDb = new DatabaseSync(path.join(revoked, 'memory.db'));
  lockDb.exec('PRAGMA busy_timeout=500');
  lockDb.exec('BEGIN EXCLUSIVE');
  t.after(() => { try { lockDb.exec('ROLLBACK'); } catch {} try { lockDb.close(); } catch {} });
  assert.equal(remotePolicyMetaState(revoked), 'unknown', 'c2) 锁竞争读取异常 = unknown（绝不返回 null/解释为无记录）');
});

test('R8-G3 继承路径锁竞争：项目 backend 判定遇到主库 meta 读取不可知 → fail-closed，不沿陈旧事实源放行', async (t) => {
  const mod = await settings();
  const { writeConfigSource } = mod;
  withGlobalRemote(t); noStaleEnv(t);
  // 主库：事实源允许（陈旧前提）+ 双写失败置位 revoked；项目库无独立 settings → 纯继承形态
  const base = temp(t, 'lm-r8-g3-base-');
  fs.mkdirSync(base, { recursive: true });
  writeConfigSource(base, { allowRemote: true });
  const policySource = path.join(base, 'remote-policy.json');
  const { realRename, realWrite } = injectDoubleWriteFailure(t);
  writeConfigSource(base, { allowRemote: false });
  fs.renameSync = realRename; fs.writeFileSync = realWrite;
  const proj = temp(t, 'lm-r8-g3-proj-');
  fs.mkdirSync(proj, { recursive: true });
  const inheritEnv = { LM_MEMORY_DIR: proj, LM_POLICY_SOURCE: policySource };
  // 基线（无锁）：继承判定 = 拒（R7-B1 继承路径回归确认）
  const baseVerdict = spawnSettingsVerdict(t, proj, 'extract', inheritEnv);
  assert.equal(baseVerdict.allowed, false);
  assert.equal(baseVerdict.reason, 'policy-write-failed', '基线：继承路径 meta revoked → 拒');
  // 锁竞争：主库 memory.db 被独立进程 BEGIN EXCLUSIVE → 继承判定 fail-closed（旧实现沿陈旧事实源放行）
  const locker = spawn(process.execPath, ['--input-type=module', '-e', R8_LOCKER_SCRIPT, path.join(base, 'memory.db')], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { try { locker.kill('SIGKILL'); } catch {} });
  await waitForLockerOutput(locker.stdout, 'LOCKED', 10000);
  const lockedVerdict = spawnSettingsVerdict(t, proj, 'extract', inheritEnv);
  assert.equal(lockedVerdict.metaState, 'unknown', '锁竞争：继承路径 meta 三态 = unknown');
  assert.equal(lockedVerdict.allowed, false, '外审反例位（继承）：旧实现 unknown=null → 主库 YAML 允许 → allowed=true');
  assert.equal(lockedVerdict.reason, 'policy-write-failed');
  // 解锁收敛：回到 revoked 明确态，继承路径继续拒
  locker.stdin.end();
  await waitForLockerOutput(locker.stdout, 'RELEASED', 10000);
  const releasedVerdict = spawnSettingsVerdict(t, proj, 'extract', inheritEnv);
  assert.equal(releasedVerdict.metaState, 'revoked', '解锁后继承路径三态收敛 = revoked');
  assert.equal(releasedVerdict.allowed, false);
  assert.equal(releasedVerdict.reason, 'policy-write-failed');
});
