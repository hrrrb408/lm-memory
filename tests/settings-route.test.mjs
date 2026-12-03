import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import apply from '../plugin/lib/index.js';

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

  // P1-01 (I5)：reset 同样必须提交 expectedRevision，且明确清空全部远程授权（不保留旧 remoteAuthorizations）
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
  assert.equal('remoteAuthorizations' in reset.settings, false, 'P1-01：reset 不保留旧 remoteAuthorizations（明确清空全部远程授权）');
  const onDisk = JSON.parse(writeFileSync2ReadBack(dir));
  assert.equal('remoteAuthorizations' in onDisk, false, '落盘文件同样不含 remoteAuthorizations 键（不是仅响应层隐藏）');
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
