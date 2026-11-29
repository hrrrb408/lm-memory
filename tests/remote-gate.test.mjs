// M0-A 红灯→绿灯：配置失败面 × 网络出口矩阵（design-material §3/§8，ADR-0001）。
// 断言全部 fail-closed；本文件零真实网络：行为测试只触本地文件/本地子进程/审计流，
// 外发出口（E1-E5）用静态断言 + 降级审计留痕验证（viewer 外呼 URL 硬编码外网，不可行为测试）。
// 全部 import 用动态形式：新模块/新导出在旧代码上逐条红灯（而非整文件加载失败）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER = path.join(ROOT, 'server', 'memory-server.mjs');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const temp = (t, prefix = 'lm-remote-gate-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.chmodSync(path.join(dir, 'settings.json'), 0o644); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
};
const settings = () => import('../plugin/lib/settings.mjs');
const pluginIndex = () => import('../plugin/lib/index.js');
const childEnvMod = () => import('../server/child-env.mjs');

// ---------- settings 失败面（design-material §3） ----------

test('S1 读取异常（权限）→ degraded fail-closed：mergeConfig 强制 allowRemote:false', async (t) => {
  if (process.getuid?.() === 0) t.skip('root 下 chmod 000 不产生 EACCES');
  const { mergeConfig, readSettings } = await settings();
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true }));
  fs.chmodSync(path.join(dir, 'settings.json'), 0o000);
  const state = readSettings(dir);
  assert.equal(state.degraded, true, '读取异常必须标记 degraded');
  assert.equal(state.present, true);
  assert.equal(state.settings.allowRemote, false);
  assert.ok(state.error);
  assert.equal(mergeConfig({ allowRemote: true }, state).allowRemote, false, 'degraded 不得放行 cordis config');
  const { resolveRemotePolicy } = await settings();
  assert.equal(resolveRemotePolicy({ allowRemote: true }, state).allowed, false);
});

test('S2 version 缺失或未知 → 按损坏处理（fail-closed + error 标注）', async (t) => {
  const { mergeConfig, readSettings, SETTINGS_VERSION } = await settings();
  assert.equal(SETTINGS_VERSION, 1);
  for (const body of [{ version: 99, allowRemote: true }, { allowRemote: true }, { version: '1', allowRemote: true }]) {
    const dir = temp(t);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(body));
    const state = readSettings(dir);
    assert.equal(state.settings.allowRemote, false, `version=${JSON.stringify(body.version)} 必须按损坏处理`);
    assert.match(state.error, /版本/);
    assert.equal(mergeConfig({ allowRemote: true }, state).allowRemote, false);
  }
});

test('S3 grantedBy 迁移语义：旧文件 allowRemote:true 继续有效；设置页保存标 user-settings', async (t) => {
  const { readSettings, saveSettings, settingsPath } = await settings();
  const dir = temp(t);
  fs.writeFileSync(settingsPath(dir), JSON.stringify({ version: 1, allowRemote: true })); // 旧版文件：无 grantedBy
  const migrated = readSettings(dir);
  assert.equal(migrated.settings.allowRemote, true, '旧文件显式 true 迁移期继续有效');
  assert.equal(migrated.grantedBy, 'legacy-settings');
  const saved = saveSettings(dir, { allowRemote: true });
  assert.equal(saved.ok, true);
  assert.equal(saved.settings.grantedBy, 'user-settings');
  const partial = saveSettings(dir, { taskRecall: { enabled: true, sessionIds: ['s-1'] } }); // 部分保存沿用授权 → 保留来源
  assert.equal(partial.settings.allowRemote, true);
  assert.equal(partial.settings.grantedBy, 'user-settings');
  const off = saveSettings(dir, { allowRemote: false });
  assert.equal(off.settings.allowRemote, false);
  assert.equal('grantedBy' in off.settings, false, '关闭授权必须清除来源标记');
  assert.equal(readSettings(dir).settings.allowRemote, false);
});

test('S4 resolveRemotePolicy：唯一判定入口，默认禁止；路径白名单外一律拒绝', async (t) => {
  const { resolveRemotePolicy, readSettings } = await settings();
  const dir = temp(t);
  const absent = readSettings(dir);
  assert.deepEqual(resolveRemotePolicy({}, absent), { allowed: false, grantedBy: null, reason: 'no-explicit-grant' });
  assert.deepEqual(resolveRemotePolicy(undefined, absent).allowed, false);
  assert.deepEqual(resolveRemotePolicy({ allowRemote: false }, absent).allowed, false);
  assert.deepEqual(resolveRemotePolicy({ allowRemote: true }, absent), { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' });
  assert.deepEqual(resolveRemotePolicy({ allowRemote: true }, { present: true, grantedBy: 'legacy-settings' }),
    { allowed: true, grantedBy: 'legacy-settings', reason: 'authorized' });
  assert.equal(resolveRemotePolicy({ allowRemote: true }, { present: true, degraded: true }).allowed, false, 'degraded 一律禁止');
  for (const p of ['profile', 'conflictReview', 'embed', 'dream', 'viewerRemote', 'no-such-path']) {
    assert.equal(resolveRemotePolicy({ allowRemote: true }, null, p).allowed, false, `路径 ${p} 需 remoteAuthorizations 显式开启`);
  }
});

// ---------- E1 提炼出口（行为级：apply + session-stop） ----------

const benign = ['我偏好深色主题的编辑器', '这个项目用 pnpm 管理依赖', '周三下午要交阶段报告'];

function fakeSession(id, texts) {
  return {
    id,
    header: { cwd: '/tmp/remote-gate' },
    ownEvents: () => texts.map((text, i) => ({
      type: 'user/message', time: `2026-11-30T0${i}:10:00Z`,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    })),
  };
}

function makeCtx() {
  const hooks = new Map();
  return {
    hooks,
    on(name, fn) { hooks.set(name, fn); },
    provide() {},
    inject() {},
    effect() {},
  };
}

function stop(ctx, session) {
  ctx.hooks.get('session/created')(session);
  ctx.hooks.get('workspace/session-stop')({ sessionId: session.id });
}

test('E1a settings 缺失（无显式授权）→ 提炼默认拒绝：不写 job、不入派发通知', async (t) => {
  const apply = (await pluginIndex()).default;
  const dir = temp(t, 'lm-gate-deny-');
  const ctx = makeCtx();
  apply(ctx, { memoryDir: dir }); // 不传 allowRemote —— 旧代码隐式放行（红灯点）
  stop(ctx, fakeSession('s-gate-deny', benign));
  assert.equal(fs.existsSync(path.join(dir, 'extraction-jobs')), false, '未授权不得写提炼 job');
  assert.equal(fs.existsSync(path.join(dir, 'pending-jobs.jsonl')), false, '未授权不得入派发通知');
  const shim = fs.readFileSync(path.join(dir, 'bin', 'lm-memory-server.mjs'), 'utf8');
  assert.match(shim, /LM_REMOTE_DISABLED = "1"/, '未授权 shim 必须注入系统级禁外发');
});

test('E1b 显式授权（cordis allowRemote:true）→ 提炼照常派发，job 文件 0600，shim 不注入禁远', async (t) => {
  const apply = (await pluginIndex()).default;
  const dir = temp(t, 'lm-gate-allow-');
  const ctx = makeCtx();
  apply(ctx, { memoryDir: dir, allowRemote: true }); // 显式授权路径必须仍可用（红线）
  stop(ctx, fakeSession('s-gate-allow', benign));
  const jobsDir = path.join(dir, 'extraction-jobs');
  assert.equal(fs.existsSync(jobsDir), true, '显式授权后提炼照常');
  assert.equal(fs.existsSync(path.join(dir, 'pending-jobs.jsonl')), true);
  const job = fs.readdirSync(jobsDir).find((f) => f.endsWith('.json'));
  assert.ok(job);
  assert.equal(fs.statSync(path.join(jobsDir, job)).mode & 0o777, 0o600, 'job 含用户原文，落盘即 0600');
  const shim = fs.readFileSync(path.join(dir, 'bin', 'lm-memory-server.mjs'), 'utf8');
  assert.doesNotMatch(shim, /LM_REMOTE_DISABLED/);
});

// ---------- E2/E3/E1 凭据通道：credentials.yaml 隐式兜底直读全部关闭 ----------

test('C1 三个消费点均不再直读 ~/.dsh/.credentials.yaml；key 仅 env 来源', async (t) => {
  const serverSrc = src('server/memory-server.mjs');
  const viewerSrc = src('server/viewer.mjs');
  const helperSrc = src('plugin/lib/extract-helper.mjs');
  // 注释可以提到该文件名（说明历史行为），但任何 readFileSync 不得再指向 credentials.yaml：
  const credRead = /readFileSync\([^)]*\.credentials\.yaml|homedir\(\)[^;]*\.credentials\.yaml[^;]*readFileSync|\.dsh\/\.credentials\.yaml"\)\s*,\s*"utf8"/;
  assert.doesNotMatch(serverSrc, credRead, 'resolveReviewKey 不得兜底读 credentials.yaml');
  assert.doesNotMatch(viewerSrc, credRead, 'viewer ZAI_KEY 不得直读 credentials.yaml');
  assert.doesNotMatch(helperSrc, credRead, 'helper 不得兜底读 credentials.yaml');
  assert.match(viewerSrc, /const ZAI_KEY = \(\) => process\.env\.ZAI_CODING_CN_API_KEY/, 'viewer 凭据仅 env 来源');
  const rrk = serverSrc.match(/function resolveReviewKey[\s\S]*?\n\}/)[0];
  assert.match(rrk, /process\.env\.ZAI_CODING_CN_API_KEY/);
  assert.doesNotMatch(rrk, /readFileSync/, 'resolveReviewKey 仅 env，无文件读取');
  const zaiFn = viewerSrc.match(/const ZAI_KEY = [^\n]*/)[0];
  assert.doesNotMatch(zaiFn, /readFileSync/, 'ZAI_KEY 仅 env，无文件读取');
  const keyBlock = helperSrc.match(/let KEY = process\.env\[KEY_ENV\];[\s\S]*?process\.exit\(1\);/)[0];
  assert.doesNotMatch(keyBlock, /readFileSync/, 'helper 取 key 仅 env，无文件读取');
});

// ---------- E5 HF 远端模型下载 ----------

test('E5a 静态：hfEnv.allowRemoteModels 受 LM_REMOTE_DISABLED 治理；两条降级分支均留审计', async (t) => {
  const serverSrc = src('server/memory-server.mjs');
  const hfBlock = serverSrc.match(/if \(hfEnv\) \{[\s\S]*?\n\}/)[0];
  assert.match(hfBlock, /LM_REMOTE_DISABLED/, 'E5 必须受系统级禁外发约束（旧代码只看缓存）');
  assert.match(serverSrc, /embed_remote_blocked/, '禁远拒绝分支审计');
  assert.match(serverSrc, /embed_degraded/, 'transformers 不可用分支审计（既有静默降级补齐）');
});

async function runServer(memDir, env, waitMs, predicate) {
  // stdin 持 open（pipe 且不关闭）防止 MCP 传输层读到 EOF 提前退出；审计在模块初始化期同步落盘（见 memory-server hfEnv 块）。
  // ① 缓存隔离防弹：擦除一切可继承的缓存位置变量——LM_EMBED_CACHE 决定 server 的 cacheDir（被继承即前提击穿），
  //    HF_* 系为 belt（当前版 transformers.js 不读，但防未来版本/实现漂移）。
  const scrubbed = { ...process.env, LM_EMBED: '1', ...env, LM_MEMORY_DIR: memDir };
  for (const key of ['LM_EMBED_CACHE', 'HF_HOME', 'HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'TRANSFORMERS_CACHE']) delete scrubbed[key];
  const log = path.join(memDir, 'log.jsonl');
  const child = spawn(process.execPath, [SERVER], { env: scrubbed, stdio: ['pipe', 'ignore', 'ignore'] });
  const t0 = Date.now();
  let text = '';
  while (Date.now() - t0 < waitMs) {
    try { text = fs.readFileSync(log, 'utf8'); } catch {}
    if (predicate(text, Date.now() - t0)) break;
    await new Promise((r) => setTimeout(r, 100)); // 纯轮询（不因子进程退出提前放行），以审计真实落盘为准
  }
  try { child.kill('SIGTERM'); } catch {}
  await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 2000); });
  try { return fs.readFileSync(log, 'utf8'); } catch { return ''; }
}

test('E5b 行为：禁远 + 无本地缓存 → 审计 embed_remote_blocked（嵌入降级纯词法）', async (t) => {
  const dir = temp(t, 'lm-gate-e5b-');
  // ① 前提证明：本次实际解析的缓存位置 = MEM_DIR/models（LM_EMBED_CACHE 已被 runServer 擦除；
  //    实现 M0-A 已把 localModelPath 锚定到同一目录）——启动前断言其为空，「无本地缓存」成立才开跑。
  const cacheDir = path.join(dir, 'models');
  fs.mkdirSync(cacheDir, { recursive: true });
  assert.deepEqual(fs.readdirSync(cacheDir), [], '「无本地缓存」前提被击穿：解析缓存目录非空');
  // 降级生效点在 transformers 动态 import 之后（冷缓存实测约 5s）——轮询上限 10s，以审计真实落盘为准。
  // 不变式（分支不依赖）：禁远+无缓存必有降级审计——import 成功 → embed_remote_blocked；import 失败 → embed_degraded
  //（reason=transformers-unavailable，两环境实现路径不同但「降级留痕」语义一致）。
  const log = await runServer(dir, { LM_REMOTE_DISABLED: '1' }, 10000, (text) => text.includes('embed_remote_blocked') || text.includes('embed_degraded'));
  assert.match(log, /"op":"embed_(remote_blocked|degraded)"/, '禁远且无缓存必须在降级生效点真实落盘审计');
});

test('E5c 行为：禁远 + 双模型已缓存 → 不产生 embed_remote_blocked（有缓存可继续用）', async (t) => {
  const dir = temp(t, 'lm-gate-e5c-');
  for (const model of ['Xenova/bge-small-zh-v1.5', 'Xenova/bge-small-en-v1.5'])
    fs.mkdirSync(path.join(dir, 'models', ...model.split('/')), { recursive: true });
  const log = await runServer(dir, { LM_REMOTE_DISABLED: '1' }, 5000, (text, waited) => waited >= 5000);
  assert.doesNotMatch(log, /embed_remote_blocked/, '双模型已本地缓存时禁远不影响使用');
});

// ---------- R2-3 子进程环境白名单 ----------

test('W1 projectServerEnv：HOME/USERPROFILE 剥离，白名单外不透传', async (t) => {
  const { projectServerEnv } = await pluginIndex();
  const env = projectServerEnv(
    { HOME: '/Users/someone', USERPROFILE: '/c/users', PATH: '/p', SystemRoot: '/win', LM_EMBED_CACHE: '/cache', SECRET_TOKEN: 'x', DEEPSEEK_API_KEY: 'k' },
    { allowRemote: true, keyEnv: 'DEEPSEEK_API_KEY', embed: true },
  );
  assert.equal(env.HOME, undefined, 'HOME 不再全量转发（credentials 兜底读已关）');
  assert.equal(env.USERPROFILE, undefined);
  assert.equal(env.SECRET_TOKEN, undefined);
  assert.equal(env.PATH, '/p');
  assert.equal(env.LM_EMBED_CACHE, '/cache');
  assert.equal(env.LM_EMBED, '1');
  assert.equal(env.LM_REMOTE_DISABLED, undefined);
});

test('W2 childEnv 单一事实源：keyEnv 条件转发；宿主禁远 → 子进程必禁远', async (t) => {
  const { childEnv } = await childEnvMod();
  const allowed = childEnv({ PATH: '/p', KEY_A: 'v' }, { allowRemote: true, keyEnv: 'KEY_A', set: { LM_MEMORY_DIR: '/m', LM_JOB_OWNER: 'o' } });
  assert.equal(allowed.KEY_A, 'v');
  assert.equal(allowed.LM_MEMORY_DIR, '/m');
  assert.equal(allowed.LM_JOB_OWNER, 'o');
  assert.equal(allowed.LM_REMOTE_DISABLED, undefined);
  assert.equal(childEnv({ PATH: '/p', KEY_A: 'v' }, { allowRemote: true, keyEnv: 'BAD KEY' })['BAD KEY'], undefined, '键名不合法不转发');
  const hostDisabled = childEnv({ PATH: '/p', KEY_A: 'v', LM_REMOTE_DISABLED: '1' }, { allowRemote: true, keyEnv: 'KEY_A' });
  assert.equal(hostDisabled.LM_REMOTE_DISABLED, '1', '宿主自身禁远时子进程必须禁远');
  assert.equal(hostDisabled.KEY_A, undefined, '禁远时凭据一律不转发');
  assert.equal(childEnv({ PATH: '/p', KEY_A: 'v' }, { allowRemote: false, keyEnv: 'KEY_A' }).KEY_A, undefined);
});

test('W3 静态：spawnHelperJob / viewer→server spawn 均走白名单，不再全量透传 env', async (t) => {
  const serverSrc = src('server/memory-server.mjs');
  const helperFn = serverSrc.match(/function spawnHelperJob[\s\S]*?\n\}/)[0];
  assert.match(helperFn, /childEnv/, 'spawnHelperJob 必须复用 server/child-env.mjs 单一事实源');
  assert.doesNotMatch(helperFn, /\.\.\.process\.env/, 'helper 不再全量继承宿主 env');
  assert.doesNotMatch(serverSrc, /env:\s*\{\s*\.\.\.process\.env/, 'memory-server 内不存在全量 env spawn');
  const viewerSrc = src('server/viewer.mjs');
  assert.doesNotMatch(viewerSrc, /env:\s*\{\s*\.\.\.process\.env/, 'viewer→server spawn 不再全量继承');
  assert.match(viewerSrc, /childEnv/);
});

test('W4 静态：dispatchJob 的 job 重写保持 0600（含用户原文的文件不回退 0644）', async (t) => {
  const serverSrc = src('server/memory-server.mjs');
  assert.match(serverSrc, /writeFileSync\(staged\s*,\s*JSON\.stringify\(job\)\s*,\s*\{\s*mode:\s*0o600\s*\}\)/);
  const helperSrc = src('plugin/lib/extract-helper.mjs');
  assert.match(helperSrc, /rev: JOB_REV \}\),\s*\{\s*mode:\s*0o600\s*\}/, 'helper rev 写回保持 0600');
});

// ---------- E3/E4 viewer 授权门（静态：外呼 URL 硬编码外网，不可行为测试） ----------

test('V1 静态：viewer llm/复核需显式正向授权；无授权 + 无 key 即不外呼', async (t) => {
  const viewerSrc = src('server/viewer.mjs');
  assert.match(viewerSrc, /LM_REMOTE_ALLOWED/, 'viewer 需要独立正向授权凭证（ADR-0001/§6）');
  assert.match(viewerSrc, /remoteAuthorized/, 'llm()/llmAvailable() 必须经授权门');
  const llmFn = viewerSrc.match(/async function llm\(prompt\) \{[\s\S]*?\n\}/)[0];
  assert.match(llmFn, /remoteAuthorized\(\)/, 'llm() 无显式授权即不外呼');
  const availFn = viewerSrc.match(/function llmAvailable\(\) \{[\s\S]*?\n\}/)[0];
  assert.match(availFn, /remoteAuthorized\(\)/, 'GET /api/conflicts 自动复核必须先过授权门');
});
