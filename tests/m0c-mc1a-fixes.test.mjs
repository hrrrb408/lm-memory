// MC-1A 最小整改定向测试（外审令 FIX-MC1A-1/2/3 + 补验 T10）——真实生产入口 + 实际 SQLite。
// F1 函数级反例的 MCP 级等价：撤销分支经 barrier 交错可达（入口检查执行时 revocation 未登记，
// 账本检查语句边界注入 forget 后候选携带 revocation 到达 commitMemoryTx 撤销分支）。
// 层次声明：外审函数级反例的「覆盖已存在 cand:shared」在生产 MCP 入口被「已消费检查」（先于
// commitMemoryTx）结构性前置阻断——本测试的可达红线 = 「旧代次零新增 cand:eid」（markDedupe 新增即红）；
// 零持久化修复后函数级覆盖形态同步消失。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const DRIVER = fileURLToPath(new URL('./fixtures/mc1a-interleave-driver.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const jobKeyB64 = (sid, rev) => Buffer.from(JSON.stringify([String(sid), String(rev)])).toString('base64url');
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');

function makeRpc(child) {
  let nextId = 100;
  const pend = new Map();
  child.stdout.setEncoding('utf8');
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; try { const m = JSON.parse(line); const p = pend.get(m.id); if (p) { pend.delete(m.id); p(m); } } catch {} } });
  child.on('exit', () => { for (const [id, p] of pend) { pend.delete(id); p({ __dead: 'server exited' }); } });
  const request = (method, params, id, tmo) => new Promise((resolve) => { pend.set(id, (m) => resolve(m)); setTimeout(() => { if (pend.has(id)) { pend.delete(id); resolve({ __timeout: method }); } }, tmo); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  return {
    call(name, args = {}, tmo = 30000) { return request('tools/call', { name, arguments: args }, nextId++, tmo); },
    init(tmo = 20000) { return request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc1a-fix', version: '1' } }, 1, tmo); },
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
const rpcText = (m) => m?.result?.content?.[0]?.text ?? (m?.error ? `ERR:${JSON.stringify(m.error).slice(0, 120)}` : JSON.stringify(m ?? {}).slice(0, 120));

const seedTask = (dir, sid, rev, status = 'running') => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?, ?, ?, 1, 'srv-mc1a', 1, ?, 0, 0, ?)")
    .run(sid, rev, status, new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
  d.close();
};
const seedMemory = (dir, sid, rev, content, { tagsConflicts = false, withProvenance = true } = {}) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  const tags = tagsConflicts ? `auto,session:wrong-${sid},session:${sid}` : `auto,session:${sid}`;
  const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', ?, ?, 'auto-extract', 'active', ?, ?)").run(content, tags, rev, new Date().toISOString());
  const id = Number(info.lastInsertRowid);
  if (withProvenance) d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, ?, ?, ?)").run(id, sid, rev, JSON.stringify([{ message_index: 1, text: content }]));
  d.close();
  return id;
};
const CAND = (eid, sid, rev, txt) => JSON.stringify({ eid, sessionId: sid, kind: 'fact', content: txt, tags: `auto,session:${sid}`, capturedAt: rev, epoch: 1, owner: 'srv-mc1a', evidence: [{ message_index: 1, text: 'x' }] });

// F1 · 撤销分支零持久化（barrier 交错可达）
test('FIX-MC1A-1 撤销分支零持久化（barrier 交错可达）：零新增 cand:eid + 已存在标记不覆盖 + 零落库不弹跳', async (t) => {
  const dir = temp(t, 'lm-mc1af1-');
  const barrier = path.join(dir, 'barrier.json'), go = path.join(dir, 'go.json');
  const a = await spawnServer(t, dir, { LM_MC1A_BARRIER: barrier, LM_MC1A_GO: go }, DRIVER);
  const b = await spawnServer(t, dir);
  const REV = '2026-12-06T00:00:00.000Z';
  seedTask(dir, 's-a1', REV);
  seedMemory(dir, 's-a1', REV, 'F1 任务A被遗忘事实');
  // 任务 B 的处置标记预置：cand:shared = jobKeyB（外审反例「合法独立任务B已具有 cand:shared」——
  // 生产入口下该标记使同 eid 候选被「已消费检查」前置拦截，覆盖形态仅在函数级可达——层次声明见头注）
  const jobKeyB = jobKeyB64('sidB', 'revB');
  { const d = new DatabaseSync(path.join(dir, 'memory.db')); d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:shared', ?)").run(jobKeyB); d.close(); }
  fs.writeFileSync(path.join(dir, 'pending-memories.jsonl'), CAND('new-eid', 's-a1', REV, 'F1 任务A迟到候选') + '\n');
  const recallP = a.rpc.call('memory_recall', { query: 'F1 交错触发' }, 40000).catch((e) => ({ __err: String(e) }));
  for (let i = 0; i < 200 && !fs.existsSync(barrier); i++) await sleep(50);
  assert.ok(fs.existsSync(barrier), 'F1：屏障文件未出现（driver 未命中交错点）');
  const fmsg = await b.rpc.call('memory_forget', { id: (new DatabaseSync(path.join(dir, 'memory.db'))).prepare('SELECT id FROM memories LIMIT 1').get()?.id ?? 1, reason: 'F1 交错遗忘' });
  assert.match(fmsg.__err ?? rpcText(fmsg), /OK/, 'F1：屏障窗口内 forget 成功');
  fs.writeFileSync(go, 'go');
  await Promise.resolve(recallP);
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const newEid = d.prepare("SELECT value FROM meta WHERE key='cand:new-eid'").get();
  const shared = d.prepare("SELECT value FROM meta WHERE key='cand:shared'").get();
  const rows = d.prepare("SELECT COUNT(*) n FROM memories WHERE content LIKE 'F1 任务A迟到候选%' AND status='active'").get().n;
  d.close();
  const q = fs.existsSync(path.join(dir, 'pending-memories.jsonl')) ? fs.readFileSync(path.join(dir, 'pending-memories.jsonl'), 'utf8') : '';
  // 红灯（9a7a8f0）：撤销分支 markDedupe('cand:new-eid', jobKeyA) 新增处置标记（零副作用契约被击穿）
  assert.ok(!newEid, `F1：旧代次零新增 cand:eid——撤销分支不得产生处置副作用（实际 ${JSON.stringify(newEid)}）`);
  assert.equal(shared?.value, jobKeyB, `F1：已存在标记（任务B）不被触碰（实际 ${JSON.stringify(shared?.value)}）`);
  assert.equal(rows, 0, `F1：被撤销来源候选零有效写入（active ${rows}）`);
  assert.ok(!q.includes('new-eid'), `F1：候选被终态消费不弹跳（主队列残留 ${JSON.stringify(q.slice(0, 60))}）`);
}, { timeout: 90_000 });

// F2 · 来源身份 provenance 权威（多标签错撤反例）
test('FIX-MC1A-2 来源身份 provenance 权威：多 session 标签+provenance 冲突时不误撤、不逃逸', async (t) => {
  const dir = temp(t, 'lm-mc1af2-');
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 'wrong', REV);
  seedTask(dir, 'actual', REV);
  const id = seedMemory(dir, 'actual', REV, 'F2 多标签冲突的源事实', { tagsConflicts: true });
  await a.rpc.call('memory_forget', { id, reason: 'F2 遗忘' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const revActual = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('actual', REV)}`);
  const revWrong = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('wrong', REV)}`);
  const jobActual = d.prepare("SELECT status FROM extract_jobs WHERE session_id='actual' AND revision=?").get(REV);
  const jobWrong = d.prepare("SELECT status FROM extract_jobs WHERE session_id='wrong' AND revision=?").get(REV);
  d.close();
  assert.ok(revActual, 'F2：provenance 权威——actual 来源正确登记撤销');
  assert.equal(jobActual?.status, 'failed', `F2：actual 任务正确终态处置（实际 ${JSON.stringify(jobActual)}）`);
  assert.ok(!revWrong, `F2：Agent 可自填的伪标签（wrong）不得作为撤销权威（实际 ${JSON.stringify(revWrong)}）`);
  assert.equal(jobWrong?.status, 'running', `F2：wrong 任务不被错撤（实际 ${JSON.stringify(jobWrong)}）`);
}, { timeout: 60_000 });

// F3 · 同源休眠摘要保守失效（dormant 覆盖）+ 吸收态守卫 + 对照
test('FIX-MC1A-3 同源休眠摘要失效：dormant 摘要同步失效 + Wake 不得复活 + 对照不误伤', async (t) => {
  const dir = temp(t, 'lm-mc1af3-');
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 's-f3', REV);
  seedTask(dir, 's-other', '2026-12-07T01:00:00.000Z');
  const id = seedMemory(dir, 's-f3', REV, 'F3 被遗忘源事实');
  { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const s3 = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'F3 同任务休眠摘要', 'summary,session:s-f3', 'auto-extract', 'dormant', ?, ?)").run(REV, new Date().toISOString());
    d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, 's-f3', ?, ?)").run(Number(s3.lastInsertRowid), REV, JSON.stringify([{ message_index: 1, text: 'x' }])); // 统一来源权威：摘要 provenance 指向来源任务
    d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'F3 其它任务摘要对照', 'summary,session:s-other', 'auto-extract', 'active', '2026-12-07T01:00:00.000Z', ?)").run(new Date().toISOString());
    d.close(); }
  await a.rpc.call('memory_forget', { id, reason: 'F3 遗忘' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const dormantSum = d.prepare("SELECT status FROM memories WHERE content='F3 同任务休眠摘要'").get();
  const otherSum = d.prepare("SELECT status FROM memories WHERE content='F3 其它任务摘要对照'").get();
  const deadSumId = d.prepare("SELECT id FROM memories WHERE content='F3 同任务休眠摘要'").get()?.id;
  d.close();
  assert.equal(dormantSum?.status, 'deleted', `F3：dormant 摘要同步失效（实际 ${JSON.stringify(dormantSum)}）`);
  assert.equal(otherSum?.status, 'active', `F3：其它未撤销任务对照不误伤（实际 ${JSON.stringify(otherSum)}）`);
  const wakeText = rpcText(await a.rpc.call('memory_pin', { id: deadSumId, action: 'wake' }));
  assert.match(wakeText, /SKIP|ERROR/, `F3：Wake 不得复活已失效摘要（${wakeText.slice(0, 60)}）`); // 快速路径 SKIP（deleted 非 dormant）/吸收态 ERROR——行为面均未复活
  const d3 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const afterWake = d3.prepare("SELECT status FROM memories WHERE id=?").get(deadSumId);
  d3.close();
  assert.equal(afterWake?.status, 'deleted', `F3：Wake 后行态保持 deleted（实际 ${JSON.stringify(afterWake)}）——零复活的行为级判定`);
}, { timeout: 60_000 });

// T10 补验：真实 ledgerClaim 后 forget + 撤销任务派发拒绝
test('T10 真实 claim 后 forget：撤销任务派发被入口拒绝（dispatch_source_revoked_skipped）', async (t) => {
  const dir = temp(t, 'lm-mc1at10-');
  writeConfigSource(dir, { allowRemote: true }); // 授权门放行（否则 dispatch_blocked_unauthorized 前置拦截）
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 's-t10', REV, 'pending');
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  fs.writeFileSync(path.join(jd, 's-t10.json'), JSON.stringify({ sessionId: 's-t10', rev: REV, date: '2026-12-08', texts: ['T10 输入文本'] }));
  fs.writeFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-t10', rev: REV, jobFile: 's-t10.json' }) + '\n');
  await a.rpc.call('memory_recall', { query: 'T10 真实派发触发' });
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const claimed = d0.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-t10'").get();
  const claimedEvt = d0.prepare("SELECT COUNT(*) n FROM outbox WHERE op='extract_claimed'").get().n;
  const claimedHot = fs.existsSync(path.join(dir, 'changes.jsonl')) ? fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8').includes('extract_claimed') : false; // flushOutbox 投递后清空 outbox——热流文件 changes.jsonl 为投递终点
  d0.close();
  assert.equal(claimed?.status, 'running', `T10：真实 ledgerClaim 发生（实际 ${JSON.stringify(claimed)}）`);
  assert.ok(claimedEvt >= 1 || claimedHot, `T10：extract_claimed 事件在场（outbox ${claimedEvt} / 热流 ${claimedHot}）`);
  // forget 该任务先前产出的记忆行（seed——helper 无 LLM 配置不产出，行由 fixture 直接 seed；语义=forget 任务既有产物 → 来源撤销）
  const d1 = new DatabaseSync(path.join(dir, 'memory.db'));
  const memInfo = d1.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'T10 既有记忆（任务先前产物）', 'auto,session:s-t10', 'auto-extract', 'active', ?, ?)").run(REV, new Date().toISOString());
  const memId = Number(memInfo.lastInsertRowid);
  d1.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, 's-t10', ?, ?)").run(memId, REV, JSON.stringify([{ message_index: 1, text: 'x' }]));
  d1.close();
  await a.rpc.call('memory_forget', { id: memId, reason: 'T10 遗忘' });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-t10', rev: REV, jobFile: 's-t10.json' }) + '\n');
  await a.rpc.call('memory_recall', { query: 'T10 撤销后派发触发' });
  assert.ok(auditLog(dir).includes('dispatch_source_revoked_skipped'), 'T10：撤销任务派发入口拒绝审计在场');
}, { timeout: 60_000 });
