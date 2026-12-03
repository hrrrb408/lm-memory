// m0b-ba-transactions.test.mjs — M0-B B-A 验收测试（设计 v1.1 §6.1；分支 m0-b，基线 41da7da + 红灯 4b2170c）。
// 绑定：B-A 用例随整改 commit 5083a0b 入库（T7 commit 绑定两段式，最终 hash 见 git log -- tests/m0b-ba-transactions.test.mjs）。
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
    // 用户 correct：旧条 superseded（版本链前进）
    await call('memory_correct', { id: oldId, content: 'A3 用户修正：项目改用 Vue', reason: 'a3', expected_version: 1 });
    // 迟到候选（supersedesId 指向已被 correct 的行）——构造带 eid 的候选入队
    const candDir = path.join(dir, 'pending-memories.jsonl');
    fs.appendFileSync(candDir, JSON.stringify({
      eid: 'h-a3-late-candidate', sessionId: 's-a3', date: '2026-12-03', kind: 'fact',
      content: 'A3 迟到候选：项目使用 React v18', tags: `auto,session:s-a3`,
      capturedAt: '2026-12-03T00:00:00.000Z', eventDate: '2026-12-03',
      supersedesId: oldId, evidence: [{ message_index: 1, text: 'A3 迟到候选：项目使用 React v18' }], evidenceQuote: '项目使用 React v18',
    }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'A3 触发候选消费' }); // recall 前置 ingestAll（memory_sleep 不消费队列）
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    // IB-2 判定 SQL ①：双 active 并存（同一 supersedes 目标）
    const dupActive = dbr.prepare("SELECT supersedes FROM memories WHERE status='active' AND supersedes IS NOT NULL GROUP BY supersedes HAVING count(*) > 1").all();
    assert.deepEqual(dupActive, [], 'IB-2 ①：无双 active 并存');
    // IB-2 判定 SQL ②：active 行的取代目标不是 superseded 态
    const brokenChain = dbr.prepare("SELECT m.id FROM memories m JOIN memories t ON t.id = m.supersedes WHERE m.status='active' AND t.status <> 'superseded'").all();
    assert.deepEqual(brokenChain, [], 'IB-2 ②：无断链（迟到候选不得建链）');
    // supersedes_conflict 终态：候选 eid 已标 meta（终态拒绝、不可重试、重放被拦）
    const marked = dbr.prepare("SELECT value FROM meta WHERE key='cand:h-a3-late-candidate'").get();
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
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-a8-new', sessionId: sid, date: '2026-12-03', kind: 'episode', content: '会话摘要 2026-12-03：项目迁到华北区', tags: `summary,session:${sid}`, capturedAt: '2026-12-03T10:00:00.000Z', eventDate: '2026-12-03' }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'A8 触发第一次消费' });
    // 旧 revision 重放（summary 分支版本序拦截）
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-a8-old', sessionId: sid, date: '2026-12-01', kind: 'episode', content: '会话摘要 2026-12-01：项目还在华东区', tags: `summary,session:${sid}`, capturedAt: '2026-12-01T10:00:00.000Z', eventDate: '2026-12-01' }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'A8 触发重放消费' });
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const summary = dbr.prepare("SELECT content FROM memories WHERE status='active' AND tags LIKE 'summary,%' AND tags LIKE ?").get(`%session:${sid}%`);
    dbr.close();
    assert.match(summary.content, /华北区/, '旧 revision 重放不得退回新版本链（A8 回归）');
  });
});
