// M0-A 红灯→绿灯：配置失败面 × 网络出口矩阵（design-material §3/§8，ADR-0001）。
// 断言全部 fail-closed；本文件零真实网络：行为测试只触本地文件/本地子进程/审计流，
// 外发出口（E1-E5）用静态断言 + 降级审计留痕验证（viewer 外呼 URL 硬编码外网，不可行为测试）。
// 全部 import 用动态形式：新模块/新导出在旧代码上逐条红灯（而非整文件加载失败）。
// 绑定：分支 m0-a，R2 一审整改批（基线 f35984b；本文件随整改 commit e43f0bc 入库，最终 hash 见 git log -- tests/remote-gate.test.mjs）。
// 绑定：分支 m0-a，R3 二审整改批（基线 83f3a6a；M1-M11 强制验收矩阵随整改 commit 37b957a 入库，最终 hash 见 git log -- tests/remote-gate.test.mjs）。
// 绑定：分支 m0-a，R4 三审整改批（基线 6c21566；M1/M2 事实源化 + M10 绑定新签名随整改 commit 5c0979c 入库，最终 hash 见 git log -- tests/remote-gate.test.mjs）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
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
      type: 'user/message', seq: i, time: `2026-11-30T0${i}:10:00Z`,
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
  let sessionCookie = ''; // SEC-PORT-01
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
  // SEC-PORT-01：建立会话（0600 凭证文件 → ?s= → Set-Cookie）
  sessionCookie = '';
  {
    let sess = null;
    const dSess = Date.now() + 5000;
    while (Date.now() < dSess && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await new Promise((r) => setTimeout(r, 150)); }
    if (sess?.token) {
      const boot = await fetch(`http://127.0.0.1:${port}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
      sessionCookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  }
  const profile = await (await fetch(`http://127.0.0.1:${port}/api/profile/refresh`, { method: 'POST', headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json();
  assert.equal(profile.summary, '', 'profile 未授权：显式触发也必须降级为空画像（触发≠授权，T1 六条第 6 条）');
  const conflicts = await (await fetch(`http://127.0.0.1:${port}/api/conflicts`, { headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json();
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
  // B-B（P1-1）：回执文件名 = base64url(jobKey)-eN——不以可读 sid 开头，出现判定改内容校验
  const receiptForT4d = () => {
    if (!fs.existsSync(receipts)) return false;
    return fs.readdirSync(receipts).some((f) => {
      try { const j = JSON.parse(fs.readFileSync(path.join(receipts, f), 'utf8')); return j.sessionId === 's-t4d' && j.revision === '2026-11-30T05:00:00.000Z'; } catch { return false; }
    });
  };
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) { if (receiptForT4d()) break; await new Promise((r) => setTimeout(r, 150)); }
  try { child.kill('SIGTERM'); } catch {}
  assert.ok(receiptForT4d(), '提炼链路未真实完成（无回执）——零泄漏断言须以链路跑通为前提');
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

// ==================== M0-A R3 二审整改（M1-M11）：强制验收矩阵 ====================
// 语义红线：历史 env（LM_REMOTE_PATHS 残留）绝不覆盖当前撤销；配置异常 fail-closed；撤销真相源=当前配置。
// 红线遵守：本块测试一律不加 LM_REMOTE_DISABLED 掩盖具体路径授权缺陷——结果由分路径语义本身驱动；
// 外发目标全部 127.0.0.1 loopback stub，凭据全部合成随机值。

// ---------- M1（P0-01）：当前拒绝 + 历史路径允许 → 拒绝 ----------

test('M1 当前拒绝 + 历史 env 授权清单在场 → 拒绝（历史 env 不复活撤销）', async (t) => {
  const { saveSettings, resolveRuntimePolicy } = await settings();
  withGlobalRemote(t);
  const stale = { LM_REMOTE_PATHS: 'extract,profile,conflictReview' }; // 撤销之前由插件注入的历史清单残留
  // ① 显式撤销（分路径全部 enabled:false，无任何全局禁远标记参与——纯分路径语义驱动）
  const dir = temp(t, 'lm-gate-m1-');
  const s = saveSettings(dir, { allowRemote: false, remoteAuthorizations: Object.fromEntries(['extract', 'profile', 'conflictReview'].map((p) => [p, { enabled: false }])) });
  assert.equal(s.ok, true, JSON.stringify(s.fields || s));
  for (const p of ['extract', 'profile', 'conflictReview']) {
    const r = resolveRuntimePolicy(dir, p, stale);
    assert.equal(r.allowed, false, `已撤销配置下历史 env 不得复活 ${p}`);
    assert.equal(r.grantedBy, null);
  }
  // ② settings 在场但未声明分路径 → allowRemote 由 settings 接管，历史 allowRemote 快照同样不穿透
  const dir2 = temp(t, 'lm-gate-m1b-');
  saveSettings(dir2, { allowRemote: false });
  assert.equal(resolveRuntimePolicy(dir2, 'extract', stale).allowed, false, 'settings 在场接管 allowRemote：历史快照不放行');
  // ③ M0-A-R4 (P0-01)：env 快照授权能力已废除 —— settings 正常不存在时历史清单同样不放行（授权必经实时事实源）
  const dirAbsent = temp(t, 'lm-gate-m1c-');
  assert.equal(resolveRuntimePolicy(dirAbsent, 'extract', stale).allowed, false, 'env 快照已废除：settings 不存在时历史清单不放行');
  assert.equal(resolveRuntimePolicy(dirAbsent, 'extract', {}).allowed, false, '无事实源无授权（默认禁止对照）');
});

// ---------- M2：当前分路径拒绝 + YAML 允许 → 按 YAML 但仅限该路径 ----------
// M0-A-R4：载体从 env 快照改为实时事实源 remote-policy.json（插件 apply 实时写入）。
// 外审 R4 要求：未声明与明确拒绝必须独立测试。

test('M2 settings 分路径拒绝态 + YAML 显式授权（事实源）→ 按 YAML 放行且仅限该路径', async (t) => {
  const { saveSettings, resolveRuntimePolicy, writeConfigSource } = await settings();
  withGlobalRemote(t);
  const dir = temp(t, 'lm-gate-m2-');
  saveSettings(dir, { allowRemote: false }); // 在场、合法、未声明 remoteAuthorizations → 分路径拒绝态
  writeConfigSource(dir, { remoteAuthorizations: { conflictReview: { enabled: true } } }); // YAML 显式授权（apply 实时写入）
  assert.deepEqual(resolveRuntimePolicy(dir, 'conflictReview', {}),
    { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }, 'YAML 授权按路径生效');
  assert.equal(resolveRuntimePolicy(dir, 'extract', {}).allowed, false, 'settings 接管 allowRemote：YAML allowRemote 不穿透');
  assert.equal(resolveRuntimePolicy(dir, 'profile', {}).allowed, false, 'YAML 未列路径不牵连');
  assert.equal(resolveRuntimePolicy(dir, 'embed', {}).allowed, false);
  assert.equal(resolveRuntimePolicy(dir, 'dream', {}).allowed, false);
  // settings 显式声明 remoteAuthorizations（空对象=显式接管）→ YAML 通道彻底失效（声明即接管）
  saveSettings(dir, { remoteAuthorizations: {} });
  assert.equal(resolveRuntimePolicy(dir, 'conflictReview', {}).allowed, false, '分路径显式接管后 YAML 失效');
  // 外审 R4（独立断言）：settings 显式 enabled:false = 明确拒绝，压倒 YAML 同路径允许（≠未声明沿用）
  saveSettings(dir, { remoteAuthorizations: { profile: { enabled: false } } });
  writeConfigSource(dir, { remoteAuthorizations: { profile: { enabled: true }, conflictReview: { enabled: true } } });
  assert.equal(resolveRuntimePolicy(dir, 'profile', {}).allowed, false, 'settings 明确拒绝压倒 YAML 允许（独立于未声明沿用）');
  assert.equal(resolveRuntimePolicy(dir, 'conflictReview', {}).allowed, false, 'settings 显式接管（非空声明）为块级接管：全部路径由 settings 裁决');
  // 对照（resolveRemotePolicy 层防御）：绕过接管合并直接传原始 YAML config 时，state 明确拒绝同样压倒 config 允许
  const { resolveRemotePolicy, readSettings } = await settings();
  assert.equal(resolveRemotePolicy({ remoteAuthorizations: { profile: { enabled: true } } }, readSettings(dir), 'profile').allowed, false,
    '判定入口层：state 明确拒绝优先于 config 允许（防接管语义被绕过）');
});

// ---------- M3（P0-02）：任意配置异常 + 历史路径允许 → 拒绝 ----------

test('M3 配置异常（损坏/未知版本/字段无效/读取失败）+ 历史 env → 全拒，不回退历史正向授权', async (t) => {
  const { readSettings, resolveRuntimePolicy, mergeConfig } = await settings();
  withGlobalRemote(t);
  const stale = { LM_REMOTE_PATHS: 'extract,embed,conflictReview' };
  const anomalies = [
    ['invalid-json', '{"version":1,"allowRemote":true'],
    ['unknown-version', JSON.stringify({ version: 99, allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } })],
    ['invalid-field', JSON.stringify({ version: 1, allowRemote: true, remoteAuthorizations: 'nope' })],
  ];
  for (const [name, body] of anomalies) {
    const dir = temp(t, `lm-gate-m3-${name}-`);
    fs.writeFileSync(path.join(dir, 'settings.json'), body);
    const state = readSettings(dir);
    assert.equal(state.degraded, true, `${name} 必须 degraded（fail-closed）`);
    for (const p of ['extract', 'embed', 'conflictReview'])
      assert.equal(resolveRuntimePolicy(dir, p, stale).allowed, false, `${name} 下历史 env 不得放行 ${p}`);
  }
  // 读取失败（EACCES）同态拒绝
  if (process.getuid?.() !== 0) {
    const dir = temp(t, 'lm-gate-m3-eacces-');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true }));
    fs.chmodSync(path.join(dir, 'settings.json'), 0o000);
    assert.equal(readSettings(dir).degraded, true);
    assert.equal(resolveRuntimePolicy(dir, 'extract', stale).allowed, false, '读取失败态历史 env 不得放行');
  } else t.skip('root 下无法构造 EACCES');
  // 配置异常不得翻转模式开关：settings 缺损时 projectMemory 不错误退回 legacy 全局模式（YAML 声明保留）
  const dirMode = temp(t, 'lm-gate-m3-mode-');
  fs.writeFileSync(path.join(dirMode, 'settings.json'), '{"version":1,"projectMemory":true');
  const merged = mergeConfig({ projectMemory: true, allowRemote: true, remoteAuthorizations: { extract: { enabled: true } } }, readSettings(dirMode));
  assert.equal(merged.projectMemory, true, '异常态模式开关沿用 YAML 声明（写入不静默换库）');
  assert.equal(merged.allowRemote, false, '远程开关 fail-closed');
  assert.equal(merged.remoteAuthorizations, undefined, '分路径授权一并收回');
});

// ---------- M4（P0-03）：迁移读取后并发撤销 → 撤销胜（配置事务） ----------

test('M4 迁移×撤销并发 → 撤销胜：文件锁互斥 + rename 边界序列化 + 并发循环终态 + 旧 tmp 清扫', async (t) => {
  const { migrateLegacyGrant, saveSettings, readSettings, settingsPath } = await settings();
  const { spawnSync } = await import('node:child_process');
  const settingsUrl = new URL('../plugin/lib/settings.mjs', import.meta.url);
  // (a) 互斥证明：手动持有配置锁 → 迁移/保存均被序列化拒绝（锁忙、零写盘）；释放后迁移正常
  {
    const dir = temp(t, 'lm-gate-m4a-');
    fs.writeFileSync(settingsPath(dir), JSON.stringify({ version: 1, allowRemote: true }));
    const { DatabaseSync } = await import('node:sqlite');
    const lock = new DatabaseSync(path.join(dir, '.queue-lock.sqlite'));
    lock.exec('PRAGMA busy_timeout=200');
    lock.exec('CREATE TABLE IF NOT EXISTS guard (id INTEGER PRIMARY KEY)');
    lock.exec('BEGIN IMMEDIATE');
    const before = fs.readFileSync(settingsPath(dir), 'utf8');
    assert.deepEqual(migrateLegacyGrant(dir, () => {}), { migrated: false, reason: 'lock-busy' }, '迁移必须在配置事务临界区内（持锁即被序列化拒绝）');
    assert.equal(saveSettings(dir, { allowRemote: false }).ok, false, '撤销保存同样被序列化拒绝（不交错）');
    assert.equal(fs.readFileSync(settingsPath(dir), 'utf8'), before, '持锁期间零写盘');
    lock.exec('ROLLBACK'); lock.close();
    assert.deepEqual(migrateLegacyGrant(dir, () => {}), { migrated: true }, '锁释放后迁移正常完成');
    assert.equal(readSettings(dir).grantedBy, 'legacy-settings');
  }
  // (b) 确定性交错：rename 边界由另一独立进程执行撤销（saveSettings）→ 被事务序列化拒绝 → 撤销重试落盘 → 撤销胜
  {
    const dir = temp(t, 'lm-gate-m4b-');
    fs.writeFileSync(settingsPath(dir), JSON.stringify({ version: 1, allowRemote: true }));
    const childSrc = `const { saveSettings } = await import(${JSON.stringify(settingsUrl.href)});
      console.log(JSON.stringify(saveSettings(${JSON.stringify(dir)}, { allowRemote: false })));`;
    const origRename = fs.renameSync;
    let childOut = '';
    fs.renameSync = (a, b) => {
      if (String(b) === settingsPath(dir) && !childOut) {
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', childSrc], { encoding: 'utf8', timeout: 15000 });
        childOut = (r.stdout ?? '').trim().split('\n').pop() ?? '{}';
      }
      return origRename(a, b);
    };
    const mig = migrateLegacyGrant(dir, () => {});
    fs.renameSync = origRename;
    const childResult = JSON.parse(childOut || '{}');
    assert.equal(childResult.ok, false, 'rename 边界的并发撤销必须被配置事务序列化拒绝（旧代码在此窗口内联完成并被迁移覆盖）');
    assert.match(String(childResult.error), /配置事务失败/);
    assert.equal(mig.migrated, true);
    const retry = saveSettings(dir, { allowRemote: false }); // 设置页语义：序列化拒绝后重试落盘（撤销事件最终生效）
    assert.equal(retry.ok, true);
    const fin = JSON.parse(fs.readFileSync(settingsPath(dir), 'utf8'));
    assert.equal(fin.allowRemote, false, '撤销胜：迁移不得复活已撤销授权');
    assert.equal('grantedBy' in fin, false, '撤销态不得残留 legacy 标记');
    assert.equal(Number.isSafeInteger(fin.revision), true, 'revision 单调落盘（乐观并发检查锚点）');
  }
  // (c) 真并发循环：迁移×15（子进程）× 撤销×15（本进程）→ 终态必为撤销（撤销永不丢失）
  {
    const dir = temp(t, 'lm-gate-m4c-');
    fs.writeFileSync(settingsPath(dir), JSON.stringify({ version: 1, allowRemote: true }));
    const childSrc = `const { migrateLegacyGrant } = await import(${JSON.stringify(settingsUrl.href)});
      const reasons = {};
      for (let i = 0; i < 15; i++) { const r = migrateLegacyGrant(${JSON.stringify(dir)}, () => {}); reasons[r.reason ?? 'migrated'] = (reasons[r.reason ?? 'migrated'] ?? 0) + 1; }
      console.log(JSON.stringify(reasons));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSrc], { stdio: ['ignore', 'pipe', 'pipe'] });
    let childErr = '';
    child.stderr.on('data', (c) => { childErr += c; });
    const childDone = new Promise((r) => child.once('exit', r)); // spawn 后立即挂 exit 监听（子进程 ~50ms 即可跑完，晚挂会错过 exit 事件）
    const loopStart = Date.now();
    for (let i = 0; i < 15; i++) {
      const r = saveSettings(dir, { allowRemote: false });
      assert.equal(r.ok, true, `并发撤销写失败：${JSON.stringify(r)}`);
      await new Promise((r2) => setTimeout(r2, 3));
    }
    await Promise.race([childDone, new Promise((r) => setTimeout(r, 30000))]);
    const fin = readSettings(dir);
    assert.equal(fin.error, null, '并发后文件完整合法');
    assert.equal(fin.settings.allowRemote, false, '终态必为撤销（迁移永不复活已撤销授权）');
    assert.equal('grantedBy' in fin.settings, false);
  }
  // (d) 旧 tmp 残留：陈旧 tmp 在事务内被清扫；活跃写者的新鲜 tmp 不受影响
  {
    const dir = temp(t, 'lm-gate-m4d-');
    fs.writeFileSync(settingsPath(dir), JSON.stringify({ version: 1, allowRemote: false }));
    const stale = path.join(dir, 'settings.json.424242.stale.tmp');
    fs.writeFileSync(stale, JSON.stringify({ version: 1, allowRemote: true })); // 伪装「撤销前的旧授权」残留
    const oldT = new Date(Date.now() - 120_000);
    fs.utimesSync(stale, oldT, oldT);
    const live = path.join(dir, 'settings.json.424243.live.tmp');
    fs.writeFileSync(live, '{}'); // 模拟另一写者正在写（新鲜 mtime）
    assert.equal(saveSettings(dir, { allowRemote: false }).ok, true);
    assert.equal(fs.existsSync(stale), false, '陈旧 tmp（>60s）被清扫（不复活为最新写入）');
    assert.equal(fs.existsSync(live), true, '活跃 tmp 不被误扫');
  }
});

// ---------- M5：Worker 启动后撤销 → 不外发（派发前实时复核；历史 env 残留在场也不派发） ----------

test('M5 撤销后启动 worker：历史 env 残留在场也不派发不外发（纯分路径语义，无禁远标记）', async (t) => {
  const { saveSettings } = await settings();
  const http = await import('node:http');
  withGlobalRemote(t);
  const dir = temp(t, 'lm-gate-m5-');
  let hits = 0;
  const stub = http.createServer((req, res) => { req.resume(); hits++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] })); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const port = stub.address().port;
  // ① 授权态产物：job + 派发通知（Worker 领取前已在队列）
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobName = 's-m5-2026-11-30T07-00-00-000Z.json';
  const jobPath = path.join(jobsDir, jobName);
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-m5', rev: '2026-11-30T07:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['M5 消息甲：偏好深色主题', 'M5 消息乙：明天交报告'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'LM_M5_KEY' },
  }), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-m5', rev: '2026-11-30T07:00:00.000Z', jobFile: jobName }) + '\n');
  // ② Worker 启动前撤销（设置页语义；不加 LM_REMOTE_DISABLED——由分路径语义驱动结果）
  const revoked = saveSettings(dir, { allowRemote: false });
  assert.equal(revoked.ok, true);
  // ③ 启动 worker（server）：env 只带撤销前残留的历史正向凭证
  const log = path.join(dir, 'log.jsonl');
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_PATHS: 'extract,conflictReview' },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { if (fs.readFileSync(log, 'utf8').includes('dispatch_blocked_unauthorized')) break; } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  try { child.kill('SIGTERM'); } catch {}
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /"op":"dispatch_blocked_unauthorized"/, '派发前实时复核被撤销态拦截并留审计');
  assert.equal(hits, 0, `撤销后零外发（stub 收到 ${hits} 次）`);
  assert.equal(fs.existsSync(jobPath), true, 'job 保留（授权恢复后可重跑）');
  assert.doesNotMatch(text, /"op":"job_dispatched"/, '不得派发');
  assert.doesNotMatch(text, /"op":"extract_done"/, '不得执行提炼');
});

// ---------- M6：第一次 fetch 失败后撤销 → 重试被拒（helper 每次外呼前重验授权） ----------

// II-P3 TD-P2-01 生产前提补齐：helper 消费前协议权威检查需要库在场（生产环境 server 必建）——
// 测试环境短启动一次 server（建表/迁移）后即杀（R1f bootstrap 同款形态）。
function bootstrapDbSync(dir) {
  spawnSync(process.execPath, [SERVER], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, input: '', timeout: 30000, killSignal: 'SIGTERM' });
}

test('M6 helper 首呼失败 + 同刻撤销 → 重试在出口处被拒（零重试外呼，job 保留）', async (t) => {
  const { saveSettings } = await settings();
  const http = await import('node:http');
  withGlobalRemote(t);
  const dir = temp(t, 'lm-gate-m6-');
  bootstrapDbSync(dir); // TD-P2-01 生产前提：权威库在场（unknown 判定的合法环境）
  let hits = 0;
  const stub = http.createServer((req, res) => {
    req.resume(); hits++;
    if (hits === 1) { // 第一次外呼失败，且此刻另一写者经配置事务落盘撤销（合法 saveSettings 通道）
      res.writeHead(500); res.end('m6-first-fail');
      const r = saveSettings(dir, { allowRemote: false });
      assert.equal(r.ok, true, '并发撤销写失败');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '[{"kind":"fact","content":"M6 不应到达的第二次外呼"}]' } }] }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const port = stub.address().port;
  // 授权态（分路径语义：allowRemote:true；helper env 无 LM_REMOTE_DISABLED——红线遵守）
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, allowRemote: true, grantedBy: 'user-settings' }));
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-m6-2026-11-30T08-00-00-000Z.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-m6', rev: '2026-11-30T08:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['M6 消息甲：偏好深色主题', 'M6 消息乙：下周要交阶段报告'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'LM_M6_KEY' },
  }), { mode: 0o600 });
  const helper = path.join(ROOT, 'plugin', 'lib', 'extract-helper.mjs');
  const exitCode = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [helper, jobPath],
      { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_M6_KEY: 'm6-synthetic-key-not-a-secret' }, stdio: 'ignore' });
    const poll = setInterval(() => { if (ch.exitCode !== null) { clearInterval(poll); resolve(ch.exitCode); } }, 200);
    setTimeout(() => { try { ch.kill('SIGKILL'); } catch {} clearInterval(poll); resolve(null); }, 30000);
  });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.equal(exitCode !== 0, true, `helper 非零退出（任务失败保留重跑），实际 exit=${exitCode}`);
  assert.equal(hits, 1, `重试必须在出口被拒：stub 只应收到首呼 1 次，实际 ${hits}`);
  assert.match(text, /"op":"extract_revoked_mid_run"/, '重试前授权复核拒绝必须留审计');
  assert.match(text, /"op":"extract_llm_failed"/, '失败感知：任务按失败处理（不伪装成功）');
  assert.equal(fs.existsSync(jobPath), true, 'job 保留（授权恢复后可重跑）');
});

// ---------- M7：不同项目库独立授权与撤销；各自 settings 为主设置来源 ----------

test('M7 多库独立授权与撤销：A/B 各自 settings 为真相源，互不牵连', async (t) => {
  const { saveSettings, resolveRuntimePolicy } = await settings();
  withGlobalRemote(t);
  const dirA = temp(t, 'lm-gate-m7-a-');
  const dirB = temp(t, 'lm-gate-m7-b-');
  saveSettings(dirA, { allowRemote: false, remoteAuthorizations: { extract: { enabled: true }, embed: { enabled: true } } });
  saveSettings(dirB, { allowRemote: false, remoteAuthorizations: { embed: { enabled: true } } });
  assert.equal(resolveRuntimePolicy(dirA, 'extract').allowed, true, 'A 库 extract 授权');
  assert.equal(resolveRuntimePolicy(dirA, 'embed').allowed, true);
  assert.equal(resolveRuntimePolicy(dirB, 'extract').allowed, false, 'B 库未授 extract（独立）');
  assert.equal(resolveRuntimePolicy(dirB, 'embed').allowed, true, 'B 库 embed 独立授权');
  // 同一历史 env 残留下两库判定互不牵连（settings 在场 → env 不开启任何路径）
  const stale = { LM_REMOTE_PATHS: 'extract,conflictReview' };
  assert.equal(resolveRuntimePolicy(dirB, 'extract', stale).allowed, false, 'A 的授权清单不泄漏到 B');
  assert.equal(resolveRuntimePolicy(dirA, 'conflictReview', stale).allowed, false, 'settings 在场时 env 不开启未授权路径');
  // 撤销 A → B 不受影响（独立撤销）
  saveSettings(dirA, { allowRemote: false, remoteAuthorizations: {} });
  assert.equal(resolveRuntimePolicy(dirA, 'extract').allowed, false, 'A 撤销生效');
  assert.equal(resolveRuntimePolicy(dirA, 'embed').allowed, false);
  assert.equal(resolveRuntimePolicy(dirB, 'embed').allowed, true, 'B 库授权不受 A 撤销牵连');
});

// ---------- M8：只授 embed 不授 extract → extract 拒（路径独立 + helper 出口拦截） ----------

test('M8 仅授 embed：extract 在判定层与 helper 出口双层拒绝，embed 独立可用', async (t) => {
  const { saveSettings, resolveRuntimePolicy } = await settings();
  const { childEnv } = await childEnvMod();
  const http = await import('node:http');
  withGlobalRemote(t);
  const dir = temp(t, 'lm-gate-m8-');
  bootstrapDbSync(dir); // TD-P2-01 生产前提：权威库在场（unknown 判定的合法环境）
  const s = saveSettings(dir, { allowRemote: false, remoteAuthorizations: { embed: { enabled: true } } });
  assert.equal(s.ok, true, JSON.stringify(s.fields || s));
  assert.equal(resolveRuntimePolicy(dir, 'embed').allowed, true, 'embed 独立授权生效');
  assert.equal(resolveRuntimePolicy(dir, 'extract').allowed, false, 'embed 授权不牵连 extract');
  assert.equal(childEnv({ PATH: '/p' }, { allowRemote: resolveRuntimePolicy(dir, 'extract').allowed, keyEnv: 'LM_M8_KEY' }).LM_REMOTE_DISABLED, '1', 'extract 拒绝 → helper 子进程环境显式禁远');
  // 行为级：直启 helper（无 LM_REMOTE_DISABLED，靠分路径语义拒绝）→ boot 门拦截、零外呼、job 保留
  let hits = 0;
  const stub = http.createServer((req, res) => { req.resume(); hits++; res.setHeader('Content-Type', 'application/json'); res.end('{}'); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const port = stub.address().port;
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-m8-2026-11-30T09-00-00-000Z.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-m8', rev: '2026-11-30T09:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['M8 消息甲', 'M8 消息乙'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'LM_M8_KEY' },
  }), { mode: 0o600 });
  const helper = path.join(ROOT, 'plugin', 'lib', 'extract-helper.mjs');
  const exitCode = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [helper, jobPath],
      { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_M8_KEY: 'm8-synthetic-key' }, stdio: 'ignore' });
    const poll = setInterval(() => { if (ch.exitCode !== null) { clearInterval(poll); resolve(ch.exitCode); } }, 200);
    setTimeout(() => { try { ch.kill('SIGKILL'); } catch {} clearInterval(poll); resolve(null); }, 20000);
  });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.equal(exitCode, 0, '未授权退出码与禁远语义一致（0：job 保留待恢复）');
  assert.equal(hits, 0, `零外呼（stub 收到 ${hits} 次）`);
  assert.match(text, /"op":"extract_blocked_unauthorized"/, 'extract 出口拒绝留审计');
  assert.equal(fs.existsSync(jobPath), true, 'job 保留');
});

// ---------- M9：GET /api/conflicts 已授权状态零外呼（显式 POST 唯一复核入口） ----------

test('M9 conflictReview 已授权：GET /api/conflicts 零外呼零复核；远程复核只走显式 POST', async (t) => {
  const { saveSettings } = await settings();
  withGlobalRemote(t);
  // 静态证据：GET 路由与其数据源函数零模型复核引用；显式 POST 路由与复核函数持有唯一通道
  const viewerSrc = src('server/viewer.mjs');
  const getRoute = viewerSrc.match(/if \(req\.method === "GET" && u\.pathname === "\/api\/conflicts"\) \{[\s\S]*?\n    \}/)[0];
  assert.match(getRoute, /conflictCandidates\(\)/);
  assert.doesNotMatch(getRoute, /llm\(|llmAvailable\(/, 'GET 列表路由不得引用任何模型复核通道');
  const candFn = viewerSrc.match(/function conflictCandidates\(\) \{[\s\S]*?\n\}/)[0];
  assert.doesNotMatch(candFn, /llm\(|llmAvailable\(/, 'GET 数据源函数本身零外呼逻辑');
  const reviewedFn = viewerSrc.match(/async function conflictCandidatesReviewed\(\) \{[\s\S]*?\n\}/)[0];
  assert.match(reviewedFn, /llmAvailable\("conflictReview"\)/, '显式复核函数持有授权门');
  assert.match(reviewedFn, /llm\(/, '显式复核函数持有外呼通道');
  const postRoute = viewerSrc.match(/if \(req\.method === "POST" && u\.pathname === "\/api\/conflicts\/review"\) \{[\s\S]*?\n    \}/)[0];
  assert.match(postRoute, /conflictCandidatesReviewed\(\)/, '显式 POST 是唯一复核路由');
  // 行为级：conflictReview 已授权 + 冲突候选在场 → GET 全部 verdict null（零外呼，外呼 URL 硬编码外网故以结构+留痕证明）
  const dir = temp(t, 'lm-gate-m9-');
  const dbPath = path.join(dir, 'memory.db');
  const { spawnSync } = await import('node:child_process');
  const init = spawnSync(process.execPath, [SERVER], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, input: '', timeout: 30000, killSignal: 'SIGTERM' });
  if (!fs.existsSync(dbPath)) t.skip(`server 初始化失败（exit=${init.status}）`);
  const vec = Buffer.from(new Float32Array([1, 0]).buffer); // 归一化向量 → cos=1 ≥ 0.85 阈值（与 viewer-e2e 同法）
  {
    const { DatabaseSync } = await import('node:sqlite');
    const dbw = new DatabaseSync(dbPath);
    for (const [at, content] of [['2026-11-01T00:00:00Z', '旧方案使用守则与注意事项'], ['2026-11-02T00:00:00Z', '旧方案已废弃，全面改用新方案']])
      dbw.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at, emb) VALUES (1,'fact',?,'','agent','active',?,?,?)").run(content, at, at, vec);
    dbw.close();
  }
  const s = saveSettings(dir, { allowRemote: false, remoteAuthorizations: { conflictReview: { enabled: true } } }); // 已授权（零禁远标记参与）
  assert.equal(s.ok, true);
  const viewerPath = path.join(ROOT, 'server', 'viewer.mjs');
  const port = 24600 + (process.pid % 400); // SEC-PORT-01：独立端口段（避开同文件其它 viewer 端口竞态）
  const vch = spawn(process.execPath, [viewerPath, String(port)],
    { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: 'ignore' });
  t.after(() => { try { process.kill(vch.pid, 'SIGTERM'); } catch {} });
  const deadline = Date.now() + 15000;
  let up = false;
  while (Date.now() < deadline && !up) {
    try { up = (await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(800) })).ok; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  assert.equal(up, true, 'viewer 未按预期启动');
  let sessionCookie2 = ''; // SEC-PORT-01
  {
    let sess = null;
    const dSess = Date.now() + 5000;
    while (Date.now() < dSess && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await new Promise((r) => setTimeout(r, 150)); }
    if (sess?.token) {
      const boot = await fetch(`http://127.0.0.1:${port}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
      sessionCookie2 = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  }  const conflicts = await (await fetch(`http://127.0.0.1:${port}/api/conflicts`, { headers: sessionCookie2 ? { Cookie: sessionCookie2 } : {} })).json();
  assert.ok(conflicts.total >= 1, `候选对未就绪：${JSON.stringify(conflicts)}`);
  assert.equal(conflicts.unreviewed, conflicts.total, '已授权态 GET 仍零复核（全部 verdict 未取）');
  for (const p of conflicts.pairs) assert.equal(p.verdict, null, 'GET 不触发模型复核');
  // 显式 POST 走复核通道：无凭据 → 降级为未复核（凭据与授权双门），但通道被真实走通（审计留痕）
  const manual = await (await fetch(`http://127.0.0.1:${port}/api/conflicts/review`, { method: 'POST', headers: sessionCookie2 ? { Cookie: sessionCookie2 } : {} })).json();
  assert.equal(manual.total, conflicts.total);
  assert.equal(manual.unreviewed, manual.total, '无凭据时不复核（授权门过、凭据门拦）');
  const log = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.match(log, /"op":"conflict_review_manual"/, '显式复核通道留审计（GET 路径不产生该事件）');
});

// ---------- M10：凭据与不匹配端点组合拒绝（凭据-端点绑定） ----------

test('M10 凭据-端点绑定：不匹配组合拒绝；loopback/声明例外明确', async (t) => {
  const { PROVIDER_MAP, resolveJobKeyEnv, resolveEndpointBinding, isLoopbackBaseURL } = await import('../server/llm-providers.mjs');
  // 单元矩阵（M0-A-R4 P1-04：声明以当前可信配置 configLlm 为准；job 内声明不再构成授权）
  const declared = (baseURL, apiKeyEnv) => ({ allowCustomEndpoint: true, baseURL, apiKeyEnv });
  assert.equal(resolveEndpointBinding({ baseURL: PROVIDER_MAP['zai-coding-cn'].baseURL, apiKeyEnv: 'ZAI_CODING_CN_API_KEY' }).ok, true, '可信绑定');
  assert.equal(resolveEndpointBinding({ baseURL: PROVIDER_MAP['zai-coding-cn'].baseURL, apiKeyEnv: 'DEEPSEEK_API_KEY' }).ok, false, '可信端点 + 不匹配凭据 → 拒绝');
  assert.equal(resolveEndpointBinding({ baseURL: 'https://evil.example/v1', apiKeyEnv: 'ZAI_CODING_CN_API_KEY' }).ok, false, 'M10 核心：可信凭据 → 非绑定端点');
  assert.equal(resolveEndpointBinding({ baseURL: 'https://evil.example/v1', apiKeyEnv: 'ZAI_CODING_CN_API_KEY', configLlm: declared('https://evil.example/v1') }).ok, false, '声明也不得把可信凭据导向非绑定端点');
  assert.equal(resolveEndpointBinding({ baseURL: 'http://127.0.0.1:9/v1', apiKeyEnv: 'LM_TEST_KEY' }).binding, 'loopback', 'loopback 测试例外（端点显式出现在 job/env）');
  assert.equal(resolveEndpointBinding({ baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_CUSTOM_KEY', configLlm: declared('https://gw.corp.example/v1', 'LM_CUSTOM_KEY') }).binding, 'declared-custom', '当前可信配置声明的自定义端点 + 自定义凭据');
  assert.equal(resolveEndpointBinding({ baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_CUSTOM_KEY' }).ok, false, '未声明自定义端点拒绝');
  assert.equal(resolveEndpointBinding({ baseURL: 'https://gw.corp.example/v1', apiKeyEnv: 'LM_CUSTOM_KEY', configLlm: { allowCustomEndpoint: true } }).ok, false, 'P1-04：声明 allowCustomEndpoint 但未声明该 baseURL → 拒绝（job 不得自行选端点）');
  assert.equal(resolveEndpointBinding({ baseURL: 'http://gw.corp.example/v1', apiKeyEnv: 'LM_CUSTOM_KEY', configLlm: declared('http://gw.corp.example/v1', 'LM_CUSTOM_KEY') }).ok, false, 'P1-04：非 loopback 自定义端点默认 HTTPS（http 声明拒绝）');
  assert.equal(resolveEndpointBinding({ baseURL: 'not a url', apiKeyEnv: 'LM_X' }).reason, 'endpoint-url-invalid', 'P1-04：标准 URL 解析，非法端点拒绝');
  assert.equal(isLoopbackBaseURL('http://localhost:3000/v1'), true);
  assert.equal(isLoopbackBaseURL('http://[::1]:9/v1'), true);
  assert.equal(isLoopbackBaseURL('https://127.0.0.1.evil.example/v1'), false, 'loopback 前缀域不误判');
  assert.equal(resolveJobKeyEnv({ llm: { apiKeyEnv: 'LM_X' } }), 'LM_X');
  // 行为级：直启 helper（可信凭据 + 非绑定端点）→ 绑定拒绝、零外呼、凭据不附着、job 保留
  const { saveSettings } = await settings();
  const http = await import('node:http');
  const dir = temp(t, 'lm-gate-m10-');
  bootstrapDbSync(dir); // TD-P2-01 生产前提：权威库在场（unknown 判定的合法环境）
  let hits = 0;
  const stub = http.createServer((req, res) => { req.resume(); hits++; res.end('{}'); });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  saveSettings(dir, { allowRemote: true }); // 授权在场：拒绝原因只能是绑定（隔离变量）
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-m10-2026-11-30T10-00-00-000Z.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-m10', rev: '2026-11-30T10:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['M10 消息甲', 'M10 消息乙'],
    llm: { model: 'mock', baseURL: 'https://external-not-trusted.example/v1', apiKeyEnv: 'ZAI_CODING_CN_API_KEY' }, // 不匹配组合
  }), { mode: 0o600 });
  const helper = path.join(ROOT, 'plugin', 'lib', 'extract-helper.mjs');
  const exitCode = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [helper, jobPath],
      { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', ZAI_CODING_CN_API_KEY: 'm10-synthetic-zai-shape-key' }, stdio: 'ignore' });
    const poll = setInterval(() => { if (ch.exitCode !== null) { clearInterval(poll); resolve(ch.exitCode); } }, 200);
    setTimeout(() => { try { ch.kill('SIGKILL'); } catch {} clearInterval(poll); resolve(null); }, 20000);
  });
  const text = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.equal(exitCode !== 0, true, `绑定拒绝必须非零退出，实际 exit=${exitCode}`);
  assert.equal(hits, 0, `零外呼（stub 收到 ${hits} 次；job 指向的域名也不得发起 DNS/请求）`);
  assert.match(text, /"op":"extract_endpoint_binding_rejected"/, '绑定拒绝留审计');
  assert.match(text, /"reason":"credential-endpoint-mismatch"/, '拒绝原因为凭据-端点不匹配');
  assert.equal(fs.existsSync(jobPath), true, 'job 保留');
});

// ---------- M11：已授权正常链路不回归 ----------

test('M11 已授权正常链路：授权 + loopback stub + 合成凭据 → 完整提炼链（候选/回执/审计）', async (t) => {
  const { randomBytes } = await import('node:crypto');
  const { saveSettings } = await settings();
  const http = await import('node:http');
  withGlobalRemote(t);
  const KEY = randomBytes(24).toString('hex'); // 合成凭据
  const dir = temp(t, 'lm-gate-m11-');
  bootstrapDbSync(dir); // TD-P2-01 生产前提：权威库在场（unknown 判定的合法环境）
  let hits = 0; let authSeen = null;
  const stub = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits++; authSeen = req.headers.authorization ?? null;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: body.includes('提炼') ? '[{"kind":"fact","content":"M11 链路回归专用事实条目"}]' : 'M11 链路回归专用摘要' } }] }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const port = stub.address().port;
  const s = saveSettings(dir, { allowRemote: true }); // 分路径语义授权 extract
  assert.equal(s.ok, true);
  assert.equal(s.settings.grantedBy, 'user-settings');
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-m11-2026-11-30T11-00-00-000Z.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    sessionId: 's-m11', rev: '2026-11-30T11:00:00.000Z', date: '2026-11-30', cwd: '',
    texts: ['M11 消息甲：偏好深色主题', 'M11 消息乙：明天要交阶段报告'],
    llm: { model: 'mock', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'LM_M11_KEY' },
  }), { mode: 0o600 });
  const helper = path.join(ROOT, 'plugin', 'lib', 'extract-helper.mjs');
  const exitCode = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [helper, jobPath],
      { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_M11_KEY: KEY }, stdio: 'ignore' });
    const poll = setInterval(() => { if (ch.exitCode !== null) { clearInterval(poll); resolve(ch.exitCode); } }, 200);
    setTimeout(() => { try { ch.kill('SIGKILL'); } catch {} clearInterval(poll); resolve(null); }, 30000);
  });
  assert.equal(exitCode, 0, `已授权链路必须零障碍跑通，实际 exit=${exitCode}`);
  assert.ok(hits >= 2, `stub 应收到 facts+summary 两次外呼，实际 ${hits}`);
  assert.equal(authSeen, `Bearer ${KEY}`, '合成凭据只进请求头（端点绑定：loopback stub）');
  const candidates = fs.readFileSync(path.join(dir, 'pending-memories.jsonl'), 'utf8');
  assert.match(candidates, /M11 链路回归专用事实条目/, '候选入队');
  assert.match(candidates, /M11 链路回归专用摘要/, '摘要候选入队');
  const receipts = path.join(jobsDir, 'receipts');
  const m11Receipt = fs.existsSync(receipts) && fs.readdirSync(receipts).some((f) => {
    try { const j = JSON.parse(fs.readFileSync(path.join(receipts, f), 'utf8')); return j.sessionId === 's-m11'; } catch { return false; }
  });
  assert.ok(m11Receipt, '回执交接（B-B：文件名为 base64url(jobKey)-eN，判定改内容校验）');
  assert.match(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8'), /"op":"extract_done"/, '审计含链路完成事件');
  // B-B：helper 不再自删 job（生命周期收敛 server 侧——settle epoch-CAS 后删）。本场景直启 helper
  // 为 standalone 形态（无账本行），job 保留属预期终态；清理路径由 extract-jobs-e2e 派发链场景覆盖。
  assert.equal(fs.existsSync(jobPath), true, 'B-B 协议：job 保留（清理收敛 server 侧，standalone 无账本语义）');
});
