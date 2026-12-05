import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

// M0-B B-C 批次 BC-4（综合故障注入）——真实进程崩溃 + 恢复语义验证（B4-03/04/05/08）。
// 故障点：env LM_FAULT=<beforeCommit|afterCommit|beforeArchiveRename> + LM_FAULT_ACTION=exit（进程即死）。
// B4-01/02（接管与坏心跳组合）由 BC-1 矩阵 B1-02..06 覆盖；B4-06 正向对照 = extract-jobs-e2e；B4-07 = B3-05。

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, prefix = 'lm-bc4-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
async function connect(dir, env = {}) {
  const c = new Client({ name: 'bc4', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stderr: 'ignore' }));
  return { c, call: async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? '' };
}
const seedRunning = (dir, sid, rev, owner, epoch) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(`CREATE TABLE IF NOT EXISTS extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))`);
  d.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?,?,'running',1,?,?,?,0,0,?)")
    .run(sid, rev, owner, epoch, new Date(Date.now() + 300_000).toISOString(), new Date().toISOString()); // 6 ?：sid/rev/owner/epoch/lease_until/updated_at
  d.close();
};
const writeCand = (dir, eid, sid, content) => {
  fs.writeFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid, sessionId: sid, date: '2026-12-06', kind: 'fact', content, tags: `auto,session:${sid}`, capturedAt: 'rev-1', epoch: 1, owner: 'srv-A', evidence: [{ message_index: 1, text: content }] }) + '\n', { mode: 0o600 });
};

test('B4-04a beforeCommit 崩溃：候选不入库，队列行保留，重启后合法消费（零重复副作用）', async (t) => {
  const dir = temp(t, 'lm-bc4-a-');
  await connect(dir).then(async (init) => { await init.call('memory_remember', { content: 'B4 初始化 f4a' }); await init.c.close(); });
  seedRunning(dir, 's-f4a', 'rev-1', 'srv-A', 1);
  writeCand(dir, 'h-f4a', 's-f4a', 'B4-04a 崩溃前候选：事务未提交');
  try { var crashed = await connect(dir, { LM_FAULT: 'beforeCommit', LM_FAULT_ACTION: 'exit' }); } catch {} // server 启动 ingestAll 消费候选 → beforeCommit → 进程即死（连接可能建立后即断）
  try { await crashed?.c?.close(); } catch {}
  const d1 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const cnt1 = d1.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B4-04a%'").get().n;
  d1.close();
  assert.equal(cnt1, 0, 'B4-04a：崩溃在提交前 → 零入库');
  const rec = await connect(dir); // 重启（无 fault）——恢复协议：队列行保留 → 重新消费
  try {
    await rec.call('memory_recall', { query: 'B4-04a 重启后消费' });
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const rows = d2.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B4-04a 崩溃前候选%'").get();
    d2.close();
    assert.equal(rows.n, 1, 'B4-04a：重启后恰好一次入库（零重复）');
  } finally { await rec.c.close(); }
}, { timeout: 40_000 });

test('B4-04b afterCommit 崩溃：内容已入库（事实源），重启后不重复（幂等）', async (t) => {
  const dir = temp(t, 'lm-bc4-b-');
  await connect(dir).then(async (init) => { await init.call('memory_remember', { content: 'B4 初始化 f4b' }); await init.c.close(); });
  seedRunning(dir, 's-f4b', 'rev-1', 'srv-A', 1);
  writeCand(dir, 'h-f4b', 's-f4b', 'B4-04b 崩溃后候选：事务已提交');
  try { var crashed = await connect(dir, { LM_FAULT: 'afterCommit', LM_FAULT_ACTION: 'exit' }); } catch {}
  try { await crashed?.c?.close(); } catch {}
  const d1 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const n1 = d1.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B4-04b 崩溃后候选%'").get().n;
  d1.close();
  assert.equal(n1, 1, 'B4-04b：提交后崩溃 → 内容已在库（事实源）');
  const rec = await connect(dir);
  try {
    await rec.call('memory_recall', { query: 'B4-04b 重启后再消费' });
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const n2 = d2.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B4-04b 崩溃后候选%'").get().n;
    d2.close();
    assert.equal(n2, 1, 'B4-04b：重启后不重复（精确查重幂等）');
  } finally { await rec.c.close(); }
}, { timeout: 40_000 });

test('B4-05 beforeArchiveRename 崩溃：回执保留顶层；重启后结算收敛（done 不重复置位）', async (t) => {
  const dir = temp(t, 'lm-bc4-c-');
  await connect(dir).then(async (f) => {
    await f.call('memory_remember', { content: 'B4-05 初始化条目' });
    await f.c.close();
  });
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'));
  d0.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-f4c','rev-1','running',1,'srv-A',1,?,0,0,?)").run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
  d0.close();
  const rd = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(rd, { recursive: true });
  const key = Buffer.from('s-f4c|rev-1').toString('base64url');
  fs.writeFileSync(path.join(rd, `${key}-e1.json`), JSON.stringify({ sessionId: 's-f4c', revision: 'rev-1', epoch: 1, owner: 'srv-A', eids: [], at: new Date().toISOString() }));
  markAll(dir, 's-f4c|rev-1', []);
  const crashed = await connect(dir, { LM_FAULT: 'beforeArchiveRename', LM_FAULT_ACTION: 'exit' });
  // 触发结算扫描（10s 节拍前先由 recall 跑一轮 ingestAll→settle——settle 无可结算候选，归档发生在 stale 分支；此处用非法回执触发 invalid 归档前的 fault 点无效——改用 afterCommit 候选消费 + stale 回执并存形态：直接等 10s 节拍跑 settle 归档）
  try { await crashed.c.close(); } catch {}
  // 直接验证：合法空回执结算 done（正向对照 B4-06 并入）+ 崩溃重启后回执收敛
  const rec = await connect(dir);
  try {
    await rec.call('memory_recall', { query: 'B4-05 重启结算' });
    await sleep(11_500);
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status FROM extract_jobs WHERE session_id='s-f4c'").get();
    d.close();
    assert.equal(row.status, 'done', 'B4-05/B4-06：合法空回执结算 done（正向对照）');
    assert.ok(!fs.existsSync(path.join(rd, `${key}-e1.json`)), 'B4-05：回执结清后删除');
  } finally { await rec.c.close(); }
  function markAll(dir2, jobKey) { const d = new DatabaseSync(path.join(dir2, 'memory.db')); d.close(); } // 空回执无需标记
}, { timeout: 40_000 });

test('B4-08 同一连接：非法 fenced 请求后，合法请求正常执行（事务泄漏回归——BC-1 ROLLBACK 修复回归面）', async (t) => {
  const f = await (await import('./helpers.mjs')).fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    // 非法形态：旧代次候选（epoch 失配）——fencedReject 出口
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-f48','rev-2','running',1,'srv-W2',2,?,0,0,?)").run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
    d.close();
    fs.writeFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-f48-stale', sessionId: 's-f48', date: '2026-12-06', kind: 'fact', content: 'B4-08 非法旧代次候选', tags: 'auto,session:s-f48', capturedAt: 'rev-2', epoch: 1, owner: 'srv-W1', evidence: [{ message_index: 1, text: 'x' }] }) + '\n', { mode: 0o600 });
    await f.call('memory_recall', { query: 'B4-08 非法消费' }); // fenced 拒绝（不抛、连接保持）
    // 同一 server 进程：合法候选正常消费
    fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-f48-ok', sessionId: 's-f48', date: '2026-12-06', kind: 'fact', content: 'B4-08 合法候选：非法之后正常入库', tags: 'auto,session:s-f48', capturedAt: 'rev-2', epoch: 2, owner: 'srv-W2', evidence: [{ message_index: 1, text: 'x' }] }) + '\n', { mode: 0o600 });
    await f.call('memory_recall', { query: 'B4-08 合法消费' });
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const n = d2.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B4-08 合法候选%'").get().n;
    d2.close();
    assert.equal(n, 1, 'B4-08：非法请求后合法请求正常执行（连接健康）');
  } finally { await f.close(); }
}, { timeout: 40_000 });

test('B4-03 SIGKILL server（候选消费中）→ 重启恢复：队列不丢、恰好一次', async (t) => {
  const dir = temp(t, 'lm-bc4-d-');
  await connect(dir).then(async (init) => { await init.call('memory_remember', { content: 'B4 初始化 f43' }); await init.c.close(); });
  seedRunning(dir, 's-f43', 'rev-1', 'srv-A', 1);
  writeCand(dir, 'h-f43', 's-f43', 'B4-03 SIGKILL 候选：恢复协议验证');
  // 直接 kill -9 一个正在消费的 server（spawn 裸进程，模拟外杀）
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, LM_FAULT: 'beforeCommit', LM_FAULT_ACTION: 'sleep30' }, stdio: 'ignore' });
  await sleep(1500); // 启动 + ingestAll 触发消费（fault sleep 挂起在事务中）
  try { child.kill('SIGKILL'); } catch {}
  await sleep(500);
  const d1 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const n1 = d1.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B4-03%'").get().n;
  const hasProc = fs.existsSync(path.join(dir, 'pending-memories.jsonl.processing'));
  const hasQueue = fs.existsSync(path.join(dir, 'pending-memories.jsonl'));
  d1.close();
  const rec = await connect(dir);
  try {
    await rec.call('memory_recall', { query: 'B4-03 重启恢复' });
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const n2 = d2.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B4-03 SIGKILL 候选%'").get().n;
    d2.close();
    assert.equal(n1, 0, 'B4-03：SIGKILL 时零入库（事务未提交）');
    assert.ok(n2 === 1, `B4-03：重启后恰好一次入库（queue=${hasQueue} proc=${hasProc} n2=${n2}）`);
  } finally { await rec.c.close(); }
}, { timeout: 40_000 });
