// HTTP-level tests for POST /api/conflict/resolve (v0.19.4 复审加固):
// verdict whitelist, candidate re-check, optimistic version, audit trail.
// The handler is exercised through a minimal ctx that captures the viewer's
// HTTP server? No — the viewer's handler lives inside viewer.mjs's own
// createServer. To test it without owning port 7640, we re-implement the
// same route table by importing nothing: instead we spawn viewer.mjs on a
// scratch memory dir with a fixed port and talk real HTTP.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
// 复审 P2-2：端口由本进程先占一个随机免费端口再立刻释放并传给 viewer，
// 避免固定端口与其他测试/本机程序冲突，也不会误连到别人的 viewer。
const { createServer } = await import('node:http');
const probe = createServer();
const PORT = await new Promise((resolve, reject) => {
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
let base = `http://127.0.0.1:${PORT}`;
let sessionCookie = ''; // SEC-PORT-01：会话凭证 // 测试内会改写为 viewer 的实际端口（PORT=0）
const post = (p, body, timeoutMs) => fetch(base + p, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(sessionCookie ? { Cookie: sessionCookie } : {}) },
  body: JSON.stringify(body),
  signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
}).then(
  r => r,
  e => ({ timedOut: e.name === 'TimeoutError', status: 0, json: async () => ({}) }),
);

test('conflict resolve endpoint: whitelist, re-check, optimistic version, audit', async t => {
  try {
  const dir = mkdtempSync(path.join(tmpdir(), 'lm-resolve-e2e-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  // Seed the scratch store with a superseded-shaped pair via the real server,
  // using vectors-free text so the pair is detected by the reference signal.
  const seed = spawn(process.execPath, [path.join(root, 'server/memory-server.mjs')], {
    env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_DISABLED: '1' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  await new Promise(r => setTimeout(r, 1500));
  const mcp = async (name, args) => {
    // use the SDK-less path: spawn a one-shot client via the helper module
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const c = new Client({ name: 'resolve-seed', version: '1' });
    await c.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(root, 'server/memory-server.mjs')],
      env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_DISABLED: '1' }, stderr: 'ignore',
    }));
    const r = await c.callTool({ name, arguments: args });
    await c.close();
    return r.content?.[0]?.text ?? '';
  };
  const idOf = text => Number(text.match(/id=(\d+)/)?.[1]);
  const oldId = idOf(await mcp('memory_remember', { kind: 'procedure', content: '渲染管线 v1：ffmpeg 拼接出片' }));
  const newId = idOf(await mcp('memory_remember', { kind: 'procedure', content: `管线接棒：改用代码渲染取代旧方案 id=${oldId}，本条为其后续演进` }));
  assert.ok(oldId && newId);
  seed.kill();
  // 扫描只看带嵌入的条目；测试库没跑嵌入管线，手工造向量并固定先后
  const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
  const setSeq = (id, seq) => dbw.prepare('UPDATE memories SET updated_at=? WHERE id=?').run(`2026-11-0${seq}T00:00:00.000Z`, id);
  setSeq(oldId, 1); setSeq(newId, 2);
  const setEmb = (id, arr) => {
    const f = new Float32Array(arr);
    const norm = Math.hypot(...f);
    for (let i = 0; i < f.length; i++) f[i] /= norm;
    dbw.prepare('UPDATE memories SET emb=? WHERE id=?').run(Buffer.from(f.buffer, f.byteOffset, f.byteLength), id);
  };
  setEmb(oldId, [1, 0, 0]);
  setEmb(newId, [0, 1, 0]);
  dbw.close();

  // 外审 P2-2：PORT=0 由 OS 分配，从 viewer stdout 解析实际端口
  const viewer = spawn(process.execPath, [path.join(root, 'server/viewer.mjs'), '0'], {
    env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => viewer.kill());
  const stdout = [], stderrText = [];
  let viewerBase = null; // PORT=0：以 stdout 里 viewer 自己回报的端口为准
  viewer.stdout.on('data', chunk => {
    stdout.push(String(chunk));
    const m = String(chunk).match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (m && !viewerBase) viewerBase = `http://127.0.0.1:${m[1]}`;
  });
  viewer.stderr.on('data', chunk => stderrText.push(String(chunk)));
  for (let i = 0; i < 40 && !viewerBase; i++) await new Promise(r => setTimeout(r, 250));
  assert.ok(viewerBase, `viewer must report its port: ${stdout.join('')}`);
  base = viewerBase; console.error('[dbg] M0B base=', viewerBase, 'cookie=', sessionCookie.slice(0, 30), 'tokenFile=', fs.existsSync(path.join(dir, '.viewer-session')));
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    up = await fetch(base + '/api/version').then(r => r.ok, () => false);
    if (!up) await new Promise(r => setTimeout(r, 250));
  }
  assert.ok(up, `viewer must start (base=${base}, stderr=${stderrText.join('').slice(0, 200)})`);
  // SEC-PORT-01：建立会话（真实用户链路——凭证文件 → ?s= → Set-Cookie）
  {
    const sess = JSON.parse(readFileSync(path.join(dir, '.viewer-session'), 'utf8'));
    assert.ok(sess?.token, 'viewer session token file present');
    const boot = await fetch(`${base}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
    assert.equal(boot.status, 302, 'session boot 302');
    sessionCookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    assert.match(sessionCookie, /viewer_session=/, 'session cookie established');
  }

  const list = await (await fetch(base + '/api/conflicts', { headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json();
  const pair = list.pairs.find(p => (p.old.id === oldId && p.new.id === newId) || (p.old.id === newId && p.new.id === oldId));
  assert.ok(pair, `pair must be a current candidate: ${JSON.stringify(list.pairs.map(p => [p.old.id, p.new.id]))}`);
  const [lo, hi] = pair.old.id === oldId ? [pair.old, pair.new] : [pair.new, pair.old];

  // whitelist
  const bad = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'haha' });
  assert.equal(bad.status, 400);

  // non-candidate pair
  console.error('[dbg] ghost 前置 cookie=', sessionCookie.slice(0, 30));
  const ghost = await post('/api/conflict/resolve', { old: 999999, new: hi.id, verdict: 'adopt' });
  assert.equal(ghost.status, 409);

  // 阶段 A（0.19.5）：版本号必填 + 四种场景
  const noVersion = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'adopt' });
  assert.equal(noVersion.status, 400, '缺少版本号必须 400');

  const staleOld = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'adopt', expected_old_version: lo.version + 99, expected_new_version: hi.version });
  assert.equal(staleOld.status, 409, '过期旧条版本必须 409');

  const staleNew = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'adopt', expected_old_version: lo.version, expected_new_version: hi.version + 1 });
  assert.equal(staleNew.status, 409, '过期新条版本必须 409');

  const rightVersions = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'keep', expected_old_version: lo.version, expected_new_version: hi.version });
  assert.equal(rightVersions.status, 200, '正确版本通过');
  assert.equal((await rightVersions.json()).ok, true);

  // adopt: deletes old row（并发修改模拟：先改新条内容再带正确旧版本裁决，新条版本校验应拦截）
  const bump = new DatabaseSync(path.join(dir, 'memory.db'));
  bump.prepare('UPDATE memories SET version = version + 1 WHERE id = ?').run(hi.id);
  bump.close();
  const concurrent = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'adopt', expected_old_version: lo.version, expected_new_version: hi.version });
  assert.equal(concurrent.status, 409, '并发修改新条后裁决必须 409');
  const refreshed = await (await fetch(base + '/api/conflicts', { headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json();
  const freshPair = refreshed.pairs.find(p => [p.old.id, p.new.id].includes(lo.id) && [p.old.id, p.new.id].includes(hi.id));
  assert.ok(freshPair, '409 后候选仍在，可刷新重试');
  assert.equal(freshPair.new.version, hi.version + 1, 'clip 携带最新 version');
  // 外审补充：另一连接持未提交写锁时，裁决的版本校验与后续写入必须共用同一把写锁——
  // 锁被占用期间请求不得静默成功（挂起或快速失败均可，但绝不能 OK），释放后重试成功。
  const blocker = new DatabaseSync(path.join(dir, 'memory.db'));
  blocker.exec('BEGIN IMMEDIATE');
  blocker.prepare('UPDATE memories SET version = version + 1 WHERE id = ?').run(lo.id);
  const held = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'adopt', expected_old_version: lo.version, expected_new_version: hi.version + 1 }, 1200);
  assert.notEqual(held.status, 200, '锁被占用时裁决不得静默成功');
  blocker.exec('ROLLBACK');
  // 挂起的请求在锁释放后会滞后完成（写一条 keep 审计），等它落定再继续
  await new Promise(r => setTimeout(r, 500));
  blocker.close();
  // held 的裁决在锁释放后滞后完成：memory_forget 已真实执行（版本校验+删除同一事务），
  // lo 已删除 → 再裁决同一对应得 409（候选重校验拦截）
  const afterLock = await post('/api/conflict/resolve', { old: lo.id, new: hi.id, verdict: 'adopt', expected_old_version: lo.version, expected_new_version: hi.version + 1 });
  assert.equal(afterLock.status, 409, '已裁决/已删除的对不得重复通过');
  const dbCheck = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const oldRow = dbCheck.prepare('SELECT status FROM memories WHERE id = ?').get(lo.id);
  const newRow = dbCheck.prepare('SELECT status, version FROM memories WHERE id = ?').get(hi.id);
  dbCheck.close();
  assert.equal(oldRow.status, 'deleted', 'adopt 后旧条应为逻辑删除');
  assert.equal(newRow.status, 'active', '新条保持 active');
  assert.equal(newRow.version, hi.version + 1, '新条版本未被裁决改动');
  const audit = await (await fetch(base + '/api/audit', { headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json();
  const resolved = audit.rows.filter(r => r.op === 'conflict_resolve');
  assert.equal(resolved.length, 2, 'keep 与 adopt 各审计一条（viewer best-effort 文件审计仍保留）');
  // M0-B R-4：adopt 不再经 memory_forget——裁决审计唯一事实源 = conflict_resolutions 行 + outbox 事件（同事务）。
  // viewer 文件审计降级 best-effort，故「conflict-adopt forget 审计」断言退役，改验结构化记录。
  const rdb = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const resRows = rdb.prepare('SELECT pair_key, verdict, old_id, old_version, old_status_before, new_id, new_version, epoch, reason, decided_at FROM conflict_resolutions ORDER BY id').all();
  rdb.close();
  assert.equal(resRows.length, 2, 'keep 与 adopt 各落一条结构化裁决记录');
  const adoptRow = resRows.find(r => r.verdict === 'adopt');
  assert.ok(adoptRow, 'adopt 裁决记录在场');
  assert.equal(adoptRow.old_id, lo.id);
  assert.equal(adoptRow.old_version, lo.version, 'Q7：old_version 独立列（bump 前未变）');
  assert.equal(adoptRow.new_id, hi.id);
  assert.equal(adoptRow.new_version, hi.version + 1, 'Q7：new_version 独立列（adopt 发生在 bump 之后，held 裁决按 bump 后版本通过）');
  assert.equal(adoptRow.old_status_before, 'active', 'Q7：old_status_before 独立列');
  assert.equal(adoptRow.epoch, null, 'Q7：非提炼来源 epoch=NULL（B-A 阶段 extract_jobs 无 lease_epoch 列，反查容错）');
  assert.ok(adoptRow.pair_key, 'Q7：pair_key 在场');
  assert.ok(adoptRow.decided_at, 'Q7：decided_at 在场');

  // 0.19.6 复审：hard forget 的审计必须还原删除前状态（was），且版本校验生效
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const c2 = new Client({ name: 'hard-forget', version: '1' });
  await c2.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, 'server/memory-server.mjs')],
    env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_DISABLED: '1' }, stderr: 'ignore',
  }));
  const mcpText = async (name, args) => (await c2.callTool({ name, arguments: args })).content?.[0]?.text ?? '';
  const conflict = await mcpText('memory_forget', { id: hi.id, hard: true, expected_version: 99 });
  assert.match(conflict, /VERSION_CONFLICT/);
  assert.match(await mcpText('memory_forget', { id: hi.id, hard: true, expected_version: hi.version + 1 }), /OK/);
  await c2.close();
  const audit2 = await (await fetch(base + '/api/audit', { headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json();
  const hardRow = audit2.rows.find(r => r.op === 'forget' && r.hard === true);
  assert.ok(hardRow, 'hard forget 审计含 hard 标记');
  assert.equal(hardRow.was, 'active', 'hard forget 审计还原删除前状态');
  const dormant = await (await fetch(`${base}/api/dormant`, { headers: sessionCookie ? { Cookie: sessionCookie } : {} })).json();
  assert.equal(dormant.total, 0);
  } catch (error) {
    console.error('TEST FAILURE:', error.message);
    throw error;
  } finally {
    // 保证 MCP 子进程不悬挂 node --test
  }
});

// ===== M0-B B-A（R-4/Q7）：resolveConflictTx 同事务三件套 + 失配零痕回滚 + B8 台阶 =====
test('M0-B R-4: 双记录裁决事务——失配零痕回滚 / 结构化记录 / outbox 同事务 / B8 乐观并发台阶', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lm-r4-e2e-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const mcpEnv = { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_DISABLED: '1' };
  const mcp = async (name, args) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const c = new Client({ name: 'r4-e2e', version: '1' });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'server/memory-server.mjs')], env: mcpEnv, stderr: 'ignore' }));
    const r = await c.callTool({ name, arguments: args });
    await c.close();
    return r.content?.[0]?.text ?? '';
  };
  const idOf = text => Number(text.match(/id=(\d+)/)?.[1]);
  const aId = idOf(await mcp('memory_remember', { kind: 'fact', content: 'R4 旧条：部署在华东区' }));
  const bId = idOf(await mcp('memory_remember', { kind: 'fact', content: 'R4 新条：迁移到华北区，取代旧部署 id=' + aId }));
  assert.ok(aId && bId);
  // viewer 候选扫描只看带嵌入条目（同第一个 test 的 seeding）：手工造向量 + 固定先后
  const seedDb = new DatabaseSync(path.join(dir, 'memory.db'));
  seedDb.prepare('UPDATE memories SET updated_at=? WHERE id=?').run('2026-12-01T00:00:00.000Z', aId);
  seedDb.prepare('UPDATE memories SET updated_at=? WHERE id=?').run('2026-12-02T00:00:00.000Z', bId);
  const setEmb = (id, arr) => {
    const f = new Float32Array(arr);
    const norm = Math.hypot(...f);
    for (let i = 0; i < f.length; i++) f[i] /= norm;
    seedDb.prepare('UPDATE memories SET emb=? WHERE id=?').run(Buffer.from(f.buffer, f.byteOffset, f.byteLength), id);
  };
  setEmb(aId, [1, 0, 0]);
  setEmb(bId, [0, 1, 0]);
  seedDb.close();
  const viewer = spawn(process.execPath, [path.join(root, 'server/viewer.mjs'), '0'], {
    env: mcpEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => viewer.kill());
  let viewerBase = null;
  viewer.stdout.on('data', chunk => { const m = String(chunk).match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !viewerBase) viewerBase = `http://127.0.0.1:${m[1]}`; });
  for (let i = 0; i < 40 && !viewerBase; i++) await new Promise(r => setTimeout(r, 250));
  assert.ok(viewerBase, 'viewer must start');
  base = viewerBase;
  // SEC-PORT-01：新 viewer 实例新凭证——重建会话
  {
    const sess = JSON.parse(readFileSync(path.join(dir, '.viewer-session'), 'utf8'));
    if (sess?.token) {
      const boot = await fetch(`${viewerBase}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
      sessionCookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  }
  for (let i = 0; i < 40 && !(await fetch(base + '/api/version').then(r => r.ok, () => false)); i++) await new Promise(r => setTimeout(r, 250));
  const snapshot = () => {
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const s = {
      a: d.prepare('SELECT id, version, status FROM memories WHERE id=?').get(aId),
      b: d.prepare('SELECT id, version, status FROM memories WHERE id=?').get(bId),
      res: d.prepare('SELECT count(*) n FROM conflict_resolutions').get().n,
      outbox: d.prepare("SELECT count(*) n FROM outbox WHERE op='conflict_resolve'").get().n,
    };
    d.close();
    return s;
  };

  // A9-1：adopt 旧条版本失配 → 409 + 三处零痕（零部分写入）
  const before = snapshot();
  const r1 = await post('/api/conflict/resolve', { old: aId, new: bId, verdict: 'adopt', expected_old_version: before.a.version + 5, expected_new_version: before.b.version });
  assert.equal(r1.status, 409, 'A9-1 旧条失配 409');
  const after1 = snapshot();
  assert.deepEqual([after1.a.version, after1.a.status, after1.b.status, after1.res, after1.outbox],
    [before.a.version, 'active', 'active', 0, 0], 'A9-1 零痕：memories/conflict_resolutions/outbox 全部无写入');

  // A9-2：adopt 新条版本失配 → 409 + 三处零痕
  const r2 = await post('/api/conflict/resolve', { old: aId, new: bId, verdict: 'adopt', expected_old_version: before.a.version, expected_new_version: before.b.version + 5 });
  assert.equal(r2.status, 409, 'A9-2 新条失配 409');
  const after2 = snapshot();
  assert.deepEqual([after2.res, after2.outbox], [0, 0], 'A9-2 零痕：裁决表与 outbox 零写入');

  // keep / unrelated：落结构化裁决记录，不改 memories 两行 active
  const r3 = await post('/api/conflict/resolve', { old: aId, new: bId, verdict: 'keep', expected_old_version: before.a.version, expected_new_version: before.b.version });
  assert.equal(r3.status, 200, 'keep 200');
  const r4 = await post('/api/conflict/resolve', { old: aId, new: bId, verdict: 'unrelated', expected_old_version: before.a.version, expected_new_version: before.b.version });
  assert.equal(r4.status, 200, 'unrelated 200');
  const afterKeep = snapshot();
  assert.equal(afterKeep.a.status, 'active', 'keep/unrelated 不改旧条');
  assert.equal(afterKeep.b.status, 'active', 'keep/unrelated 不改新条');
  assert.equal(afterKeep.res, 2, 'keep+unrelated 各落一条结构化记录');
  // R-6 后事件由 handler flushOutbox 投递出队（outbox 表是待投递队列，非持久事实）——持久事实在 changes.jsonl
  const crKeep = fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"op":"conflict_resolve"')).length;
  assert.ok(crKeep >= 2, `裁决事件已投递（changes.jsonl 含 ${crKeep} 条 conflict_resolve）`);

  // adopt 成功：memories（old→deleted）+ conflict_resolutions + outbox 三处同事务共现
  const r5 = await post('/api/conflict/resolve', { old: aId, new: bId, verdict: 'adopt', expected_old_version: before.a.version, expected_new_version: before.b.version });
  assert.equal(r5.status, 200, 'adopt 200');
  const afterAdopt = snapshot();
  assert.equal(afterAdopt.a.status, 'deleted', 'adopt：旧条 deleted（I-C 吸收态）');
  assert.equal(afterAdopt.b.status, 'active', 'adopt：新条保持 active');
  assert.equal(afterAdopt.res, 3, 'adopt 裁决记录落表');
  const crAll = fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"op":"conflict_resolve"')).length;
  assert.ok(crAll >= 3, 'adopt 事件同事务落 outbox 并已投递（changes.jsonl 累计 3 次裁决）');

  // B8：/api/forget 与 /api/lifecycle 缺 expected_version → 400；错误版本 → 409
  const cId = idOf(await mcp('memory_remember', { kind: 'fact', content: 'R4 B8 台阶条目' }));
  const f1 = await post('/api/forget', { id: cId });
  assert.equal(f1.status, 400, 'B8：/api/forget 缺 expected_version 400');
  const f2 = await post('/api/forget', { id: cId, expected_version: 99 });
  assert.equal(f2.status, 409, 'B8：/api/forget 版本失配 409');
  const l1 = await post('/api/lifecycle', { id: cId, action: 'pin' });
  assert.equal(l1.status, 400, 'B8：/api/lifecycle 缺 expected_version 400');
  const l2 = await post('/api/lifecycle', { id: cId, action: 'pin', expected_version: 99 });
  assert.equal(l2.status, 409, 'B8：/api/lifecycle 版本失配 409');
  const l3 = await post('/api/lifecycle', { id: cId, action: 'pin', expected_version: 1 });
  assert.equal(l3.status, 200, 'B8：/api/lifecycle 正确版本 200');
  const d3 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  assert.equal(d3.prepare('SELECT pinned FROM memories WHERE id=?').get(cId).pinned, 1, 'pin 生效');
  d3.close();
});
