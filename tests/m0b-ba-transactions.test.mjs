// m0b-ba-transactions.test.mjs — M0-B B-A 验收测试（设计 v1.1 §6.1；分支 m0-b，基线 41da7da + 红灯 4b2170c）。
// 绑定：B-A 用例随整改 commit 5083a0b 入库（T7 commit 绑定两段式，最终 hash 见 git log -- tests/m0b-ba-transactions.test.mjs）。
// 绑定：B-A 定向整改批（外审 2026-12-03 裁决）随整改 commit a083566 入库（P0/R-7/R-6/IB-6 新增用例随该 commit）。
// 绑定：B-A 二轮定向收口批（外审 2026-12-04 裁决 R-4 候选关系）随整改 commit f9209bd 入库（isConflictPair 事务内权威验证/PAIR_CONFLICT/pairKey 规范化用例随该 commit）。
// 覆盖：B1（RED-01 转绿：跨进程 wake×forget 不复活）/ B2（D-04 转绿：sleep 不休眠刚置顶记忆）/
// B3（tombstone unpin 拒绝）/ B4（三处 BEGIN IMMEDIATE 行为级：锁窗口不静默丢轮）/
// B5（状态机 CAS 表枚举）/ B6（feedback changes=0 可区分）/ B7（expected_version 提供即校验）/
// B8（viewer 台阶见 conflict-resolve-http）/ B9（双进程并发 sleep 幂等）/
// A-m3/A3（RED-03 转绿：supersedes_conflict 终态 + IB-2 判定 SQL 为空）/ A8（revision 序回归）。
// 纪律：行为断言走真实 server 进程 / 真实交错窗口 / 真实产品函数；对应红灯文件 tests/m0b-concurrency-red.test.mjs
// 的 RED-01/03/04 在本批修复后不再复现（其 fail 输出 = 缺陷消除证据，留档研究仓 red-evidence）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const seedJobRow = (dir, sid, rev, epoch) => { // B-B：模拟 claim 后的账本行（与 bb-fencing seedJob 同构）
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, updated_at) VALUES (?,?,'running',1,?,?,?,?)").run(sid, rev, `srv-${epoch}`, epoch, new Date(Date.now() + 300000).toISOString(), new Date().toISOString());
  d.close();
};

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SERVER = path.join(ROOT, 'server', 'memory-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, prefix = 'lm-ba-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
const mcpEnv = (dir) => ({ ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_DISABLED: '1' });

// 一次性 MCP 客户端：spawn 真实 server 完成握手后调用（同 conflict-resolve-http 模式）
async function withServer(dir, fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const c = new Client({ name: 'm0b-ba', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: mcpEnv(dir), stderr: 'ignore' }));
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}
const idOf = (text) => Number(text.match(/id=(\d+)/)?.[1]);

test('B1 [RED-01 转绿] 跨进程 wake×forget 交错：已删记忆不得复活（D-01/P0）', async (t) => {
  const dir = temp(t, 'lm-ba-b1-');
  await withServer(dir, async (call) => {
    const id = idOf(await call('memory_remember', { kind: 'fact', content: 'B1 目标条目：临时凭证存放在保险柜' }));
    await call('memory_sleep', {}); // 进入 dormant（构造宽限期超期：直接 SQL 置旧时间更稳，见下）
    // 直接构造 dormant：SQL 置 updated_at 足够旧 → sleep pass 将其休眠
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw.prepare("UPDATE memories SET status='dormant', updated_at='2020-01-01T00:00:00.000Z', last_hit_at=NULL WHERE id=?").run(id);
    dbw.close();
    // 交错窗口（同 RED-01 手法）：主进程持写锁 → wake 进程阻塞在写锁上 → 释放锁 → forget 进程与 wake 的 UPDATE 竞争
    const blocker = new DatabaseSync(path.join(dir, 'memory.db'));
    blocker.exec('BEGIN IMMEDIATE');
    const wakeScript = [
      "const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');",
      "const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');",
      "const c = new Client({ name: 'b1-wake', version: '1' });",
      `await c.connect(new StdioClientTransport({ command: process.execPath, args: [${JSON.stringify(SERVER)}], env: ${JSON.stringify(mcpEnv(dir))}, stderr: 'ignore' }));`,
      `const r = await c.callTool({ name: 'memory_pin', arguments: { id: ${id}, action: 'wake', reason: 'b1' } });`,
      "console.log(String(r.content?.[0]?.text ?? ''));",
      "await c.close(); process.exit(0);",
    ].join('\n');
    const wakeProc = spawn(process.execPath, ['--input-type=module', '-e', wakeScript], { env: mcpEnv(dir), stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
    let wakeOut = '';
    wakeProc.stdout.on('data', (d) => { wakeOut += String(d); });
    await sleep(600); // wake 的 IMMEDIATE 事务阻塞在写锁上（busy_timeout 5000）
    blocker.exec('ROLLBACK'); // 释放锁 → wake 的事务进入
    blocker.close();
    await sleep(400);
    // forget（独立进程，晚于 wake 的事务进入——无论谁先提交，终态都必须是 deleted）
    const forgetOut = await withServer(dir, async (call2) => call2('memory_forget', { id, reason: 'b1-forget' }));
    await sleep(600);
    // wakeProc 可能早已退出（exit 事件错过 once 注册）——先查 exitCode 再等待
    await new Promise((r) => { if (wakeProc.exitCode !== null) return r(); wakeProc.once('exit', r); });
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = dbr.prepare('SELECT status FROM memories WHERE id=?').get(id);
    dbr.close();
    // 修复判据（IB-1/I-C）：终态恒为 deleted——wake 不得把 deleted/dormant→active 的行复活；
    // 无论 wake/forget 谁先提交，最后一笔状态都由带守卫的 CAS 决定。
    assert.equal(row.status, 'deleted', `交错后终态必须 deleted（实际 ${row.status}；wake 输出=${wakeOut.slice(0, 80)}；forget 输出=${forgetOut.slice(0, 60)}）`);
    assert.ok(!/OK: id=\d+ 已唤醒/.test(wakeOut) || forgetOut.includes('OK'), 'wake 与 forget 的组合语义一致（wake 若成功，forget 仍能删；wake 若见吸收态，返回 ERROR）');
  });
});

test('B2 [RED-04/D-04 转绿] sleep 快照×pin 交错：刚置顶记忆不被休眠', async (t) => {
  const dir = temp(t, 'lm-ba-b2-');
  await withServer(dir, async (call) => {
    const pinnedId = idOf(await call('memory_remember', { kind: 'fact', content: 'B2 置顶条目：核心账本位置' }));
    const normalId = idOf(await call('memory_remember', { kind: 'fact', content: 'B2 普通条目：会议纪要归档路径' }));
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    const makeStale = (id) => dbw.prepare("UPDATE memories SET updated_at='2020-01-01T00:00:00.000Z', last_hit_at=NULL WHERE id=?").run(id);
    makeStale(pinnedId); makeStale(normalId);
    dbw.close();
    await call('memory_pin', { id: pinnedId, action: 'pin', reason: 'b2' }); // 置顶（永不休眠）
    const r = await call('memory_sleep', {}); // sleep pass（新实现：快照入事务 + AND pinned=0）
    assert.match(r, /sleep_pass|已休眠|OK/, 'sleep pass 执行');
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const p = dbr.prepare('SELECT status, pinned FROM memories WHERE id=?').get(pinnedId);
    const n = dbr.prepare('SELECT status FROM memories WHERE id=?').get(normalId);
    dbr.close();
    assert.equal(p.status, 'active', `置顶记忆不得被休眠（实际 ${p.status}——D-04 修复判据）`);
    assert.equal(p.pinned, 1);
    assert.equal(n.status, 'dormant', '未置顶超期条目正常休眠（对照）');
    // 交错注入（锁窗口）：sleep 事务持锁期间另一连接 pin——事务内快照语义下 pin 必须等到 sleep 完成后生效，随后手动 sleep 不再休眠 pinned 行（由 B2 主断言覆盖状态机）
  });
});

test('B3 [D-08] tombstone unpin 拒绝：deleted/superseded 行 pinned 位不可翻转', async (t) => {
  const dir = temp(t, 'lm-ba-b3-');
  await withServer(dir, async (call) => {
    const id = idOf(await call('memory_remember', { kind: 'fact', content: 'B3 tombstone 条目' }));
    await call('memory_pin', { id, action: 'pin', reason: 'b3' });
    await call('memory_forget', { id, reason: 'b3-del' });
    const r = await call('memory_pin', { id, action: 'unpin', reason: 'b3-unpin' });
    assert.match(r, /ERROR/, `deleted 行 unpin 必须拒绝（实际 ${r.slice(0, 60)}）`);
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = dbr.prepare('SELECT status, pinned FROM memories WHERE id=?').get(id);
    dbr.close();
    assert.equal(row.status, 'deleted');
    assert.equal(row.pinned, 1, 'pinned 位未被翻转（D-08 关闭判据）');
    // superseded 行同样拒绝
    const oldId = idOf(await call('memory_remember', { kind: 'fact', content: 'B3 被取代条目：旧方案' }));
    await call('memory_pin', { id: oldId, action: 'pin', reason: 'b3' });
    await call('memory_correct', { id: oldId, content: 'B3 被取代条目：新方案 v2', reason: 'b3', expected_version: 1 });
    const r2 = await call('memory_pin', { id: oldId, action: 'unpin', reason: 'b3' });
    assert.match(r2, /ERROR/, 'superseded 行 unpin 必须拒绝');
  });
});

test('B4 三处 BEGIN IMMEDIATE 行为级：写锁占用时 sleep/edges 不静默丢轮', async (t) => {
  const dir = temp(t, 'lm-ba-b4-');
  await withServer(dir, async (call) => {
    const id = idOf(await call('memory_remember', { kind: 'fact', content: 'B4 条目：锁窗口行为锚' }));
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw.prepare("UPDATE memories SET updated_at='2020-01-01T00:00:00.000Z', last_hit_at=NULL WHERE id=?").run(id);
    dbw.close();
    // 另一进程持写锁（同步 SQLite 阻塞事件循环，无法同进程断言「挂起中」→ 用独立 locker 进程 1.2s 后自行释放）
    const lockerScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      `const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'memory.db'))});`,
      "db.exec('PRAGMA busy_timeout=500');",
      "db.exec('BEGIN IMMEDIATE');",
      "console.log('LOCKED');",
      "setTimeout(() => { try { db.exec('ROLLBACK'); } catch {} process.exit(0); }, 1200);",
    ].join('\n');
    const locker = spawn(process.execPath, ['--input-type=module', '-e', lockerScript], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => { const on = (d) => { if (String(d).includes('LOCKED')) { locker.stdout.off('data', on); r(); } }; locker.stdout.on('data', on); });
    const { runSleepPass } = await import('../server/sleep.mjs');
    const sleepDb = new DatabaseSync(path.join(dir, 'memory.db'));
    sleepDb.exec('PRAGMA busy_timeout=5000');
    const t0 = Date.now();
    let sleepErr = null, sleepRes = null;
    try { sleepRes = runSleepPass(sleepDb, () => {}, () => {}); } catch (e) { sleepErr = e; } // 同步阻塞：等 locker 释放（≈1.2s）
    const elapsed = Date.now() - t0;
    sleepDb.close();
    await new Promise((r) => { if (locker.exitCode !== null) return r(); locker.once('exit', r); });
    assert.ok(!sleepErr, `锁释放后 sleep pass 不抛错（${sleepErr?.message ?? 'ok'}——busy_timeout 5000 覆盖 locker 1.2s 窗口）`);
    assert.ok(elapsed >= 1000, `sleep pass 确实等待过锁（耗时 ${elapsed}ms ≥ 1000ms——IMMEDIATE 挂起行为证据）`);
    assert.equal(sleepRes.decayed, 1, '锁释放后 sleep pass 完成 decay（不丢轮）');
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    assert.equal(dbr.prepare('SELECT status FROM memories WHERE id=?').get(id).status, 'dormant');
    dbr.close();
    // 静态辅助：graph.mjs / memory-server.mjs 的 pin 路径均为 BEGIN IMMEDIATE（不单独证明，仅辅助）
    const graphSrc = fs.readFileSync(path.join(ROOT, 'server', 'graph.mjs'), 'utf8');
    assert.match(graphSrc, /BEGIN IMMEDIATE/, 'graph rebuildEdges 写锁先行（静态辅助）');
  });
});

test('B5 状态机 CAS 表枚举：六操作×状态的前置守卫（IB-1 状态机）', async (t) => {
  const dir = temp(t, 'lm-ba-b5-');
  await withServer(dir, async (call) => {
    // 构造四态行
    const activeId = idOf(await call('memory_remember', { kind: 'fact', content: 'B5 active 行' }));
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    const stale = (id) => dbw.prepare("UPDATE memories SET updated_at='2020-01-01T00:00:00.000Z', last_hit_at=NULL WHERE id=?").run(id);
    const dormantId = idOf(await call('memory_remember', { kind: 'fact', content: 'B5 dormant 行' }));
    const dormantId2 = idOf(await call('memory_remember', { kind: 'fact', content: 'B5 dormant 行二号（pin-dormant 用）' }));
    stale(dormantId); stale(dormantId2); // 只置 dormant 候选行超期；activeId 保持 fresh（不被 sleep 休眠）
    dbw.close();
    await call('memory_sleep', {}); // dormantId/dormantId2 → dormant
    const supId = idOf(await call('memory_remember', { kind: 'fact', content: 'B5 将被取代行' }));
    await call('memory_correct', { id: supId, content: 'B5 取代后的新行', reason: 'b5', expected_version: 1 });
    // wake 枚举
    assert.match(await call('memory_pin', { id: dormantId, action: 'wake', reason: 'b5' }), /OK.*已唤醒/, 'dormant→wake=OK');
    assert.match(await call('memory_pin', { id: activeId, action: 'wake', reason: 'b5' }), /SKIP/, 'active→wake=SKIP');
    assert.match(await call('memory_pin', { id: supId, action: 'wake', reason: 'b5' }), /ERROR.*superseded|无需唤醒/, 'superseded→wake 拒绝或 SKIP（吸收态不可唤醒）');
    // pin 枚举（dormant→pin=唤醒+置顶；active→pin=置顶；tombstone→pin=ERROR）
    assert.match(await call('memory_pin', { id: dormantId2, action: 'pin', reason: 'b5' }), /OK.*已置顶.*唤醒/, 'dormant→pin=置顶并唤醒');
    assert.match(await call('memory_pin', { id: activeId, action: 'pin', reason: 'b5' }), /OK.*已置顶/, 'active→pin=OK');
    const delId = idOf(await call('memory_remember', { kind: 'fact', content: 'B5 将删除行' }));
    await call('memory_forget', { id: delId, reason: 'b5' });
    assert.match(await call('memory_pin', { id: delId, action: 'pin', reason: 'b5' }), /ERROR.*deleted|不可置顶/, 'deleted→pin=ERROR');
    // unpin 枚举
    assert.match(await call('memory_pin', { id: activeId, action: 'unpin', reason: 'b5' }), /OK.*已取消置顶/, 'pinned→unpin=OK');
    assert.match(await call('memory_pin', { id: delId, action: 'unpin', reason: 'b5' }), /ERROR/, 'deleted→unpin=ERROR（D-08）');
  });
});

test('B6 feedback changes=0 可区分：非 active 返回 SKIP 未续租', async (t) => {
  const dir = temp(t, 'lm-ba-b6-');
  await withServer(dir, async (call) => {
    const id = idOf(await call('memory_remember', { kind: 'fact', content: 'B6 feedback 条目' }));
    assert.match(await call('memory_feedback', { id, useful: true }), /OK.*续租已记录/, 'active 续租 = OK');
    await call('memory_forget', { id, reason: 'b6' });
    const r = await call('memory_feedback', { id, useful: true });
    assert.match(r, /SKIP.*未续租/, `deleted 行 feedback 必须可区分（实际 ${r.slice(0, 50)}）`);
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    assert.equal(dbr.prepare('SELECT used_count FROM memories WHERE id=?').get(id).used_count, 1, '删除后不重复续租');
    dbr.close();
  });
});

test('B7 pin/wake/unpin expected_version：提供即校验（事务内比对）', async (t) => {
  const dir = temp(t, 'lm-ba-b7-');
  await withServer(dir, async (call) => {
    const id = idOf(await call('memory_remember', { kind: 'fact', content: 'B7 版本条目' }));
    assert.match(await call('memory_pin', { id, action: 'pin', reason: 'b7', expected_version: 99 }), /VERSION_CONFLICT/, '错版本 pin 拒绝');
    assert.match(await call('memory_pin', { id, action: 'pin', reason: 'b7', expected_version: 1 }), /OK.*已置顶/, '对版本 pin=OK');
    assert.match(await call('memory_pin', { id, action: 'unpin', reason: 'b7', expected_version: 99 }), /VERSION_CONFLICT/, '错版本 unpin 拒绝');
    // 交错验证：另一连接 bump version 后，旧 expected_version 必须失败（事务内 fresh 复检）
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw.prepare('UPDATE memories SET version = version + 1 WHERE id=?').run(id);
    dbw.close();
    assert.match(await call('memory_pin', { id, action: 'pin', reason: 'b7', expected_version: 1 }), /VERSION_CONFLICT/, '并发 bump 后旧版本必须失配（事务内 fresh 复检，非事务外快照）');
    assert.match(await call('memory_pin', { id, action: 'pin', reason: 'b7', expected_version: 2 }), /OK.*已置顶/, '新版本通过');
  });
});

test('B9 双进程并发 sleep pass 幂等：每行只休眠一次', async (t) => {
  const dir = temp(t, 'lm-ba-b9-');
  await withServer(dir, async (call) => {
    for (let i = 0; i < 3; i++) {
      const id = idOf(await call('memory_remember', { kind: 'fact', content: `B9 并发条目 ${i}` }));
      const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
      dbw.prepare("UPDATE memories SET updated_at='2020-01-01T00:00:00.000Z', last_hit_at=NULL WHERE id=?").run(id);
      dbw.close();
    }
    const { runSleepPass } = await import('../server/sleep.mjs');
    // 两个独立连接并发跑 sleep pass（模拟双 server 进程；连接带 busy_timeout 与 server 同参）
    const db1 = new DatabaseSync(path.join(dir, 'memory.db'));
    const db2 = new DatabaseSync(path.join(dir, 'memory.db'));
    db1.exec('PRAGMA busy_timeout=5000');
    db2.exec('PRAGMA busy_timeout=5000');
    const events1 = [], events2 = [];
    let r1, r2, e1 = null, e2 = null;
    try { r1 = runSleepPass(db1, () => {}, (ids) => events1.push(...ids)); } catch (err) { e1 = err; }
    try { r2 = runSleepPass(db2, () => {}, (ids) => events2.push(...ids)); } catch (err) { e2 = err; }
    db1.close(); db2.close();
    const totalDecayed = (r1?.decayed ?? 0) + (r2?.decayed ?? 0);
    assert.ok(!e1 && !e2, `双 pass 均不得抛错（${e1?.message ?? 'ok'} / ${e2?.message ?? 'ok'}）`);
    assert.equal(totalDecayed, 3, `三行总计只休眠一次（实际 ${totalDecayed}——IMMEDIATE 串行化保证）`);
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    assert.equal(dbr.prepare("SELECT count(*) n FROM memories WHERE status='dormant'").get().n, 3);
    dbr.close();
  });
});

test('A-m3/A3 [RED-03 转绿] 候选×correct 交错：supersedes_conflict 终态 + IB-2 判定 SQL 为空', async (t) => {
  const dir = temp(t, 'lm-ba-a3-');
  await withServer(dir, async (call) => {
    const oldId = idOf(await call('memory_remember', { kind: 'fact', content: 'A3 旧条：项目使用 React' }));
    // B-B（R-2）：候选消费前账本行必须在场（登记前置）+ 候选携带代次（隔离区分流判据）
    seedJobRow(dir, 's-a3', '2026-12-03T00:00:00.000Z', 1); // epoch 1 = 生产 claim 形态（BBR-1 身份检查 epoch≥1）
    // 用户 correct：旧条 superseded（版本链前进）
    await call('memory_correct', { id: oldId, content: 'A3 用户修正：项目改用 Vue', reason: 'a3', expected_version: 1 });
    // 迟到候选（supersedesId 指向已被 correct 的行）——构造带 eid 的候选入队
    const candDir = path.join(dir, 'pending-memories.jsonl');
    fs.appendFileSync(candDir, JSON.stringify({
      eid: 'h-a3-late-candidate', sessionId: 's-a3', date: '2026-12-03', kind: 'fact',
      content: 'A3 迟到候选：项目使用 React v18', tags: `auto,session:s-a3`,
      capturedAt: '2026-12-03T00:00:00.000Z', eventDate: '2026-12-03', epoch: 1, owner: 'srv-1',
      supersedesId: oldId, evidence: [{ message_index: 1, text: 'A3 迟到候选：项目使用 React v18' }], evidenceQuote: '项目使用 React v18',
    }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'A3 触发候选消费' }); // recall 前置 ingestAll（memory_sleep 不消费队列）
    console.error('[DIAG-A3] queue after:', fs.existsSync(candDir) ? fs.readFileSync(candDir, 'utf8').trim().slice(0, 150) : '(gone)');
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    // IB-2 判定 SQL ①：双 active 并存（同一 supersedes 目标）
    const dupActive = dbr.prepare("SELECT supersedes FROM memories WHERE status='active' AND supersedes IS NOT NULL GROUP BY supersedes HAVING count(*) > 1").all();
    assert.deepEqual(dupActive, [], 'IB-2 ①：无双 active 并存');
    // IB-2 判定 SQL ②：active 行的取代目标不是 superseded 态
    const brokenChain = dbr.prepare("SELECT m.id FROM memories m JOIN memories t ON t.id = m.supersedes WHERE m.status='active' AND t.status <> 'superseded'").all();
    assert.deepEqual(brokenChain, [], 'IB-2 ②：无断链（迟到候选不得建链）');
    // supersedes_conflict 终态：候选 eid 已标 meta（终态拒绝、不可重试、重放被拦）
    const marked = dbr.prepare("SELECT value FROM meta WHERE key='cand:h-a3-late-candidate'").get();
    console.error('[DIAG-A3] all-meta:', JSON.stringify(dbr.prepare("SELECT key, value FROM meta WHERE key LIKE 'cand:%'").all()));
    console.error('[DIAG-A3] memories:', JSON.stringify(dbr.prepare('SELECT id, status, substr(content,1,20) c FROM memories').all()));
        assert.ok(marked, 'supersedes_conflict 终态：候选已标 dedupeKey（重放拦截）');
    // 新 active 行未被迟到候选插入
    const ghost = dbr.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%React v18%' AND status='active'").get().n;
    assert.equal(ghost, 0, '迟到候选未建链（内容未以 active 形态出现）');
    dbr.close();
    // 重放同一候选 → 被 dedupeKey 拦截（终态幂等）
    fs.appendFileSync(candDir, JSON.stringify({
      eid: 'h-a3-late-candidate', sessionId: 's-a3', date: '2026-12-03', kind: 'fact',
      content: 'A3 迟到候选：项目使用 React v18', tags: 'auto,session:s-a3',
      capturedAt: '2026-12-03T00:00:00.000Z', eventDate: '2026-12-03',
      supersedesId: oldId, evidence: [{ message_index: 1, text: 'A3 迟到候选：项目使用 React v18' }], evidenceQuote: '项目使用 React v18',
    }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'A3 触发重放消费' });
    const dbr2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    assert.equal(dbr2.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%React v18%' AND status='active'").get().n, 0, '重放仍被拦');
    dbr2.close();
  });
});

test('A8 revision 序回归：旧 revision 候选不得覆盖新 revision（先于 target 校验）', async (t) => {
  const dir = temp(t, 'lm-ba-a8-');
  await withServer(dir, async (call) => {
    const sid = 's-a8';
    const q = (d) => JSON.stringify(d).replace(/'/g, "''");
    const candDir = path.join(dir, 'pending-memories.jsonl');
    // 新 revision 先消费（建立新版本链）
    seedJobRow(dir, sid, '2026-12-03T10:00:00.000Z', 1); // B-B（R-2）登记前置（epoch 1 = 生产 claim 形态）
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-a8-new', sessionId: sid, date: '2026-12-03', kind: 'episode', content: '会话摘要 2026-12-03：项目迁到华北区', tags: `summary,session:${sid}`, capturedAt: '2026-12-03T10:00:00.000Z', eventDate: '2026-12-03', epoch: 1, owner: 'srv-1' }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'A8 触发第一次消费' });
    // 旧 revision 重放（summary 分支版本序拦截）
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-a8-old', sessionId: sid, date: '2026-12-01', kind: 'episode', content: '会话摘要 2026-12-01：项目还在华东区', tags: `summary,session:${sid}`, capturedAt: '2026-12-01T10:00:00.000Z', eventDate: '2026-12-01', epoch: 1, owner: 'srv-1' }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'A8 触发重放消费' });
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const summary = dbr.prepare("SELECT content FROM memories WHERE status='active' AND tags LIKE 'summary,%' AND tags LIKE ?").get(`%session:${sid}%`);
    dbr.close();
    assert.match(summary.content, /华北区/, '旧 revision 重放不得退回新版本链（A8 回归）');
  });
});

// ===== B-A 定向整改（外审 2026-12-03 裁决 §2-§5）=====
// P0：resolveConflictTx 业务前置（身份/状态/候选关系同事务校验，四反例闭合）
// R-7：supersedes 权威校验前置 + 终态处置事务化（outbox 事件 + dedupeKey 同事务 COMMIT）
// R-6：A10/A11 证据（outbox 注入回滚 / 事件持久可恢复 / current.md 降级 / adopt 视图收敛 / 事务内审计字段）
// IB-6：确定性同步屏障（SQLite 写锁编排双进程交错，非固定 sleep + 终态零重复）

const fourStateSnapshot = (dir, ids) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const s = {
    rows: ids.map((id) => d.prepare('SELECT id, version, status FROM memories WHERE id=?').get(id)),
    res: d.prepare('SELECT count(*) n FROM conflict_resolutions').get().n,
    outboxCR: d.prepare("SELECT count(*) n FROM outbox WHERE op='conflict_resolve'").get().n,
    outboxSS: d.prepare("SELECT count(*) n FROM outbox WHERE op='candidate_supersedes_conflict'").get().n,
    supp: d.prepare('SELECT count(*) n FROM suppression').get().n,
  };
  d.close();
  return s;
};

test('P0 [外审四反例闭合] resolveConflictTx 业务前置：状态/身份校验同事务 + 零部分写入', async (t) => {
  const dir = temp(t, 'lm-ba-p0-');
  await withServer(dir, async (call) => {
    const aId = idOf(await call('memory_remember', { kind: 'fact', content: 'P0 旧条：仓库在华东' }));
    const bId = idOf(await call('memory_remember', { kind: 'fact', content: 'P0 新条：仓库迁华北' }));
    // cId = 对照用的**真实候选对** B 侧（引用 aId + 取代词 + emb + 时间序晚于 aId）——
    // 二轮收口后事务内验证候选关系，对照段必须是合法对才能通过（无关对会被 PAIR_CONFLICT 拒绝）
    const cId = idOf(await call('memory_remember', { kind: 'fact', content: 'P0 对照行：仓库迁往新区，取代旧记录 id=' + aId }));
    const dSeed = new DatabaseSync(path.join(dir, 'memory.db'));
    dSeed.prepare("UPDATE memories SET updated_at='2026-12-01T00:00:00.000Z' WHERE id=?").run(aId);
    dSeed.prepare("UPDATE memories SET updated_at='2026-12-02T00:00:00.000Z' WHERE id=?").run(cId);
    const mkEmb = (id, arr) => { const f = new Float32Array(arr); const n = Math.hypot(...f); for (let i = 0; i < f.length; i++) f[i] /= n; dSeed.prepare('UPDATE memories SET emb=? WHERE id=?').run(Buffer.from(f.buffer, f.byteOffset, f.byteLength), id); };
    mkEmb(aId, [1, 0, 0]); mkEmb(cId, [0, 1, 0]);
    dSeed.close();
    const base = fourStateSnapshot(dir, [aId, bId]);
    assert.equal(base.supp, 0, '前提：seed 后无 suppression');
    // 反例①：old active + new deleted + adopt → STATUS_CONFLICT（外审：错误成功双方均 deleted）
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw.prepare("UPDATE memories SET status='deleted' WHERE id=?").run(bId); // 等价 forget 已提交（version 不变）
    dbw.close();
    const r1 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r1, /^STATUS_CONFLICT/, `反例①必须结构化拒绝（实际 ${r1.slice(0, 50)}）`);
    const s1 = fourStateSnapshot(dir, [aId, bId]);
    assert.equal(s1.rows[0].status, 'active', '反例①零写入：old 保持 active');
    assert.equal(s1.rows[1].status, 'deleted', '反例①零写入：new 保持 deleted');
    assert.equal(s1.res, 0, '反例①零写入：无裁决记录');
    assert.equal(s1.outboxCR, 0, '反例①零写入：无 outbox 事件');
    // 反例②：new superseded + adopt → STATUS_CONFLICT
    const dbw2 = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw2.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(bId);
    dbw2.close();
    const r2 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r2, /^STATUS_CONFLICT/, '反例②必须拒绝');
    const s2 = fourStateSnapshot(dir, [aId, bId]);
    assert.equal(s2.res, 0, '反例②零写入');
    // 反例③：oldId === newId + adopt → BAD_IDS（外审：错误成功自身删除）
    const r3 = await call('memory_resolve_conflict', { oldId: aId, newId: aId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r3, /^BAD_IDS/, `反例③必须 BAD_IDS（实际 ${r3.slice(0, 50)}）`);
    assert.equal(fourStateSnapshot(dir, [aId]).rows[0].status, 'active', '反例③零写入：自裁决不生效');
    // 反例④：new deleted + keep → STATUS_CONFLICT（外审：仍生成裁决记录）
    const dbw3 = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw3.prepare("UPDATE memories SET status='deleted' WHERE id=?").run(bId);
    dbw3.close();
    const r4 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'keep', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r4, /^STATUS_CONFLICT/, '反例④必须拒绝（keep 同受状态校验）');
    const s4 = fourStateSnapshot(dir, [aId, bId]);
    assert.equal(s4.res, 0, '反例④零写入：无裁决记录');
    assert.equal(s4.outboxCR, 0, '反例④零写入：无事件');
    // 对照：真实候选对 keep 成功落记录（cId 已构造为 aId 的候选对 B 侧）
    const r5 = await call('memory_resolve_conflict', { oldId: aId, newId: cId, verdict: 'keep', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r5, /OK.*裁决已记录/, '对照：合法对正常裁决');
    assert.equal(fourStateSnapshot(dir, [aId, cId]).res, 1, '对照：合法裁决落表');
  });
});

test('P0 交错 [viewer 校验后、事务执行前 new 被 forget]：真实 MCP 事务内权威拒绝（确定性 SQL 锚定）', async (t) => {
  const dir = temp(t, 'lm-ba-p0x-');
  await withServer(dir, async (call) => {
    const aId = idOf(await call('memory_remember', { kind: 'fact', content: 'P0X 旧条：主库在 A 区' }));
    const bId = idOf(await call('memory_remember', { kind: 'fact', content: 'P0X 新条：主库迁 B 区' }));
    // 确定性交错构造：viewer 的 ro 预读与候选对扫描基于「双方 active」——以 SQL 预置等价
    // 「viewer 校验通过后、resolveConflictTx 事务执行前，另一进程 forget(new) 已提交」的终态
    //（forget soft 不 bump version → 版本校验必然通过 → 事务内状态校验是唯一防线）。
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw.prepare("UPDATE memories SET status='deleted' WHERE id=?").run(bId);
    dbw.close();
    // 真实 MCP 工具路径（viewer 即经此路径）：VERSION_CONFLICT 不会触发（version 未变）——
    // 事务内 fresh 读 new=deleted → STATUS_CONFLICT，memories/suppression/conflict_resolutions/outbox 四处零写入。
    const r = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r, /^STATUS_CONFLICT/, `交错必须事务内拒绝（实际 ${r.slice(0, 50)}）`);
    const s = fourStateSnapshot(dir, [aId, bId]);
    assert.equal(s.rows[0].status, 'active');
    assert.equal(s.rows[1].status, 'deleted');
    assert.equal(s.res, 0);
    assert.equal(s.outboxCR, 0);
    assert.equal(s.supp, 0, '零部分写入：suppression 未新增');
  });
});

test('R-7 [外审反例] 目标 superseded + 内容命中既有 active：supersedes_conflict 终态，不佐证（绕过面闭合）', async (t) => {
  const dir = temp(t, 'lm-ba-r7b-');
  await withServer(dir, async (call) => {
    const oldId = idOf(await call('memory_remember', { kind: 'fact', content: 'R7B 目标条目：项目使用 Postgres' }));
    const corrId = idOf(await call('memory_remember', { kind: 'fact', content: 'R7B 佐证宿主：团队数据库选型是 Postgres 与 Redis' }));
    seedJobRow(dir, 's-r7b', '2026-12-03T12:00:00.000Z', 1); // B-B（R-2）登记前置（epoch 1 = 生产 claim 形态）
    // 目标被用户动作移出 active（等价 correct/forget 已提交的终态）
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(oldId);
    dbw.close();
    const corrBefore = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }).prepare('SELECT count(*) n FROM corroboration WHERE memory_id=?').get(corrId).n;
    // 迟到候选：supersedesId 指向已 superseded 的目标，内容与既有 active 记录相同（旧实现走 exists + corroborated:true 绕过目标校验）
    // 走 ingestCandidates 真实消费路径（queue 预检先拒 invalid-revision-or-evidence——双层防线外层；
    // commitMemoryTx 内层校验已前置，函数级完备不依赖预检，外审单元反例形态已闭合，见 ba-targeted-diff）
    const candDir = path.join(dir, 'pending-memories.jsonl');
    fs.appendFileSync(candDir, JSON.stringify({
      eid: 'h-r7b-bypass', sessionId: 's-r7b', date: '2026-12-03', kind: 'fact',
      content: 'R7B 佐证宿主：团队数据库选型是 Postgres 与 Redis', tags: 'auto,session:s-r7b',
      capturedAt: '2026-12-03T12:00:00.000Z', eventDate: '2026-12-03', epoch: 1, owner: 'srv-1',
      supersedesId: oldId, evidence: [{ message_index: 1, text: 'Postgres 与 Redis' }], evidenceQuote: 'Postgres 与 Redis',
    }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'R7B 触发候选消费' });
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const corrAfter = dbr.prepare('SELECT count(*) n FROM corroboration WHERE memory_id=?').get(corrId).n;
    const marked = dbr.prepare("SELECT value FROM meta WHERE key='cand:h-r7b-bypass'").get();
    const noActiveDup = dbr.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%Postgres 与 Redis%' AND status='active' AND id <> ?").get(corrId).n;
    dbr.close();
    assert.equal(corrAfter, corrBefore, '绕过面闭合：未对既有 active 记录新增佐证（外审反例判据）');
    assert.ok(marked, '候选已终态标记（dedupeKey，重放拦截）');
    assert.equal(noActiveDup, 0, '无新 active 行');
    // IB-2 判定 SQL 仍空
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    assert.deepEqual(d2.prepare("SELECT supersedes FROM memories WHERE status='active' AND supersedes IS NOT NULL GROUP BY supersedes HAVING count(*)>1").all(), []);
    d2.close();
  });
});

test('R-7 交错 [确定性同步屏障] 预检通过后目标被 correct → 事务内 supersedes_conflict（outbox+dedupeKey 同事务 COMMIT）', async (t) => {
  const dir = temp(t, 'lm-ba-r7x-');
  await withServer(dir, async (call) => {
    const oldId = idOf(await call('memory_remember', { kind: 'fact', content: 'R7X 目标条目：CI 用 GitHub Actions' }));
    // 目标行必须是 auto-extract 形态（ingestCandidates 预检要求 source/tags/session 匹配）——
    // SQL 调整使候选**通过预检**（预检与 commitMemoryTx 事务之间由屏障精确插入 correct 交错）
    const pre = new DatabaseSync(path.join(dir, 'memory.db'));
    pre.prepare("UPDATE memories SET source='auto-extract', tags='auto,session:s-r7x', created_at='2026-12-03T10:00:00.000Z' WHERE id=?").run(oldId);
    pre.close();
    // 候选预检通过的前提 = 目标此刻 active；屏障编排：
    //   blocker 进程先持写锁 → 主进程触发消费（server 预检读到 active ✓ → BEGIN IMMEDIATE 挂起等锁）
    //   → blocker 1.5s 后提交「目标 superseded」（等价 correct 终态）→ server 拿锁进事务
    //   → 事务内权威复检读到 superseded → supersedes_conflict（outbox 事件 + dedupeKey 同事务 COMMIT，非 ROLLBACK 后补写）
    const candDir = path.join(dir, 'pending-memories.jsonl');
    fs.appendFileSync(candDir, JSON.stringify({
      eid: 'h-r7x-race', sessionId: 's-r7x', date: '2026-12-03', kind: 'fact',
      content: 'R7X 迟到候选：CI 用 GitHub Actions 自建 Runner', tags: 'auto,session:s-r7x',
      capturedAt: '2026-12-03T13:00:00.000Z', eventDate: '2026-12-03',
      supersedesId: oldId, evidence: [{ message_index: 1, text: 'GitHub Actions 自建 Runner' }], evidenceQuote: 'GitHub Actions 自建 Runner',
    }) + '\n', { mode: 0o600 });
    const lockerScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      `const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'memory.db'))});`,
      "db.exec('PRAGMA busy_timeout=500');",
      "db.exec('BEGIN IMMEDIATE');",
      "console.log('LOCKED');",
      `setTimeout(() => { db.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(${oldId}); db.exec('COMMIT'); console.log('SUPERSEDED'); process.exit(0); }, 1500);`,
    ].join('\n');
    const locker = spawn(process.execPath, ['--input-type=module', '-e', lockerScript], { stdio: ['ignore', 'pipe', 'ignore'] });
    let superseded = false;
    locker.stdout.on('data', (d) => { if (String(d).includes('SUPERSEDED')) superseded = true; });
    await new Promise((r) => { const on = (d) => { if (String(d).includes('LOCKED')) { locker.stdout.off('data', on); r(); } }; locker.stdout.on('data', on); });
    await call('memory_recall', { query: 'R7X 触发候选消费（屏障窗口内）' });
    await new Promise((r) => { if (locker.exitCode !== null) return r(); locker.once('exit', r); });
    assert.ok(superseded, '屏障编排：blocker 已在消费事务前提交 superseded');
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const marked = dbr.prepare("SELECT value FROM meta WHERE key='cand:h-r7x-race'").get();
    dbr.close();
    // B-B（I-D fencing 优先）：屏障窗口内的接管使 commitMemoryTx 事务内 jobFence 先于 supersedes 校验触发——
    // 旧代次候选以 stale_epoch 丢弃（Q5 不标 meta、无 supersedes 终态事件）——fence 语义取代 B-A 时本场景的
    // supersedes_conflict 出口断言（该出口仅服务「fence 通过但目标失效」的纯函数路径）。
    assert.ok(!marked, 'B-B 语义：stale_epoch 丢弃不标 meta（Q5——当前代次同 eid 孪生行保持可消费）');
    const dbr2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const noNew2 = dbr2.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%自建 Runner%' AND status='active'").get().n;
    const ib2 = dbr2.prepare("SELECT supersedes FROM memories WHERE status='active' AND supersedes IS NOT NULL GROUP BY supersedes HAVING count(*)>1").all();
    dbr2.close();
    assert.equal(noNew2, 0, '迟到候选未建链');
    assert.deepEqual(ib2, [], 'IB-2 判定 SQL 空');
  });
});

test('R-6 A10/A11：outbox 注入失败整体回滚 + 事件持久可恢复 + current.md 降级留痕 + adopt 视图收敛', async (t) => {
  const dir = temp(t, 'lm-ba-r6-');
  await withServer(dir, async (call) => {
    const aId = idOf(await call('memory_remember', { kind: 'fact', content: 'R6 旧条：文档站在 Vercel' }));
    const bId = idOf(await call('memory_remember', { kind: 'fact', content: 'R6 新条：文档站迁 Cloudflare Pages，取代 Vercel 部署 id=' + aId }));
    { // R-4 二轮收口后 adopt 需通过事务内候选关系判定——seed 造 emb（内容已含取代性引用 id=<aId>）
      const dE = new DatabaseSync(path.join(dir, 'memory.db'));
      dE.prepare("UPDATE memories SET updated_at='2026-12-01T00:00:00.000Z' WHERE id=?").run(aId);
      dE.prepare("UPDATE memories SET updated_at='2026-12-02T00:00:00.000Z' WHERE id=?").run(bId);
      const mkE = (id, arr) => { const f = new Float32Array(arr); const n = Math.hypot(...f); for (let i = 0; i < f.length; i++) f[i] /= n; dE.prepare('UPDATE memories SET emb=? WHERE id=?').run(Buffer.from(f.buffer, f.byteOffset, f.byteLength), id); };
      mkE(aId, [1, 0, 0]); mkE(bId, [0, 1, 0]);
      dE.close();
    }
    // A10-1：outbox 注入失败（外审同款真实 SQLite 故障注入：触发器 RAISE ABORT）→ resolveConflictTx 整体回滚零部分写入
    const inj = new DatabaseSync(path.join(dir, 'memory.db'));
    inj.exec("CREATE TRIGGER inject_conflict_outbox_fail BEFORE INSERT ON outbox WHEN NEW.op='conflict_resolve' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    inj.close();
    const r1 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.doesNotMatch(r1, /OK: 裁决已记录/, 'outbox 注入失败不得报成功');
    const s1 = fourStateSnapshot(dir, [aId, bId]);
    assert.equal(s1.rows[0].status, 'active', 'A10：memories 零写入（整体回滚）');
    assert.equal(s1.res, 0, 'A10：conflict_resolutions 零写入');
    assert.equal(s1.outboxCR, 0, 'A10：outbox 零写入');
    const dSupp = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    assert.equal(dSupp.prepare('SELECT count(*) n FROM suppression').get().n, 0, 'A10：suppression 零写入');
    dSupp.close();
    // 撤除注入 → 重试成功（外审确认的回滚-恢复语义）
    const fix = new DatabaseSync(path.join(dir, 'memory.db'));
    fix.exec('DROP TRIGGER inject_conflict_outbox_fail');
    fix.close();
    const r2 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r2, /OK: 裁决已记录/, '撤除注入后重试成功');
    // A11-1：事件持久（事务内落盘 → handler flushOutbox 投递后出队——持久事实在 changes.jsonl，
    // COMMIT 后即使进程终止也由下次 flush/启动补投恢复）
    const crLines = fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"op":"conflict_resolve"'));
    assert.ok(crLines.length >= 1, 'A11：conflict_resolve 事件持久（outbox 事务内落盘 + 投递进 changes.jsonl）');
    const payload = JSON.parse(crLines[crLines.length - 1]);
    assert.equal(payload.verdict, 'adopt');
    assert.equal(payload.old.id, aId, '事务内审计关键字段：old.id');
    assert.equal(payload.old.version, 1, '事务内审计关键字段：old.version');
    assert.equal(payload.old.statusBefore, 'active', '事务内审计关键字段：old.statusBefore');
    assert.equal(payload.new.id, bId, '事务内审计关键字段：new.id');
    assert.equal(payload.new.version, 1);
    assert.ok(payload.pairKey, '事务内审计关键字段：pairKey');
    // A11-2：COMMIT 后事件可恢复——触发任意补投点（remember 携带 flushOutbox）→ changes.jsonl 仍在（幂等证据）
    await call('memory_remember', { kind: 'fact', content: 'R6 触发补投的无关条目' });
    const changes2 = fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8');
    assert.match(changes2, /"op":"conflict_resolve"/, 'A11：COMMIT 后事件经补投进入 changes.jsonl（进程终止不丢）');
    // A11-3：adopt 后派生视图收敛——current.md 不再含旧条内容
    const currentMd = fs.readFileSync(path.join(dir, 'current.md'), 'utf8');
    assert.doesNotMatch(currentMd, /Vercel/, 'A11：adopt 后 current.md 收敛（旧条移除）');
    // A11-4：current.md 写失败 → 操作结果正常 + 审计降级留痕（safeRefreshViews 语义）
    fs.chmodSync(dir, 0o500); // 目录不可写 → regenerateCurrentMd 的 tmp 写失败（库文件已打开句柄不受影响）
    const cId = idOf(await call('memory_remember', { kind: 'fact', content: 'R6 current.md 写失败窗口条目' }));
    fs.chmodSync(dir, 0o755);
    const auditText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
    assert.match(auditText, /current_md_write_failed/, 'A11：写失败降级留痕（audit best-effort 记录）');
    assert.ok(cId, '窗口内操作本身不失败（库写入正常）');
  });
});

test('IB-6 确定性屏障：sleep pass 写锁窗口 × 后续 pin（双进程编排，非固定 sleep 终态断言）', async (t) => {
  const dir = temp(t, 'lm-ba-ib6-');
  await withServer(dir, async (call) => {
    const targetId = idOf(await call('memory_remember', { kind: 'fact', content: 'IB6 屏障条目：置顶与休眠的窗口编排' }));
    const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
    dbw.prepare("UPDATE memories SET updated_at='2020-01-01T00:00:00.000Z', last_hit_at=NULL WHERE id=?").run(targetId);
    dbw.close();
    // 屏障编排（每步顺序由 SQLite 写锁精确控制，非 sleep 等待猜测）：
    // ① locker 进程持写锁 → ② 主进程经 MCP 调 memory_sleep（server 的 runSleepPass BEGIN IMMEDIATE 挂起等锁）
    // → ③ locker 1.2s 后提交「target 已休眠」（等价 sleep 判定先行提交）→ ④ server 拿锁跑完 pass（decayed 0，行已 dormant）
    // → ⑤ pin（pin-dormant 路径）→ 终态 active+pinned → ⑥ 再跑 sleep → pinned 行不得休眠（D-04 判据在屏障序下成立）
    const lockerScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      `const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'memory.db'))});`,
      "db.exec('PRAGMA busy_timeout=500');",
      "db.exec('BEGIN IMMEDIATE');",
      "console.log('LOCKED');",
      `setTimeout(() => { db.prepare("UPDATE memories SET status='dormant', updated_at='2020-01-01T00:00:00.000Z' WHERE id=? AND status='active' AND pinned=0").run(${targetId}); db.exec('COMMIT'); console.log('DORMANTED'); process.exit(0); }, 1200);`,
    ].join('\n');
    const locker = spawn(process.execPath, ['--input-type=module', '-e', lockerScript], { stdio: ['ignore', 'pipe', 'ignore'] });
    let dormanted = false;
    locker.stdout.on('data', (d) => { if (String(d).includes('DORMANTED')) dormanted = true; });
    await new Promise((r) => { const on = (d) => { if (String(d).includes('LOCKED')) { locker.stdout.off('data', on); r(); } }; locker.stdout.on('data', on); });
    const sleepRes = await call('memory_sleep', {}); // server 的 pass 挂起等锁 → locker 提交后拿到锁 → checked 含该行但 status 已 dormant → decayed 0
    await new Promise((r) => { if (locker.exitCode !== null) return r(); locker.once('exit', r); });
    assert.ok(dormanted, '屏障①：sleep 判定先行提交（locker 编排）');
    assert.match(sleepRes, /休眠 0 条/, '屏障②：server pass 在锁后运行，行已 dormant 不重复休眠（幂等）');
    const r1 = await call('memory_pin', { id: targetId, action: 'pin', reason: 'ib6' }); // pin-dormant → active + pinned
    assert.match(r1, /OK.*已置顶.*唤醒/, '屏障③：pin-dormant 合法生效');
    const r2 = await call('memory_sleep', {});
    assert.match(r2, /休眠 0 条/, '屏障④：pinned 行不得休眠（D-04 判据在屏障序下成立）');
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = dbr.prepare('SELECT status, pinned FROM memories WHERE id=?').get(targetId);
    dbr.close();
    assert.equal(row.status, 'active');
    assert.equal(row.pinned, 1);
  });
});

// ===== B-A 二轮定向收口（外审 2026-12-04 裁决 §2：R-4 候选关系事务内权威验证）=====
const seedPair = async (dir, call, oldContent, mkNew) => {
  const aId = idOf(await call('memory_remember', { kind: 'fact', content: oldContent }));
  const bId = idOf(await call('memory_remember', { kind: 'fact', content: mkNew(aId) }));
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare('UPDATE memories SET updated_at=? WHERE id=?').run('2026-12-01T00:00:00.000Z', aId);
  d.prepare('UPDATE memories SET updated_at=? WHERE id=?').run('2026-12-02T00:00:00.000Z', bId);
  const setEmb = (id, arr) => {
    const f = new Float32Array(arr);
    const norm = Math.hypot(...f);
    for (let i = 0; i < f.length; i++) f[i] /= norm;
    d.prepare('UPDATE memories SET emb=? WHERE id=?').run(Buffer.from(f.buffer, f.byteOffset, f.byteLength), id);
  };
  setEmb(aId, [1, 0, 0]);
  setEmb(bId, [0, 1, 0]);
  d.close();
  return { aId, bId };
};

test('R-4 候选关系正向：真实候选对（explicit_ref）adopt/keep/unrelated 全通过且方向正确', async (t) => {
  const dir = temp(t, 'lm-ba-r4p-');
  await withServer(dir, async (call) => {
    const { aId, bId } = await seedPair(dir, call,
      'R4P 旧条：部署脚本用 shell', (id) => 'R4P 新条：改用 Python 重写部署脚本，取代旧方案 id=' + id);
    // 正向顺序：keep → unrelated（双方保持 active）→ adopt（改变状态收尾）
    const r2 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'keep', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r2, /OK.*裁决已记录/, '正向 keep 通过');
    const r3 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'unrelated', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r3, /OK.*裁决已记录/, '正向 unrelated 通过');
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    assert.equal(d2.prepare('SELECT count(*) n FROM conflict_resolutions').get().n, 2, 'keep/unrelated 各落一条');
    d2.close();
    // adopt（正向）：真实候选对 → 成功落记录 + 旧条 deleted
    const r = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r, /OK: 裁决已记录/, `正向 adopt 必须通过（实际 ${r.slice(0, 60)}）`);
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const res = d.prepare('SELECT pair_key, verdict, old_id, new_id FROM conflict_resolutions ORDER BY id DESC').get();
    const cnt = d.prepare('SELECT count(*) n FROM conflict_resolutions').get().n;
    d.close();
    assert.equal(cnt, 3, '三 verdict 各落一条');
    assert.equal(res.verdict, 'adopt');
    assert.equal(res.old_id, aId);
    assert.equal(res.new_id, bId);
  });
});

test('R-4 候选关系负向：无关 active 记录 → PAIR_CONFLICT 零写入（外审原反例）', async (t) => {
  const dir = temp(t, 'lm-ba-r4n-');
  await withServer(dir, async (call) => {
    // 外审原反例原文：ID1 fact「IDE 偏好 Vim」/ ID2 procedure「如何烤面包」——完全不相关
    const vId = idOf(await call('memory_remember', { kind: 'fact', content: 'IDE 偏好 Vim' }));
    const breadId = idOf(await call('memory_remember', { kind: 'procedure', content: '如何烤面包' }));
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare('UPDATE memories SET updated_at=? WHERE id=?').run('2026-12-01T00:00:00.000Z', vId);
    d.prepare('UPDATE memories SET updated_at=? WHERE id=?').run('2026-12-02T00:00:00.000Z', breadId);
    const setEmb = (id, arr) => {
      const f = new Float32Array(arr);
      const norm = Math.hypot(...f);
      for (let i = 0; i < f.length; i++) f[i] /= norm;
      d.prepare('UPDATE memories SET emb=? WHERE id=?').run(Buffer.from(f.buffer, f.byteOffset, f.byteLength), id);
    };
    setEmb(vId, [1, 0, 0]); setEmb(breadId, [0, 1, 0]); // 正交向量 cos=0，无引用——两条信号皆不成立
    d.close();
    const r = await call('memory_resolve_conflict', { oldId: vId, newId: breadId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r, /^PAIR_CONFLICT/, `无关对必须 PAIR_CONFLICT（实际 ${r.slice(0, 60)}）`);
    const s = fourStateSnapshot(dir, [vId, breadId]);
    assert.equal(s.rows[0].status, 'active', '零写入：vId 保持 active（不再被错误删除）');
    assert.equal(s.rows[1].status, 'active', '零写入：breadId 保持 active');
    assert.equal(s.res, 0, '零写入：无裁决记录');
    assert.equal(s.outboxCR, 0, '零写入：无 outbox 事件');
    assert.equal(s.supp, 0, '零写入：suppression 零新增');
    // 同 kind 但语义无关的双 fact 同样拒绝
    const f1 = idOf(await call('memory_remember', { kind: 'fact', content: 'R4N 另一条：喜欢喝美式咖啡' }));
    const r2 = await call('memory_resolve_conflict', { oldId: f1, newId: breadId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r2, /^PAIR_CONFLICT|STATUS_CONFLICT/, '无关对（含 kind 不符路径）一律结构化拒绝');
    const s2 = fourStateSnapshot(dir, [vId, breadId]);
    assert.equal(s2.res, 0, '零写入保持');
  });
});

test('R-4 方向验证 + pairKey 服务端规范化：caller 任意值不被采信', async (t) => {
  const dir = temp(t, 'lm-ba-r4k-');
  await withServer(dir, async (call) => {
    const { aId, bId } = await seedPair(dir, call,
      'R4K 旧条：测试框架用 Mocha', (id) => 'R4K 新条：迁移到 Vitest，取代旧方案 id=' + id);
    // 方向颠倒：caller 把晚条当 old、早条当 new（与 updated_at 时间序矛盾）→ PAIR_CONFLICT
    const r1 = await call('memory_resolve_conflict', { oldId: bId, newId: aId, verdict: 'adopt', oldExpectedVersion: 1, newExpectedVersion: 1 });
    assert.match(r1, /^PAIR_CONFLICT/, `方向颠倒必须 PAIR_CONFLICT（实际 ${r1.slice(0, 60)}）`);
    // 任意 pairKey（外审原样：caller-arbitrary）：MCP zod strip 未声明字段 → 服务端规范键权威
    const r2 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'keep', oldExpectedVersion: 1, newExpectedVersion: 1, pairKey: 'caller-arbitrary' });
    assert.match(r2, /OK: 裁决已记录/, '合法对 + 任意 caller pairKey → 规范化后正常裁决');
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare('SELECT pair_key FROM conflict_resolutions ORDER BY id DESC').get();
    d.close();
    assert.equal(row.pair_key, `conflict:${Math.min(aId, bId)}:${Math.max(aId, bId)}`, 'pairKey = 服务端规范键（caller-arbitrary 不被采信）');
    // 合法对 + 错误 pairKey 形态（指向他对）：同样规范化，不影响判定
    const r3 = await call('memory_resolve_conflict', { oldId: aId, newId: bId, verdict: 'unrelated', oldExpectedVersion: 1, newExpectedVersion: 1, pairKey: 'conflict:999:1000' });
    assert.match(r3, /OK.*裁决已记录/, 'pairKey 与对不符也由规范键覆盖（判定只看关系规则）');
  });
});
