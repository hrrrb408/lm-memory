import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import apply from '../plugin/lib/index.js';
import { REMOTE_PATHS } from '../plugin/lib/settings.mjs'; // M0-A-R6 (D)：reset 显式全路径关闭断言
// 绑定：分支 m0-a，R5 四审定向整改批（基线 29347ef；P0-03 真实客户端协议用例随整改 commit 3a9b00d 入库）。
// 绑定：分支 m0-a，R6 五审定向收尾批（基线 21f79a9；reset 显式全路径关闭断言随 R6 整改 commit eeb4dfe 入库，最终 hash 见 git log -- tests/settings-route.test.mjs）。

function harness(memoryDir) {
  const routes = new Map();
  let disposed = false;
  const ctx = {
    on() {},
    provide() {},
    inject(names, callback) {
      if (names.includes('connection')) callback({
        connection: { fetch: { register: (value) => { routes.set(value.path, value); return Promise.resolve(() => { disposed = true; }); } } },
        effect: (fn) => fn(),
      });
    },
    effect: (fn) => fn(),
  };
  apply(ctx, { memoryDir, allowRemote: false });
  return { route: routes.get('/api/lm-memory-settings'), disposed: () => disposed };
}

test('the settings page reads and writes switches through the owner-only bridge', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lm-settings-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { route } = harness(dir);
  assert.equal(route.path, '/api/lm-memory-settings');
  assert.deepEqual([...route.methods], ['GET', 'POST']);
  assert.equal(route.requestBody, 'buffered');

  const initial = await (await route.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  assert.equal(initial.settings.projectMemory, false);
  assert.equal(initial.restartRequired, false);
  assert.equal(initial.file, path.join(dir, 'settings.json'));
  // M0-A-R4 (P1-01, I5)：响应携带 revision（单调版本号）
  assert.equal(initial.revision, 0, 'settings 不存在 → revision 0');
  assert.equal(initial.restricted, false);

  // I5：更新必须提交 expectedRevision —— 缺失 → 400
  const noRev = await route.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectMemory: true }),
  }));
  assert.equal(noRev.status, 400);
  assert.match((await noRev.json()).error, /expectedRevision/);

  const saved = await route.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectMemory: true, allowRemote: true, taskRecall: { enabled: true, sessionIds: ['session-abc'] }, expectedRevision: initial.revision }),
  }));
  assert.equal(saved.status, 200);
  const after = await saved.json();
  assert.equal(after.settings.projectMemory, true);
  assert.equal(after.settings.taskRecall.enabled, true);
  assert.equal(after.settings.grantedBy, 'user-settings'); // M0-A: 设置页勾选 = 用户显式授权（来源标记回环）
  assert.equal(after.restartRequired, true);
  assert.equal(after.revision, initial.revision + 1, 'P1-01：每次落盘 revision 单调 +1');

  // I5：过期 revision 写入 → 409 冲突拒绝（旧读者不得覆盖较新用户决策）
  const stale = await route.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectMemory: false, expectedRevision: initial.revision }),
  }));
  assert.equal(stale.status, 409);
  const afterStale = await (await route.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  assert.equal(afterStale.settings.projectMemory, true, '冲突拒绝后落盘状态未被过期写入覆盖');

  const bad = await route.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectMemory: 'si', expectedRevision: after.revision }),
  }));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).fields.projectMemory.length > 0, true);

  const malformed = await route.fetch(new Request('http://host/api/lm-memory-settings', { method: 'POST', body: 'not json' }));
  assert.equal(malformed.status, 400);

  // P1-01 (I5)：reset 同样必须提交 expectedRevision，且明确清空全部远程授权。
  // M0-A-R6 (D)：reset 语义升级为「六条路径有效权限明确关闭」——显式写入全路径 remoteAuthorizations{enabled:false}，
  // 不再是「无声明」（无声明会让 YAML 显式授权在 reset 后回退生效，外审反例）。
  const noRevReset = await route.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reset: true }),
  }));
  assert.equal(noRevReset.status, 400);
  const savedRa = await (await route.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ remoteAuthorizations: { extract: { enabled: true } }, expectedRevision: after.revision }),
  }))).json();
  assert.equal(savedRa.settings.remoteAuthorizations.extract.enabled, true);
  const reset = await (await route.fetch(new Request('http://host/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reset: true, expectedRevision: savedRa.revision }),
  }))).json();
  assert.equal(reset.settings.projectMemory, false);
  assert.deepEqual(reset.settings.taskRecall.sessionIds, []);
  assert.equal('grantedBy' in reset.settings, false); // M0-A: 关闭授权即清除来源标记
  // M0-A-R6 (D)：reset 显式全路径关闭（enabled:false 都是明确拒绝，YAML 授权不得回退）
  assert.deepEqual(reset.settings.remoteAuthorizations, Object.fromEntries(REMOTE_PATHS.map((p) => [p, { enabled: false }])), 'R6-D：reset 显式写入全路径 remoteAuthorizations{enabled:false}');
  const onDisk = JSON.parse(writeFileSync2ReadBack(dir));
  assert.deepEqual(onDisk.remoteAuthorizations, reset.settings.remoteAuthorizations, 'R6-D：落盘文件同样显式全路径关闭（不只响应层）');
});

// helper：读回 settings.json 原始字节（断言落盘形态，不只看 API 响应）
import { readFileSync } from 'node:fs';
const writeFileSync2ReadBack = (dir) => readFileSync(path.join(dir, 'settings.json'), 'utf8');

test('a settings file already on disk is reported as applied after the next start', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lm-settings-route2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ version: 1, projectMemory: false, confirmedOutcomes: true, allowRemote: false, taskRecall: { enabled: false, sessionIds: [] } })); // M0-A: 预置文件补 version:1（缺版本现按损坏处理）
  const { route } = harness(dir);
  const state = await (await route.fetch(new Request('http://host/api/lm-memory-settings'))).json();
  assert.equal(state.settings.confirmedOutcomes, true);
  assert.equal(state.restartRequired, false);
});

// ======================================================================
// R5 (P0-03)：真实设置客户端 × 服务端路由 —— 外审反例：客户端 GET 不存 revision、
// POST 不带 expectedRevision → 正常保存全 400。纪律：用 client.js 自身工厂
// （window.__ModuleLoader__ 桩 + react 桩）加载真实客户端模块，其请求构造/保存流
// 函数对真实 settings 路由发起请求 —— 不再只手工构造 POST。
// ======================================================================

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const ROOT_R5 = fileURLToPath(new URL('..', import.meta.url));

const loadClientModule = async () => {
  let factory = null;
  const windowStub = { __ModuleLoader__: { load: (def) => { factory = def.factory; } } };
  const reactStub = { createElement: (...a) => ({ type: a[0], props: a[1], children: a.slice(2) }) };
  const src = fs.readFileSync(path.join(ROOT_R5, 'plugin', 'client.js'), 'utf8');
  new Function('window', src)(windowStub); // 执行真实 client.js 顶层（仅捕获工厂，不渲染组件）
  if (!factory) throw new Error('client factory not captured');
  return factory((name) => { if (name !== 'react') throw new Error('unexpected require: ' + name); return reactStub; });
};

test('R5-P03-a 真实客户端保存流：GET 存 revision → POST 带 expectedRevision → 成功更新；409 → 重 GET 不自动重提；撤销失败不得呈现成功', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lm-r5-p03a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { route } = harness(dir);
  const client = await loadClientModule();
  assert.equal(typeof client.settingsSaveFlow, 'function', '客户端必须导出保存流（请求构造单一事实源，供真实路由测试复用）');
  const fetchFn = (url, init) => route.fetch(new Request('http://host' + url, init));
  const st0 = await (await fetchFn('/api/lm-memory-settings')).json();
  assert.equal(st0.revision, 0);
  // ①②③：正常保存（外审反例：不带 expectedRevision 时此步全 400）
  const r1 = await client.settingsSaveFlow({ fetchFn, form: { projectMemory: true, confirmedOutcomes: false, allowRemote: true, taskRecallEnabled: true, sessionIds: 'a-1,b-2' }, revision: st0.revision });
  assert.equal(r1.ok, true, `正常保存必须成功（反例复现位）: ${r1.error ?? ''}`);
  assert.equal(r1.revision, st0.revision + 1, '③ 成功后回传并更新本地 revision');
  const st1 = await (await fetchFn('/api/lm-memory-settings')).json();
  assert.equal(st1.settings.allowRemote, true, '保存真实落盘');
  // ④ 过期 revision → 409 → 重新 GET 读取新配置，不自动重提旧配置
  const r2 = await client.settingsSaveFlow({ fetchFn, form: { projectMemory: false, confirmedOutcomes: false, allowRemote: false, taskRecallEnabled: false, sessionIds: '' }, revision: st0.revision });
  assert.equal(r2.ok, false, '⑤ 过期提交失败 —— 不得呈现成功');
  assert.equal(r2.conflict, true, '④ 过期 revision → 冲突语义（供 UI 提示）');
  const st2 = await (await fetchFn('/api/lm-memory-settings')).json();
  assert.equal(st2.settings.projectMemory, true, '冲突后旧配置未被自动重提覆盖');
  assert.equal(r2.revision, st2.revision, '④ 冲突结果携带重新 GET 的最新 revision');
  assert.ok(r2.fresh, '④ 携带重新读取的最新配置（供 UI 展示）');
});

test('R5-P03-b 损坏设置 revision:null 的受控恢复：服务端 degraded 下 POST 需显式确认，恢复后 revision 正常化', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lm-r5-p03b-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { route } = harness(dir);
  const client = await loadClientModule();
  const fetchFn = (url, init) => route.fetch(new Request('http://host' + url, init));
  fs.writeFileSync(path.join(dir, 'settings.json'), '{"version":1,corrupt'); // 损坏
  const stD = await (await fetchFn('/api/lm-memory-settings')).json();
  assert.equal(stD.revision, null, '损坏 → revision null');
  const form = { projectMemory: false, confirmedOutcomes: false, allowRemote: false, taskRecallEnabled: false, sessionIds: '' };
  const rD = await client.settingsSaveFlow({ fetchFn, form, revision: stD.revision });
  assert.equal(rD.ok, false, 'degraded 下未确认的保存不得成功');
  assert.equal(rD.needsRecoveryConfirmation, true, '服务端要求显式确认恢复（confirmRecovery）');
  // 显式确认 → 恢复成功 → revision 正常化（null→0 起点→1）
  const rRec = await client.settingsSaveFlow({ fetchFn, form, revision: stD.revision, confirmRecovery: true });
  assert.equal(rRec.ok, true, '显式确认后恢复成功');
  assert.equal(rRec.revision, 1, '恢复后 revision 正常化');
  const stRec = await (await fetchFn('/api/lm-memory-settings')).json();
  assert.equal(stRec.revision, 1);
  assert.equal(stRec.error, null, '损坏态解除');
});

test('R5-P03-c 客户端状态可见性：policyWriteFailed / degraded 必须警示（不得静默）', async t => {
  const client = await loadClientModule();
  assert.equal(typeof client.stateNotice, 'function', '客户端必须导出状态→提示映射');
  const warn = client.stateNotice({ policyWriteFailed: true, revision: 3 });
  assert.ok(warn, 'policyWriteFailed → 提示在场');
  assert.equal(warn.kind, 'warn');
  assert.match(warn.text, /不可确认|收紧/);
  const degraded = client.stateNotice({ policyWriteFailed: false, revision: null, error: 'settings.json 不是合法 JSON' });
  assert.ok(degraded, 'degraded（revision null）→ 提示在场');
  assert.equal(degraded.kind, 'warn');
  assert.match(degraded.text, /损坏|恢复/);
  assert.equal(client.stateNotice({ policyWriteFailed: false, revision: 3, error: null }), null, '正常态无提示');
});

test('R5-P03-d reset 清空全部远程授权后不得重新继承 YAML（宿主重放 apply 后仍拒绝）', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lm-r5-p03d-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { route } = harness(dir);
  const fetchFn = (url, init) => route.fetch(new Request('http://host' + url, init));
  const st0 = await (await fetchFn('/api/lm-memory-settings')).json();
  const savedRa = await (await fetchFn('/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ remoteAuthorizations: { extract: { enabled: true } }, expectedRevision: st0.revision }),
  })).json();
  assert.equal(savedRa.settings.remoteAuthorizations.extract.enabled, true);
  const reset = await (await fetchFn('/api/lm-memory-settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reset: true, expectedRevision: savedRa.revision }),
  })).json();
  assert.equal('grantedBy' in reset.settings, false);
  // M0-A-R6 (D)：reset 显式全路径关闭（不再是无声明）
  assert.deepEqual(reset.settings.remoteAuthorizations, Object.fromEntries(REMOTE_PATHS.map((p) => [p, { enabled: false }])), 'R6-D：reset 显式写入全路径 remoteAuthorizations{enabled:false}');
  // 宿主重放 apply：YAML 重新声明 allowRemote:true → 事实源重写为允许态
  const { writeConfigSource, resolveRuntimePolicy } = await import('../plugin/lib/settings.mjs');
  writeConfigSource(dir, { allowRemote: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'remote-policy.json'), 'utf8')).allowRemote, true, '事实源已是 YAML 允许态');
  const r = resolveRuntimePolicy(dir, 'extract', {});
  assert.equal(r.allowed, false, 'reset 后 settings 显式关闭接管 → YAML 允许不得重新继承');
  assert.equal(r.reason, 'explicit-denied', 'R6-D：拒绝原因 = settings 明确关闭（显式拒绝优先）');
});
