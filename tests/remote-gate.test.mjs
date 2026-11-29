// M0-A 红灯→绿灯：配置失败面 × 网络出口矩阵（design-material §3/§8，ADR-0001）。
// 断言全部 fail-closed；本文件零真实网络：行为测试只触本地文件/本地子进程/审计流，
// 外发出口（E1-E5）用静态断言 + 降级审计留痕验证（viewer 外呼 URL 硬编码外网，不可行为测试）。
// 全部 import 用动态形式：新模块/新导出在旧代码上逐条红灯（而非整文件加载失败）。
// 绑定：分支 m0-a，R2 一审整改批（基线 f35984b；本文件随整改 commit e43f0bc 入库，最终 hash 见 git log -- tests/remote-gate.test.mjs）。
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

async function runServer(memDir, env, waitMs, predicate, nodePath = process.execPath) {
  // stdin 持 open（pipe 且不关闭）防止 MCP 传输层读到 EOF 提前退出；审计在模块初始化期同步落盘（见 memory-server hfEnv 块）。
  // ① 缓存隔离防弹：擦除一切可继承的缓存位置变量——LM_EMBED_CACHE 决定 server 的 cacheDir（被继承即前提击穿），
  //    HF_* 系为 belt（当前版 transformers.js 不读，但防未来版本/实现漂移）。
  const scrubbed = { ...process.env, LM_EMBED: '1', ...env, LM_MEMORY_DIR: memDir };
  for (const key of ['LM_EMBED_CACHE', 'HF_HOME', 'HF_HUB_CACHE', 'HUGGINGFACE_HUB_CACHE', 'TRANSFORMERS_CACHE']) delete scrubbed[key];
  const log = path.join(memDir, 'log.jsonl');
  const child = spawn(nodePath, [SERVER], { env: scrubbed, stdio: ['pipe', 'ignore', 'ignore'] });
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

// E5e/E5f/E5g 需要「依赖完整（transformers 可 import）」前提。DSH runtime node 为 hardened runtime
//（macOS library validation 拒绝 ad-hoc 签名的 onnxruntime binding）——本环境如实探测可用 node，
// 找不到则 skip 并注明（不伪造依赖完整证据）。生产 resolveNode 同样按探针自选 node。
async function pickNodeWithTransformers() {
  const { spawnSync } = await import('node:child_process');
  for (const n of [...new Set([process.execPath, '/opt/homebrew/bin/node', '/usr/local/bin/node'].filter(Boolean))]) {
    try {
      const r = spawnSync(n, ['-e', "import('@huggingface/transformers').then(()=>console.log('t-ok')).catch(()=>console.log('t-no'))"],
        { encoding: 'utf8', timeout: 60000, cwd: ROOT });
      if ((r.stdout ?? '').includes('t-ok')) return n;
    } catch {}
  }
  return null;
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

test('V1 静态：viewer llm/复核经 resolveRuntimePolicy 分路径授权门；LM_REMOTE_ALLOWED 历史 env 不再构成放行', async (t) => {
  const viewerSrc = src('server/viewer.mjs');
  assert.match(viewerSrc, /resolveRuntimePolicy/, 'viewer 授权门走运行时统一判定（settings 实时 × LM_REMOTE_PATHS 正向通道）');
  assert.match(viewerSrc, /remoteAuthorized\(/, 'llm()/llmAvailable() 必须经分路径授权门');
  assert.doesNotMatch(viewerSrc, /process\.env\.LM_REMOTE_ALLOWED/, 'viewer 不得凭历史 LM_REMOTE_ALLOWED env 放行（T5；注释提及历史行为不构成消费）');
  const llmFn = viewerSrc.match(/async function llm\(prompt, path\) \{[\s\S]*?\n\}/)[0];
  assert.match(llmFn, /remoteAuthorized\(path\)/, 'llm() 对应路径无授权即不外呼');
  const availFn = viewerSrc.match(/function llmAvailable\(path\) \{[\s\S]*?\n\}/)[0];
  assert.match(availFn, /remoteAuthorized\(path\)/, 'GET /api/conflicts 自动复核必须先过授权门');
  assert.match(viewerSrc, /llm\([^)]*,\s*"profile"\)/, '画像外呼挂 profile 路径');
  assert.match(viewerSrc, /llmAvailable\("conflictReview"\)/, '冲突复核挂 conflictReview 路径');
  assert.match(viewerSrc, /llm\([^,]+,\s*"conflictReview"\)/, '复核 llm 外呼挂 conflictReview 路径');
});

// ==================== R2 一审整改（T1-T6）：分路径授权 × 五态 × 迁移 × 隔离 × 撤销 × 嵌入五态 ====================
// 本块测试一律零真实外网：外呼目标全部为 127.0.0.1 loopback stub；凭据一律合成随机值。

const withGlobalRemote = (t) => {
  // 测试进程可能自带 LM_REMOTE_DISABLED（宿主禁远）——需要「未禁远」前提的用例显式摘除并恢复。
  const saved = process.env.LM_REMOTE_DISABLED;
  delete process.env.LM_REMOTE_DISABLED;
  t.after(() => { if (saved !== undefined) process.env.LM_REMOTE_DISABLED = saved; else delete process.env.LM_REMOTE_DISABLED; });
};

// ---------- T1 (P0-02)：resolveRemotePolicy 分路径授权语义六条 ----------

test('R1a 仅旧 allowRemote:true → extract 允许且 conflictReview/profile/embed/dream/viewerRemote 全部拒绝', async (t) => {
  const { resolveRemotePolicy, readSettings, REMOTE_PATHS } = await settings();
  withGlobalRemote(t);
  assert.deepEqual(REMOTE_PATHS, ['extract', 'conflictReview', 'profile', 'dream', 'embed', 'viewerRemote'], '路径白名单与需求 R1.2 一致');
  const absent = readSettings(temp(t));
  assert.deepEqual(resolveRemotePolicy({ allowRemote: true }, absent, 'extract'),
    { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, '旧字段映射 extract 授权（R1.5 兼容）');
  for (const p of ['conflictReview', 'profile', 'dream', 'embed', 'viewerRemote']) {
    assert.deepEqual(resolveRemotePolicy({ allowRemote: true }, absent, p),
      { allowed: false, grantedBy: null, reason: 'path-requires-remoteAuthorizations' }, `旧字段不得映射 ${p}`);
  }
});

test('R1b 各路径独立授权：remoteAuthorizations 单独开启互不牵连，grantedBy 落盘', async (t) => {
  const { resolveRemotePolicy, saveSettings, readSettings } = await settings();
  withGlobalRemote(t);
  const dir = temp(t);
  const s1 = saveSettings(dir, { allowRemote: false, remoteAuthorizations: { conflictReview: { enabled: true } } });
  assert.equal(s1.ok, true, JSON.stringify(s1.fields || s1));
  assert.equal(s1.settings.remoteAuthorizations.conflictReview.enabled, true);
  assert.equal(s1.settings.remoteAuthorizations.conflictReview.grantedBy, 'user-settings', '设置页新开启授权必须带来源标记');
  let state = readSettings(dir);
  assert.equal(resolveRemotePolicy({ allowRemote: false }, state, 'conflictReview').allowed, true, 'conflictReview 独立生效');
  assert.equal(resolveRemotePolicy({ allowRemote: false }, state, 'extract').allowed, false, 'extract 不被牵连放行');
  assert.equal(resolveRemotePolicy({ allowRemote: false }, state, 'profile').allowed, false, 'profile 不被牵连放行');
  // 第二次整块保存（设置页语义：提供 remoteAuthorizations 即整体替换）→ 两个路径各自独立、第三路径仍拒绝
  const s2 = saveSettings(dir, { remoteAuthorizations: { conflictReview: { enabled: true }, profile: { enabled: true } } });
  assert.equal(s2.ok, true);
  state = readSettings(dir);
  assert.equal(resolveRemotePolicy({}, state, 'profile').allowed, true);
  assert.equal(resolveRemotePolicy({}, state, 'conflictReview').allowed, true);
  assert.equal(resolveRemotePolicy({}, state, 'dream').allowed, false);
  assert.equal(resolveRemotePolicy({}, state, 'viewerRemote').allowed, false);
  assert.equal(resolveRemotePolicy({}, state, 'embed').allowed, false);
});

test('R1c 未知路径默认拒绝：白名单外一律拒绝（含大小写变体与空串）', async (t) => {
  const { resolveRemotePolicy } = await settings();
  withGlobalRemote(t);
  for (const p of ['no-such-path', 'EXTRACT', 'Extract', 'extract2', '', 'profile ', 'conflict_review']) {
    const r = resolveRemotePolicy({ allowRemote: true, remoteAuthorizations: { [p]: { enabled: true } } }, null, p.trim());
    assert.equal(r.allowed, false, `路径 "${p}" 白名单外必须拒绝`);
  }
});

test('R1e LM_REMOTE_DISABLED=1 全局刹车优先于一切分路径允许（含 extract 与全量 remoteAuthorizations）', async (t) => {
  const { resolveRemotePolicy, resolveRuntimePolicy } = await settings();
  process.env.LM_REMOTE_DISABLED = '1';
  t.after(() => { delete process.env.LM_REMOTE_DISABLED; });
  const allOpen = { allowRemote: true, remoteAuthorizations: Object.fromEntries(['conflictReview', 'profile', 'dream', 'embed', 'viewerRemote'].map((p) => [p, { enabled: true }])) };
  const state = { present: true, degraded: false, grantedBy: 'user-settings', settings: { ...allOpen, taskRecall: { enabled: false, sessionIds: [] } } };
  for (const p of ['extract', 'conflictReview', 'profile', 'dream', 'embed', 'viewerRemote']) {
    const r = resolveRemotePolicy(allOpen, state, p);
    assert.deepEqual(r, { allowed: false, grantedBy: null, reason: 'remote-disabled' }, `全局禁远时 ${p} 必须拒绝`);
  }
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true, remoteAuthorizations: { profile: { enabled: true } } }));
  assert.equal(resolveRuntimePolicy(dir, 'profile').allowed, false, '运行时判定同样被全局刹车拦截');
});

test('R1f Viewer 显式触发≠授权：仅 conflictReview 授权时 POST /api/profile/refresh 仍降级为空画像（行为级）', async (t) => {
  const { saveSettings } = await settings();
  withGlobalRemote(t);
  const dir = temp(t, 'lm-gate-r1f-');
  const dbPath = path.join(dir, 'memory.db');
  const { spawnSync } = await import('node:child_process');
  const init = spawnSync(process.execPath, [SERVER], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, input: '', timeout: 30000, killSignal: 'SIGTERM' });
  if (!fs.existsSync(dbPath)) t.skip(`server 初始化失败（exit=${init.status}）`);
  saveSettings(dir, { remoteAuthorizations: { conflictReview: { enabled: true } } }); // conflictReview 开、profile 关、extract 关
  const viewerPath = path.join(ROOT, 'server', 'viewer.mjs');
  const port = 21400 + (process.pid % 400);
  const vch = spawn(process.execPath, [viewerPath, String(port)],
    { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: 'ignore' });
  t.after(() => { try { process.kill(vch.pid, 'SIGTERM'); } catch {} });
  const deadline = Date.now() + 15000;
  let up = false;
  while (Date.now() < deadline && !up) {
    try { up = (await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(800) })).ok; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  assert.equal(up, true, 'viewer 未按预期启动');
  const profile = await (await fetch(`http://127.0.0.1:${port}/api/profile/refresh`, { method: 'POST' })).json();
  assert.equal(profile.summary, '', 'profile 未授权：显式触发也必须降级为空画像（触发≠授权，T1 六条第 6 条）');
  const conflicts = await (await fetch(`http://127.0.0.1:${port}/api/conflicts`)).json();
  assert.ok(conflicts.total >= 0);
  assert.equal(conflicts.unreviewed, conflicts.total, 'conflictReview 虽授权但无凭据（env 无 key）→ 不复核（凭据与授权双门）');
});

// ---------- T2 (P1-01)：配置优先级五态 × YAML 显式授权 ----------

test('T2a 五态矩阵：仅「正常不存在」时可信 YAML 可授予 extract；损坏/读取失败/未知版本/迁移冲突一律 fail-closed', async (t) => {
  const { mergeConfig, resolveRemotePolicy, readSettings } = await settings();
  withGlobalRemote(t);
  const yaml = { allowRemote: true }; // 可信 YAML 显式授权
  const verdict = (dir) => {
    const state = readSettings(dir);
    return { state, r: resolveRemotePolicy(mergeConfig(yaml, state), state, 'extract') };
  };
  // ① 正常不存在 → YAML 授予 extract（唯一放行态）
  const d1 = temp(t, 'lm-gate-t2-absent-');
  {
    const { state, r } = verdict(d1);
    assert.equal(state.present, false);
    assert.deepEqual(r, { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' });
  }
  // ② 损坏（非合法 JSON）→ fail-closed
  const d2 = temp(t, 'lm-gate-t2-corrupt-');
  fs.writeFileSync(path.join(d2, 'settings.json'), '{"version":1,"allowRemote":true');
  {
    const { state, r } = verdict(d2);
    assert.equal(state.settings.allowRemote, false);
    assert.equal(r.allowed, false, '损坏态 YAML 不得放行');
    assert.equal(mergeConfig(yaml, state).allowRemote, false, '损坏态 mergeConfig 强制收回');
  }
  // ③ 读取失败（权限）→ degraded fail-closed
  if (process.getuid?.() !== 0) {
    const d3 = temp(t, 'lm-gate-t2-eacces-');
    fs.writeFileSync(path.join(d3, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true }));
    fs.chmodSync(path.join(d3, 'settings.json'), 0o000);
    const { state, r } = verdict(d3);
    assert.equal(state.degraded, true);
    assert.equal(r.allowed, false, '读取失败态 YAML 不得放行（旧版 fail-open 实锤分支）');
  } else { t.skip('root 下无法构造 EACCES'); }
  // ④ 未知版本（version:99）→ 按损坏 fail-closed
  const d4 = temp(t, 'lm-gate-t2-v99-');
  fs.writeFileSync(path.join(d4, 'settings.json'), JSON.stringify({ version: 99, allowRemote: true }));
  {
    const { state, r } = verdict(d4);
    assert.match(state.error, /版本/);
    assert.equal(r.allowed, false, '未知版本态 YAML 不得放行');
  }
  // ⑤ 迁移冲突（未来 schema 版本 version:2 携带授权字段）→ fail-closed 不静默迁移
  const d5 = temp(t, 'lm-gate-t2-v2-');
  fs.writeFileSync(path.join(d5, 'settings.json'), JSON.stringify({ version: 2, allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } }));
  {
    const { state, r } = verdict(d5);
    assert.match(state.error, /版本/);
    assert.equal(r.allowed, false, '迁移冲突态（未来版本）不得放行');
    assert.equal(mergeConfig(yaml, state).remoteAuthorizations, undefined, '未来版本字段不得被静默采纳');
  }
});

test('T2c 并发配置更新（两个写者交错）：文件始终完整合法，终态为某次完整写入', async (t) => {
  const { readSettings, SETTINGS_VERSION } = await settings();
  withGlobalRemote(t);
  const dir = temp(t, 'lm-gate-t2c-');
  const settingsUrl = new URL('../plugin/lib/settings.mjs', import.meta.url);
  const childSrc = `
    const { saveSettings } = await import(${JSON.stringify(settingsUrl.href)});
    for (let i = 0; i < 12; i++) {
      const r = saveSettings(${JSON.stringify(dir)}, { allowRemote: true, projectMemory: true });
      if (!r.ok) { console.error('child save failed: ' + JSON.stringify(r)); process.exit(1); }
      await new Promise((r2) => setTimeout(r2, 4));
    }
    console.log('child-done');
  `;
  const child = spawn(process.execPath, ['-e', childSrc], { stdio: ['ignore', 'pipe', 'pipe'] });
  let childErr = '';
  child.stderr.on('data', (c) => { childErr += c; });
  // 主进程交错写 12 次（授权关闭态）
  for (let i = 0; i < 12; i++) {
    const { saveSettings } = await settings();
    const r = saveSettings(dir, { allowRemote: false, confirmedOutcomes: true });
    assert.equal(r.ok, true, `主进程写失败：${JSON.stringify(r)}`);
    // 交错期间任意时刻读取都必须是完整合法状态（无撕裂）
    const mid = readSettings(dir);
    assert.equal(mid.error, null, `交错读取出现撕裂：${mid.error}`);
    assert.equal(mid.settings.version, SETTINGS_VERSION);
    await new Promise((r2) => setTimeout(r2, 4));
  }
  await new Promise((r) => { child.once('exit', r); setTimeout(r, 20000); });
  assert.equal(childErr, '', `子进程写失败：${childErr}`);
  const fin = readSettings(dir);
  assert.equal(fin.error, null, '并发后文件必须完整可读');
  assert.equal(fin.settings.version, SETTINGS_VERSION);
  // 快照一致性：allowRemote 与 grantedBy 必须对齐（true 必有来源；false 必无标记）
  if (fin.settings.allowRemote === true) assert.ok(['user-settings', 'legacy-settings', 'explicit-config'].includes(fin.grantedBy), 'true 必带来源');
  else assert.equal('grantedBy' in fin.settings, false, 'false 必无来源标记');
});

// ---------- T3 (P1-02)：旧授权迁移 grantedBy 落盘 ----------

test('T3a 迁移落盘三属性：原子写（tmp+rename）、幂等（重复读零副作用）、可审计（事件恰一次）', async (t) => {
  const { migrateLegacyGrant, settingsPath, readSettings } = await settings();
  const dir = temp(t, 'lm-gate-t3a-');
  fs.writeFileSync(settingsPath(dir), JSON.stringify({ version: 1, allowRemote: true })); // v0.19.8 旧文件形态
  const events = [];
  const r1 = migrateLegacyGrant(dir, (op, data) => events.push({ op, data }));
  assert.deepEqual(r1, { migrated: true });
  const parsed = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8'));
  assert.equal(parsed.grantedBy, 'legacy-settings');
  assert.ok(typeof parsed.migratedAt === 'string' && !Number.isNaN(Date.parse(parsed.migratedAt)), '迁移时间落盘');
  assert.equal(readSettings(dir).grantedBy, 'legacy-settings');
  assert.deepEqual(events, [{ op: 'remote_policy_migrated', data: { grantedBy: 'legacy-settings', path: 'settings.json' } }]);
  // 原子性证据：无 .tmp 残留
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  // 幂等：重复调用零写盘、零事件
  const before = fs.readFileSync(settingsPath(dir), 'utf8');
  const mtime = fs.statSync(settingsPath(dir)).mtimeMs;
  const r2 = migrateLegacyGrant(dir, () => events.push({ op: 'duplicate' }));
  assert.deepEqual(r2, { migrated: false, reason: 'already-tagged' });
  assert.equal(fs.readFileSync(settingsPath(dir), 'utf8'), before, '已标记文件不被重写');
  assert.equal(fs.statSync(settingsPath(dir)).mtimeMs, mtime, 'mtime 不变（零写盘）');
  assert.equal(events.length, 1, '重复读不重复迁移副作用（无第二条审计）');
});

test('T3b 不得洗白默认生成值：false/无授权/损坏/未知版本一律不迁移', async (t) => {
  const { migrateLegacyGrant, settingsPath } = await settings();
  const cases = [
    ['explicit-false', JSON.stringify({ version: 1, allowRemote: false })],
    ['default-generated', JSON.stringify({ version: 1 })], // 设置页默认保存（全 false）——默认值不构成历史授权
    ['corrupt', '{"version":1,"allowRemote":true'],
    ['unknown-version', JSON.stringify({ version: 99, allowRemote: true })],
    ['no-version', JSON.stringify({ allowRemote: true })],
  ];
  for (const [name, body] of cases) {
    const dir = temp(t, `lm-gate-t3b-${name}-`);
    fs.writeFileSync(settingsPath(dir), body);
    const events = [];
    const r = migrateLegacyGrant(dir, (op) => events.push(op));
    assert.equal(r.migrated, false, `${name} 不得迁移`);
    assert.equal(events.length, 0, `${name} 不得产生审计事件`);
    if (name !== 'corrupt' && name !== 'unknown-version' && name !== 'no-version') {
      const parsed = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8'));
      assert.equal('grantedBy' in parsed, false, `${name} 不得写入 grantedBy`);
    }
  }
});

test('T3c server 启动迁移（行为级）：审计流恰一条 remote_policy_migrated，二次启动幂等', async (t) => {
  const dir = temp(t, 'lm-gate-t3c-');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true }));
  const log = path.join(dir, 'log.jsonl');
  await runServer(dir, { LM_REMOTE_DISABLED: '1', LM_EMBED: '0' }, 6000, (text) => text.includes('remote_policy_migrated'));
  const first = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"op":"remote_policy_migrated"'));
  assert.equal(first.length, 1, `迁移审计恰一条，实际 ${first.length}`);
  await runServer(dir, { LM_REMOTE_DISABLED: '1', LM_EMBED: '0' }, 3000, (text, waited) => waited >= 3000);
  const second = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"op":"remote_policy_migrated"'));
  assert.equal(second.length, 1, '二次启动幂等：不得重复迁移审计');
});

// ---------- T4 (P1-03)：凭据与环境隔离证据 ----------

test('T4a 进程级 env 白名单：构造产物 spawn 实进程，敏感变量在子进程不可达', async (t) => {
  const { childEnv } = await childEnvMod();
  const KEY = (await import('node:crypto')).randomBytes(32).toString('hex'); // 合成随机凭据
  const dir = temp(t, 'lm-gate-t4a-');
  const constructed = childEnv(
    { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DEEPSEEK_API_KEY: KEY, HOME: '/Users/someone', DSH_HOME: '/Users/someone/.dsh', LM_MEMORY_DIR: dir, LANG: 'zh_CN', SHELL: '/bin/zsh' },
    { allowRemote: false, set: { LM_MEMORY_DIR: dir } },
  );
  const childSrc = 'console.log(JSON.stringify({ env: process.env, homedir: (await import("node:os")).homedir() }));';
  const out = await new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, ['-e', childSrc], { env: constructed });
    let buf = '';
    ch.stdout.on('data', (c) => { buf += c; });
    ch.on('exit', () => resolve(buf));
    ch.on('error', reject);
  });
  const observed = JSON.parse(out.trim().split('\n').pop());
  assert.equal(observed.env.DEEPSEEK_API_KEY, undefined, '白名单外凭据变量在子进程不可达');
  assert.equal(observed.env.HOME, undefined, 'HOME 不随构造 env 进入子进程');
  assert.equal(observed.env.DSH_HOME, undefined, 'DSH_HOME 剥离（终审 #10）');
  assert.equal(observed.env.SHELL, undefined);
  assert.equal(observed.env.LANG, undefined);
  assert.equal(observed.env.LM_REMOTE_DISABLED, '1', '未授权 → 子进程被显式禁远');
  assert.equal(observed.env.LM_MEMORY_DIR, dir);
  // HOME 剥离后 os.homedir() 的回退值：macOS 经 getpwuid 仍解析真实用户目录（事实记录，
  // 「HOME 剥离 ≠ OS 文件访问隔离」——OS 层隔离必须由沙箱/netns 强制层提供，见 04 矩阵/威胁模型修正）。
  assert.ok(path.isAbsolute(observed.homedir), 'homedir 回退值是绝对路径（实测记录）');
});

test('T4b keyEnv 解析范围与凭据-端点绑定（provider→baseURL→apiKeyEnv 一一对应）', async (t) => {
  const { PROVIDER_MAP, resolveJobKeyEnv } = await import('../server/llm-providers.mjs');
  assert.equal(resolveJobKeyEnv({ llm: { apiKeyEnv: 'LM_T4B_KEY' } }), 'LM_T4B_KEY', '显式 apiKeyEnv 优先');
  assert.equal(resolveJobKeyEnv({ sessionModel: { provider: 'deepseek-official' } }), 'DEEPSEEK_API_KEY');
  assert.equal(resolveJobKeyEnv({ sessionModel: { provider: 'agnes' } }), 'AGNES_API_KEY');
  assert.equal(resolveJobKeyEnv({ sessionModel: { provider: 'no-such' } }), 'ZAI_CODING_CN_API_KEY', '不可映射 provider 回退默认（不猜）');
  assert.equal(resolveJobKeyEnv({}), 'ZAI_CODING_CN_API_KEY');
  for (const [provider, v] of Object.entries(PROVIDER_MAP)) {
    assert.match(v.baseURL, /^https:\/\//, `${provider} 端点必须 https`);
    assert.match(v.apiKeyEnv, /^[A-Z][A-Z0-9_]*$/, `${provider} keyEnv 必须是合法 env 键名`);
  }
  // helper 无 key 不外呼已被 extract-jobs-e2e 6h 行为覆盖；此处补 helper 错误文本不含凭据值的静态证据
  const helperSrc = src('plugin/lib/extract-helper.mjs');
  assert.match(helperSrc, /无 \$\{KEY_ENV\}/, '无 key 错误信息只含变量名，不含值');
  assert.doesNotMatch(helperSrc, /Bearer \$\{KEY\}.*console|console.*Bearer \$\{KEY\}/, '凭据值不得进任何 console 输出');
});

test('T4d 合成随机凭据全值扫描：完整提炼链路后 MEM_DIR 全部落盘字节级零泄漏', async (t) => {
  const { randomBytes } = await import('node:crypto');
  const http = await import('node:http');
  withGlobalRemote(t);
  const KEY_ENV_KEY = `LM_T4D_KEY_${process.pid}`; // 每次运行随机化变量名与值
  const KEY_A = randomBytes(32).toString('hex'); // env 通道合成凭据（64 hex 字符）
  const KEY_B = randomBytes(32).toString('hex'); // credentials.yaml 诱饵凭据（M0-A 起不读）
  const dir = temp(t, 'lm-gate-t4d-');
  const home = temp(t, 'lm-gate-t4d-home-');
  fs.mkdirSync(path.join(home, '.dsh'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, '.dsh', '.credentials.yaml'), `zai_coding_cn_api_key: "${KEY_B}"\n`, { mode: 0o600 });
  // loopback stub：记录 Authorization，返回合法 OpenAI 形态（facts + summary 两次调用）
  let hits = 0; let authSeen = null;
  const stub = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits++; authSeen = req.headers.authorization ?? null;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: body.includes('提炼') ? '[{"kind":"fact","content":"T4D 扫描专用事实条目"}]' : 'T4D 扫描专用摘要' } }] }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const port = stub.address().port;
  // ① 授权态 + job + 派发通知（等价插件 E1b 产物）
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true, grantedBy: 'user-settings' }));
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobName = 's-t4d-2026-11-30T05-00-00-000Z.json';
  fs.writeFileSync(path.join(jobsDir, jobName), JSON.stringify({
    sessionId: 's-t4d', rev: '2026-11-30T05:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['T4D 消息甲：偏好深色主题', 'T4D 消息乙：明天要交阶段报告'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: KEY_ENV_KEY },
  }), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-t4d', rev: '2026-11-30T05:00:00.000Z', jobFile: jobName }) + '\n');
  // ② spawn server：env 白名单形态（HOME=隔离 home 使诱饵 credentials 物理可达但代码不读）+ KEY_A 注入 env
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', HOME: home, DSH_HOME: path.join(home, '.dsh'), [KEY_ENV_KEY]: KEY_A },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  // ③ 链路真实跑通的正证据：helper 回执出现（server 派发 → helper 外呼 stub → 候选入队 → 回执）
  const receipts = path.join(jobsDir, 'receipts');
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (fs.existsSync(receipts) && fs.readdirSync(receipts).some((f) => f.startsWith('s-t4d'))) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  try { child.kill('SIGTERM'); } catch {}
  assert.ok(fs.existsSync(receipts) && fs.readdirSync(receipts).some((f) => f.startsWith('s-t4d')), '提炼链路未真实完成（无回执）——零泄漏断言须以链路跑通为前提');
  assert.ok(hits >= 2, `stub 应收到 facts+summary 两次外呼，实际 ${hits}`);
  assert.equal(authSeen, `Bearer ${KEY_A}`, '合成凭据只应出现在请求头（端点绑定：loopback stub）');
  const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.match(logText, /"op":"extract_done"/, '审计含链路完成事件');
  // ④ 字节级全值扫描：MEM_DIR 递归全部文件（含 memory.db/log.jsonl/job/候选/回执/changes）对两把合成凭据零命中
  const scanNeedle = (root, needle) => {
    const needleBuf = Buffer.from(needle, 'utf8');
    const hitsFound = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          try { if (fs.readFileSync(p).includes(needleBuf)) hitsFound.push(p); } catch {}
        }
      }
    };
    walk(root);
    return hitsFound;
  };
  assert.deepEqual(scanNeedle(dir, KEY_A), [], 'env 通道凭据全值零落盘（不依赖已知密钥格式正则）');
  assert.deepEqual(scanNeedle(dir, KEY_B), [], 'credentials.yaml 诱饵凭据零泄漏（兜底直读已关闭的结构性证据）');
  // ⑤ 前缀扫描（防截断/变形泄漏）：前 16 hex 字符同样零命中
  assert.deepEqual(scanNeedle(dir, KEY_A.slice(0, 16)), [], '凭据前缀同样零泄漏');
});

// ---------- T5 (P1-04)：授权撤销 ----------

test('T5a 撤销真实链路：入队(授权)→撤销→重启 server → 零派发零外发，历史 env 残留不放行', async (t) => {
  const { saveSettings } = await settings();
  const http = await import('node:http');
  const dir = temp(t, 'lm-gate-t5a-');
  let hits = 0;
  const stub = http.createServer((req, res) => { req.resume(); hits++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] })); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const port = stub.address().port;
  // ① 授权态入队（job + 派发通知 + settings 授权）
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true, grantedBy: 'user-settings' }));
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobName = 's-t5a-2026-11-30T06-00-00-000Z.json';
  const jobPath = path.join(jobsDir, jobName);
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-t5a', rev: '2026-11-30T06:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['T5A 消息甲', 'T5A 消息乙'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'LM_T5A_KEY' },
  }), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-t5a', rev: '2026-11-30T06:00:00.000Z', jobFile: jobName }) + '\n');
  // ② 撤销授权（设置页语义：allowRemote → false；grantedBy 清除）
  const revoked = saveSettings(dir, { allowRemote: false });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.settings.allowRemote, false);
  assert.equal('grantedBy' in revoked.settings, false, '撤销必须清除授权来源标记');
  // ③ 重启 Worker/server：env 模拟「shim 未授权注入 + 历史 env 残留」（不得凭历史放行）
  const log = path.join(dir, 'log.jsonl');
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0',
      LM_REMOTE_DISABLED: '1', LM_REMOTE_ALLOWED: '1', LM_REMOTE_PATHS: 'extract,conflictReview' }, // 历史/残留正向凭证全给上
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { if (fs.readFileSync(log, 'utf8').includes('dispatch_blocked_remote_disabled')) break; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  try { child.kill('SIGTERM'); } catch {}
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /"op":"dispatch_blocked_remote_disabled"/, '撤销后派发必须被系统级禁远拦截并留审计');
  assert.equal(hits, 0, `撤销后零外发（stub 收到 ${hits} 次请求）`);
  assert.equal(fs.existsSync(jobPath), true, 'job 保留（授权恢复后可重跑，不静默丢弃）');
  assert.doesNotMatch(text, /"op":"job_dispatched"/, '不得派发');
  assert.doesNotMatch(text, /"op":"extract_done"/, '不得执行提炼');
});

// ---------- T6 (P1-05)：嵌入下载五态 ----------

test('E5d import 失败态独立断言：embed_degraded 审计形态 reason=transformers-unavailable（静态；行为级无法在已装依赖环境构造 import 失败）', async (t) => {
  const serverSrc = src('server/memory-server.mjs');
  assert.match(serverSrc, /op: "embed_degraded", by: "mcp:lm-memory", reason: "transformers-unavailable"/, 'import 失败分支独立审计（与下载阻断分支区分）');
});

test('E5e 缓存不完整：仅 zh 模型缓存（缺 en）+ 禁远 → embed_remote_blocked（不视为「有缓存可继续用」）', async (t) => {
  const node = await pickNodeWithTransformers();
  if (!node) t.skip('依赖完整前提不可满足（无 node 可加载 transformers，见 pickNodeWithTransformers 注释）');
  const dir = temp(t, 'lm-gate-e5e-');
  fs.mkdirSync(path.join(dir, 'models', 'Xenova', 'bge-small-zh-v1.5'), { recursive: true });
  const log = await runServer(dir, { LM_REMOTE_DISABLED: '1' }, 15000, (text) => text.includes('embed_remote_blocked') || text.includes('embed_degraded'), node);
  assert.match(log, /"op":"embed_remote_blocked"/, '单模型缓存不满足 bothCached，禁远时必须降级留痕');
});

test('E5f 缓存污染：模型目录为垃圾字节 + 禁远 → blocked 且缓存内容零改动（禁远路径不写缓存）', async (t) => {
  const node = await pickNodeWithTransformers();
  if (!node) t.skip('依赖完整前提不可满足（无 node 可加载 transformers）');
  const dir = temp(t, 'lm-gate-e5f-');
  for (const model of ['Xenova/bge-small-zh-v1.5', 'Xenova/bge-small-en-v1.5']) {
    const d = path.join(dir, 'models', ...model.split('/'));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'poison.bin'), Buffer.from('garbage-not-a-model'.repeat(64)));
  }
  const dirSnapshot = () => {
    const out = [];
    for (const m of ['Xenova/bge-small-zh-v1.5', 'Xenova/bge-small-en-v1.5']) {
      const d = path.join(dir, 'models', ...m.split('/'));
      for (const f of fs.readdirSync(d)) out.push(m, f, fs.readFileSync(path.join(d, f)).toString('base64').slice(0, 64));
    }
    return JSON.stringify(out);
  };
  const before = dirSnapshot();
  const log = await runServer(dir, { LM_REMOTE_DISABLED: '1' }, 15000, (text) => text.includes('embed_model_failed') || text.includes('embed_remote_blocked') || text.includes('embed_degraded'), node);
  // 缓存判定的真实语义：目录存在即视为「已缓存」（bothCached）→ 不走 embed_remote_blocked 分支；
  // 污染内容在加载期失败 → embed_model_failed / embed_en_model_failed 审计留痕（污染不可静默）。
  assert.match(log, /"op":"embed_(zh|en)?_?model_failed"/, '污染缓存必须加载失败并留审计（不得静默降级）');
  assert.match(log, /allowRemoteModels=false`? and file was not found locally/, 'transformers 明确以 local-only 失败（零网络下载尝试的运行时证据）');
  assert.doesNotMatch(log, /"op":"embed_remote_blocked"/, '目录存在即 bothCached，不产生「无缓存+禁远」审计（分支边界如实断言）');
  assert.equal(dirSnapshot(), before, '禁远+污染路径零缓存写入（垃圾字节不被真实模型替换 = 零下载产物）');
});

test('E5g 真实下载阻断：依赖完整(transformers 可用) + 缓存缺失 + 禁远 → 审计必为 embed_remote_blocked（非 degraded）+ 缓存目录零新增 = 零网络下载尝试合成断言', async (t) => {
  const node = await pickNodeWithTransformers();
  if (!node) t.skip('依赖完整前提不可满足（无 node 可加载 transformers）——零下载产物断言须以依赖完整为前提');
  const dir = temp(t, 'lm-gate-e5g-');
  fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
  assert.deepEqual(fs.readdirSync(path.join(dir, 'models')), [], '「模型缓存缺失」前提');
  const log = await runServer(dir, { LM_REMOTE_DISABLED: '1' }, 20000, (text) => text.includes('embed_remote_blocked') || text.includes('embed_degraded'), node);
  // 严格断言 embed_remote_blocked（非 embed_degraded）＝ transformers import 成功（依赖完整）且降级原因就是「下载被禁」
  assert.match(log, /"op":"embed_remote_blocked"/, '依赖完整时禁远必须走下载阻断分支（留痕）');
  assert.doesNotMatch(log, /"op":"embed_degraded"/, '依赖完整环境下不得出现 import 失败降级');
  // 零下载产物：若发生真实 HF 下载，models/ 下必然出现模型文件落盘
  assert.deepEqual(fs.readdirSync(path.join(dir, 'models')), [], '零缓存新增 = 零下载产物（allowRemoteModels=false 运行时证据）');
  // 静态链证据：allowRemoteModels 受授权门治理（T1 挂接）
  const serverSrc = src('server/memory-server.mjs');
  const hfBlock = serverSrc.match(/if \(hfEnv\) \{[\s\S]*?\n\}/)[0];
  assert.match(hfBlock, /resolveRuntimePolicy\(MEM_DIR, "embed"\)/, 'embed 下载门挂接分路径授权判定');
  assert.match(hfBlock, /allowRemoteModels = !bothCached && !remoteBlocked/, 'allowRemoteModels=false 静态链');
});

test('T5b 撤销即时生效：同一进程内授权→撤销→判定立即翻转（viewer/server 实时门语义，非仅重启生效）', async (t) => {
  const { resolveRuntimePolicy, saveSettings } = await settings();
  withGlobalRemote(t);
  const dir = temp(t, 'lm-gate-t5b-');
  saveSettings(dir, { remoteAuthorizations: { profile: { enabled: true } } });
  assert.equal(resolveRuntimePolicy(dir, 'profile').allowed, true, '授权态放行');
  saveSettings(dir, { remoteAuthorizations: {} }); // 用户撤销全部分路径授权
  assert.equal(resolveRuntimePolicy(dir, 'profile').allowed, false, '撤销后同一进程实时门立即关闭');
  saveSettings(dir, { allowRemote: true });
  assert.equal(resolveRuntimePolicy(dir, 'extract').allowed, true, 'extract 授权照常');
  saveSettings(dir, { allowRemote: false });
  assert.equal(resolveRuntimePolicy(dir, 'extract').allowed, false, 'extract 撤销同样即时生效');
});
