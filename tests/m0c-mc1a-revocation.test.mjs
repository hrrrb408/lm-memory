// MC-1A 定向验收测试（外审令九项）：来源撤销权威——任务级 revocation + 入口/提交边界双检查 + 同源摘要保守失效 + 终态处置。
// 全部真实生产入口（MCP server 子进程 + 实际 SQLite + ingestCandidates/commitMemoryTx/dispatchJob），
// 确定性交错用语句边界屏障 driver（FIX-A 同型，零 sleep 竞态猜测）。历史惯例：seed running 行 = claim 后等价态。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const DRIVER = fileURLToPath(new URL('./fixtures/mc1a-interleave-driver.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };

function makeRpc(child) {
  let nextId = 100;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const msg = JSON.parse(line); const p = pending.get(msg.id); if (p) { pending.delete(msg.id); p(msg); } } catch {}
    }
  });
  child.on('exit', () => { for (const [id, p] of pending) { pending.delete(id); p({ __dead: 'server exited' }); } });
  const request = (method, params, id, timeoutMs) => new Promise((resolve, reject) => {
    pending.set(id, (msg) => { if (msg.__dead) return reject(new Error(msg.__dead)); resolve(msg); });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`rpc timeout: ${method}`)); } }, timeoutMs);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    call(name, args = {}, timeoutMs = 25000) { return request('tools/call', { name, arguments: args }, nextId++, timeoutMs); },
    init(timeoutMs = 20000) { return request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm0c-mc1a', version: '1' } }, 1, timeoutMs); },
  };
}

async function spawnServer(t, dir, env = {}, spawnScript = SERVER) {
  const child = spawn(process.execPath, [spawnScript], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const rpc = makeRpc(child);
  await rpc.init();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { child, rpc };
}
const rpcText = (m) => m?.result?.content?.[0]?.text ?? (m?.error ? `ERR:${JSON.stringify(m.error).slice(0, 120)}` : JSON.stringify(m).slice(0, 120));

// seed：账本 running 行（claim 后等价态）+ active 记忆行（供 forget）
const seedTask = (dir, sid, rev, owner = 'srv-mc1a') => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?, ?, 'running', 1, ?, 1, ?, 0, 0, ?)")
    .run(sid, rev, owner, new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
  d.close();
};
const seedMemory = (dir, sid, rev, content, kind = 'fact', extraTags = '') => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, ?, ?, ?, 'auto-extract', 'active', ?, ?)").run(kind, content, `auto,session:${sid}${extraTags ? ',' + extraTags : ''}`, rev, new Date().toISOString());
  const id = Number(info.lastInsertRowid);
  d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, ?, ?, ?)").run(id, sid, rev, JSON.stringify([{ message_index: 1, text: content }]));
  d.close();
  return id;
};
const seedSummary = (dir, sid, rev, content) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', ?, ?, 'auto-extract', 'active', ?, ?)").run(content, `summary,session:${sid}`, rev, new Date().toISOString());
  const sid2 = Number(info.lastInsertRowid);
  d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, ?, ?, ?)").run(sid2, sid, rev, JSON.stringify([{ message_index: 1, text: content }])); // 统一来源权威：摘要 provenance 指向来源任务（生产 helper 摘要走 :1181 带同款 provenance）
  d.close();
  return sid2;
};
const writeQueue = (dir, rows) => {
  fs.writeFileSync(path.join(dir, 'pending-memories.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');
const CAND = (eid, sid, rev, txt, epoch = 1) => ({ eid, sessionId: sid, kind: 'fact', content: txt, tags: `auto,session:${sid}`, capturedAt: rev, epoch, owner: 'srv-mc1a', evidence: [{ message_index: 1, text: txt }] });
const REV = '2026-12-06T00:00:00.000Z';

// T1 正常对照：未撤销任务全链通过（MC-1A 不得误伤合法链路）
test('MC1A-T1 正常对照：未撤销任务的候选消费全链正常入库', async (t) => {
  const dir = temp(t, 'lm-mc1a-t1-');
  const a = await spawnServer(t, dir);
  seedTask(dir, 's-ok', REV);
  writeQueue(dir, [CAND('mc1a-ok-1', 's-ok', REV, 'MC1A 对照任务正常产出事实')]);
  await a.rpc.call('memory_recall', { query: 'T1 对照消费' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = d.prepare("SELECT status FROM memories WHERE content='MC1A 对照任务正常产出事实'").get();
  d.close();
  assert.ok(row?.status === 'active', `T1：未撤销任务候选应正常入库（实际 ${JSON.stringify(row)}）`);
}, { timeout: 60_000 });

// T2 旧来源精确重放拒绝（现状防线不回退对照）：forget 后同内容不同 eid 候选走 suppression
test('MC1A-T2 旧来源精确重放：forget 后同内容候选被 suppression/撤销双闸拒绝', async (t) => {
  const dir = temp(t, 'lm-mc1a-t2-');
  const a = await spawnServer(t, dir);
  seedTask(dir, 's-t2', REV);
  const id = seedMemory(dir, 's-t2', REV, 'MC1A T2 被遗忘的原始事实内容');
  await a.rpc.call('memory_forget', { id, reason: 'T2 遗忘' });
  writeQueue(dir, [
    CAND('mc1a-t2-replay', 's-t2', REV, 'MC1A T2 被遗忘的原始事实内容'), // 同内容（suppression 命中；eid 不同=新行文本变体前缀不同，此处同内容不同 eid 形态由不同 eid 字段模拟）
    CAND('mc1a-t2-variant', 's-t2', REV, 'MC1A T2 同任务的转述变体文本'), // 同任务不同文本（revocation 命中）
  ]);
  await a.rpc.call('memory_recall', { query: 'T2 重放拒绝触发' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const replayActive = d.prepare("SELECT COUNT(*) n FROM memories WHERE content='MC1A T2 被遗忘的原始事实内容' AND status='active'").get().n; // 原行 tombstone（deleted）不计——只查有效写入
  const variantActive = d.prepare("SELECT COUNT(*) n FROM memories WHERE content='MC1A T2 同任务的转述变体文本' AND status='active'").get().n;
  d.close();
  assert.equal(replayActive, 0, `T2：精确重放零有效写入（active ${replayActive} 条）`);
  assert.equal(variantActive, 0, `T2：同任务转述变体零有效写入（active ${variantActive} 条）`);
}, { timeout: 60_000 });

// T3 同任务不同文本转述拒绝（入口 quarantine + 审计 + 零有效写入 + 非无限弹跳）
test('MC1A-T3 同任务不同文本转述候选：入口隔离 + candidate_source_revoked 审计 + 零落库', async (t) => {
  const dir = temp(t, 'lm-mc1a-t3-');
  const a = await spawnServer(t, dir);
  seedTask(dir, 's-t3', REV);
  const id = seedMemory(dir, 's-t3', REV, 'MC1A T3 被遗忘的原始事实内容');
  await a.rpc.call('memory_forget', { id, reason: 'T3 遗忘' });
  writeQueue(dir, [CAND('mc1a-t3-variant', 's-t3', REV, 'MC1A T3 完全不同的转述变体内容')]);
  await a.rpc.call('memory_recall', { query: 'T3 转述拒绝触发' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = d.prepare("SELECT status FROM memories WHERE content='MC1A T3 完全不同的转述变体内容'").get();
  const meta = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${Buffer.from(JSON.stringify(['s-t3', REV])).toString('base64url')}`);
  d.close();
  assert.ok(!row, `T3：转述候选零有效写入（实际 ${JSON.stringify(row)}）`);
  assert.ok(meta, 'T3：来源撤销权威标记在场（结构化键）');
  assert.ok(auditLog(dir).includes('candidate_source_revoked'), 'T3：candidate_source_revoked 审计在场');
  // 非无限弹跳：候选行被隔离（quarantine），主队列不再滞留
  const q = fs.existsSync(path.join(dir, 'pending-memories.jsonl')) ? fs.readFileSync(path.join(dir, 'pending-memories.jsonl'), 'utf8') : '';
  assert.ok(!q.includes('mc1a-t3-variant'), `T3：候选被隔离不入主队列滞留（主队列残留=${JSON.stringify(q.slice(0, 80))}）`);
}, { timeout: 60_000 });

// T4 claim 后 forget 再返回候选：事务内拒绝（seed running = claim 后等价态；候选已发布在场）
test('MC1A-T4 claim 后 forget：已发布候选在事务内被撤销复检拒绝，账本行终态处置', async (t) => {
  const dir = temp(t, 'lm-mc1a-t4-');
  const a = await spawnServer(t, dir);
  seedTask(dir, 's-t4', REV); // claim 后等价态（running + 有效租约 + epoch=1）
  writeQueue(dir, [CAND('mc1a-t4-published', 's-t4', REV, 'MC1A T4 遗忘前已发布的候选内容')]); // 候选已在队列（=已发布）
  await a.rpc.call('memory_forget', { id: seedMemory(dir, 's-t4', REV, 'MC1A T4 被遗忘的源事实'), reason: 'T4 遗忘' });
  await a.rpc.call('memory_recall', { query: 'T4 返回候选消费' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = d.prepare("SELECT status FROM memories WHERE content='MC1A T4 遗忘前已发布的候选内容'").get();
  const job = d.prepare("SELECT status, last_note FROM extract_jobs WHERE session_id='s-t4' AND revision=?").get(REV);
  d.close();
  assert.ok(!row, `T4：返回候选零有效写入（实际 ${JSON.stringify(row)}）`);
  assert.equal(job?.status, 'failed', `T4：被撤销来源任务明确终态处置（实际 ${JSON.stringify(job)}）`);
  assert.match(job?.last_note ?? '', /source-revoked/, 'T4：终态注记 source-revoked');
}, { timeout: 60_000 });

// T5 forget 与 commit 确定性交错：语句边界屏障（FIX-A 同型）——入口检查后、事务内复检前注入 forget
test('MC1A-T5 确定性交错：入口检查与事务内复检之间注入 forget，提交边界拒绝', async (t) => {
  const dir = temp(t, 'lm-mc1a-t5-');
  const barrier = path.join(dir, 'mc1a-barrier.json'), go = path.join(dir, 'mc1a-go.json');
  const a = await spawnServer(t, dir, { LM_MC1A_BARRIER: barrier, LM_MC1A_GO: go }, DRIVER);
  const b = await spawnServer(t, dir); // forget 执行方（独立事件循环）
  seedTask(dir, 's-t5', REV);
  seedMemory(dir, 's-t5', REV, 'MC1A T5 被遗忘的源事实');
  writeQueue(dir, [CAND('mc1a-t5-race', 's-t5', REV, 'MC1A T5 交错窗口内的候选内容')]);
  const recallP = a.rpc.call('memory_recall', { query: 'T5 交错消费' }, 40000).catch((e) => ({ __err: String(e) }));
  // 等屏障：driver 在「账本轮询语句」边界写 barrier（此时入口 revocation 检查已过、事务未开始）
  for (let i = 0; i < 200 && !fs.existsSync(barrier); i++) await sleep(50);
  assert.ok(fs.existsSync(barrier), 'T5：屏障文件未出现（driver 未命中交错点）');
  const forgetMsg = await b.rpc.call('memory_forget', { id: (new DatabaseSync(path.join(dir, 'memory.db'))).prepare('SELECT id FROM memories LIMIT 1').get()?.id ?? 1, reason: 'T5 交错遗忘' }).catch((e) => ({ __err: String(e) }));
  const forgetText = forgetMsg.__err ?? rpcText(forgetMsg);
  assert.match(forgetText, /OK/, `T5：屏障窗口内 forget 应成功（${forgetText.slice(0, 80)}）`);
  fs.writeFileSync(go, 'go'); // 放行：driver 继续 → 事务内 revocation 复检命中
  await Promise.resolve(recallP);
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = d.prepare("SELECT status FROM memories WHERE content='MC1A T5 交错窗口内的候选内容'").get();
  d.close();
  assert.ok(!row, `T5：确定性交错下候选零有效写入（实际 ${JSON.stringify(row)}）`);
  assert.ok(auditLog(dir).includes('candidate_source_revoked'), 'T5：事务内复检拒绝审计在场');
}, { timeout: 120_000 });

// T6 同源派生摘要保守失效
test('MC1A-T6 同源派生摘要保守失效：forget 事实行，同任务摘要整条失效', async (t) => {
  const dir = temp(t, 'lm-mc1a-t6-');
  const a = await spawnServer(t, dir);
  seedTask(dir, 's-t6', REV);
  seedMemory(dir, 's-t6', REV, 'MC1A T6 被遗忘的源事实');
  const sumId = seedSummary(dir, 's-t6', REV, 'MC1A T6 同任务的会话摘要（含转述）');
  await a.rpc.call('memory_forget', { id: seedMemory(dir, 's-t6', REV, 'MC1A T6 另一条被遗忘事实'), reason: 'T6 遗忘' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const sum = d.prepare('SELECT status FROM memories WHERE id=?').get(sumId);
  d.close();
  assert.equal(sum?.status, 'deleted', `T6：同源摘要保守失效（实际 ${JSON.stringify(sum)}）`);
  assert.ok(/forget_source_revoked.*"invalidatedSummaries":1/.test(auditLog(dir).replace(/\n/g, '')), 'T6：派生失效审计在场（invalidatedSummaries≥1）');
}, { timeout: 60_000 });

// T7 撤销后重启继续生效（revocation 持久化）
test('MC1A-T7 撤销后重启继续生效：新 server 进程消费迟到候选仍拒绝', async (t) => {
  const dir = temp(t, 'lm-mc1a-t7-');
  const a = await spawnServer(t, dir);
  seedTask(dir, 's-t7', REV);
  await a.rpc.call('memory_forget', { id: seedMemory(dir, 's-t7', REV, 'MC1A T7 被遗忘事实'), reason: 'T7 遗忘' });
  a.child.kill('SIGKILL');
  await sleep(200);
  const b = await spawnServer(t, dir); // 全新进程
  writeQueue(dir, [CAND('mc1a-t7-late', 's-t7', REV, 'MC1A T7 重启后的迟到候选')]);
  await b.rpc.call('memory_recall', { query: 'T7 重启消费' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = d.prepare("SELECT status FROM memories WHERE content='MC1A T7 重启后的迟到候选'").get();
  d.close();
  assert.ok(!row, `T7：重启后撤销权威持续生效（实际 ${JSON.stringify(row)}）`);
}, { timeout: 60_000 });

// T8 结构化键分隔符碰撞对照：两个来源任务的撤销互不误伤（FIX-B 同构对照）
test('MC1A-T8 结构化键碰撞对照：a|b/c 与 a/b|c 两任务撤销互不误伤', async (t) => {
  const dir = temp(t, 'lm-mc1a-t8-');
  const a = await spawnServer(t, dir);
  // 任务甲：sid='a|b' rev='c'；任务乙：sid='a' rev='b|c'（encodeJobKey 无歧义——两键不同）
  seedTask(dir, 'a|b', 'c');
  seedTask(dir, 'a', 'b|c');
  const idA = seedMemory(dir, 'a|b', 'c', 'MC1A T8 甲任务被遗忘事实');
  seedMemory(dir, 'a', 'b|c', 'MC1A T8 乙任务存活事实');
  await a.rpc.call('memory_forget', { id: idA, reason: 'T8 只遗忘甲' });
  writeQueue(dir, [
    { eid: 'mc1a-t8-b1', sessionId: 'a', kind: 'fact', content: 'MC1A T8 乙任务迟到候选（不得误拒）', tags: 'auto,session:a', capturedAt: 'b|c', epoch: 1, owner: 'srv-mc1a', evidence: [{ message_index: 1, text: 'x' }] },
  ]);
  await a.rpc.call('memory_recall', { query: 'T8 碰撞对照' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const bRow = d.prepare("SELECT status FROM memories WHERE content='MC1A T8 乙任务迟到候选（不得误拒）'").get();
  const metaA = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${Buffer.from(JSON.stringify(['a|b', 'c'])).toString('base64url')}`);
  const metaB = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${Buffer.from(JSON.stringify(['a', 'b|c'])).toString('base64url')}`);
  d.close();
  assert.ok(metaA && !metaB, `T8：仅甲任务被撤销（甲=${!!metaA} 乙=${!!metaB}）`);
  assert.ok(bRow?.status === 'active', `T8：结构化键无歧义——乙任务候选不得被甲撤销误伤（实际 ${JSON.stringify(bRow)}）`);
}, { timeout: 60_000 });

// T9 重复 forget 幂等 + 事务失败全回滚
test('MC1A-T9 重复 forget 幂等 + 事务失败全回滚（撤销登记零残留）', async (t) => {
  const dir = temp(t, 'lm-mc1a-t9-');
  const barrier = path.join(dir, 'mc1a-barrier.json'), go = path.join(dir, 'mc1a-go.json');
  const a = await spawnServer(t, dir, { LM_MC1A_BARRIER: barrier, LM_MC1A_GO: go, LM_MC1A_FAIL_SUMMARY_INVALIDATE: '1' }, DRIVER);
  seedTask(dir, 's-t9', REV);
  const id = seedMemory(dir, 's-t9', REV, 'MC1A T9 被遗忘事实');
  seedSummary(dir, 's-t9', REV, 'MC1A T9 同任务摘要');
  // ① 事务失败回滚：driver 对「摘要失效 UPDATE」注入异常（fired-once）→ forget 整事务 ROLLBACK
  const forgetMsg = await a.rpc.call('memory_forget', { id, reason: 'T9 回滚注入' }, 40000).catch((e) => ({ __err: String(e) }));
  const forgetText = forgetMsg.__err ?? rpcText(forgetMsg);
  assert.ok(/ERROR|ERR|injected/i.test(forgetText) || forgetText.includes('injected'), `T9：注入异常应使 forget 失败（响应 ${forgetText.slice(0, 80)}）`);
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const rowAfterFail = d.prepare('SELECT status FROM memories WHERE id=?').get(id);
  const metaAfterFail = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${Buffer.from(JSON.stringify(['s-t9', REV])).toString('base64url')}`);
  const sumAfterFail = d.prepare('SELECT status FROM memories WHERE tags LIKE ?').get('summary,session:s-t9%');
  d.close();
  assert.equal(rowAfterFail?.status, 'active', `T9：事务失败全回滚——行保持 active（实际 ${JSON.stringify(rowAfterFail)}）`);
  assert.ok(!metaAfterFail, `T9：撤销登记零残留（实际 ${JSON.stringify(metaAfterFail)}）`);
  assert.equal(sumAfterFail?.status, 'active', `T9：摘要未被部分失效（实际 ${JSON.stringify(sumAfterFail)}）`);
  // ② 正常 forget 后重复 forget：幂等（不重复登记、报状态错误）
  const okText = rpcText(await a.rpc.call('memory_forget', { id, reason: 'T9 正常遗忘' }));
  assert.match(okText, /OK/, `T9：正常 forget 应成功（${okText.slice(0, 60)}）`);
  const againText = rpcText(await a.rpc.call('memory_forget', { id, reason: 'T9 重复遗忘' }));
  assert.match(againText, /ERROR/, `T9：重复 forget 幂等（状态已 deleted 报错，实际 ${againText.slice(0, 60)}）`);
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const metaOnce = d2.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${Buffer.from(JSON.stringify(['s-t9', REV])).toString('base64url')}`);
  d2.close();
  assert.ok(metaOnce, 'T9：撤销标记恰好一份（幂等）');
}, { timeout: 120_000 });
