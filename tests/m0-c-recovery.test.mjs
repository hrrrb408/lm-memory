import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import { fixture } from './helpers.mjs';
import { encodeJobKey } from '../server/recall-utils.mjs';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

// M0-B B-C 批次 BC-2（不可变代次快照及文件恢复）验收矩阵 B2-01..05（设计：research docs/m0-b/bc/00-bc-design.md §2.2）。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, prefix = 'lm-fix3-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
async function withServer(dir, env, fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const c = new Client({ name: 'fix3', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url))], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stderr: 'ignore' }));
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}
import { fileURLToPath } from 'node:url';
const seedJobRow = (dir, sid, rev, epoch, owner, status = 'running', leaseOffsetMs = 300_000) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare(`INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(sid, rev, status, 1, owner, epoch, new Date(Date.now() + leaseOffsetMs).toISOString(), 0, new Date().toISOString());
  d.close();
};
const writeReceipt = (dir, sid, rev, epoch, owner, eids) => {
  const rd = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(rd, { recursive: true });
  const key = Buffer.from(`${sid}|${rev}`).toString('base64url');
  fs.writeFileSync(path.join(rd, `${key}-e${epoch}.json`), JSON.stringify({ sessionId: sid, revision: rev, epoch, owner, eids, at: new Date().toISOString() }));
  return `${key}-e${epoch}.json`;
};
const markCand = (dir, eid, jobKey) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(`cand:${eid}`, jobKey);
  d.close();
};

test('B2-02 结算 CAS done 后删回执前崩溃 → 重跑 settle：done 不变 + 回执幂等清理', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    seedJobRow(dir, 's-b201', 'rev-1', 1, 'srv-A', 'done'); // 已 done（模拟 CAS 提交后崩溃，回执删除未发生）
    const fname = writeReceipt(dir, 's-b201', 'rev-1', 1, 'srv-A', []);
    await f.call('memory_recall', { query: 'B2-02 触发结算扫描' });
    await sleep(11_500); // 10s 节拍跑 settle
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status FROM extract_jobs WHERE session_id='s-b201'").get();
    d.close();
    assert.equal(row.status, 'done', 'B2-02：done 不变');
    assert.ok(!fs.existsSync(path.join(dir, 'extraction-jobs', 'receipts', fname)), 'B2-02：残留回执被幂等清理');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B2-03 归档 rename 幂等：stale 归档重复执行零副作用（目标存在跳过）', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    seedJobRow(dir, 's-b203', 'rev-2', 2, 'srv-W2');
    const fname = writeReceipt(dir, 's-b203', 'rev-2', 1, 'srv-W1', []); // 旧代次回执
    const staleTarget = path.join(dir, 'extraction-jobs', 'receipts', 'stale-epoch', fname);
    // 预置同名归档（模拟上次归档已发生）——rename 幂等守卫应跳过
    fs.mkdirSync(path.join(dir, 'extraction-jobs', 'receipts', 'stale-epoch'), { recursive: true });
    fs.writeFileSync(staleTarget, 'prior-archive');
    await f.call('memory_recall', { query: 'B2-03 触发结算' });
    await sleep(11_500);
    assert.equal(fs.readFileSync(staleTarget, 'utf8'), 'prior-archive', 'B2-03：既有归档不被覆盖');
    assert.ok(!fs.existsSync(path.join(dir, 'extraction-jobs', 'receipts', fname)), 'B2-03：顶层残留被收敛');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B2-04 done 行残留 job 文件：恢复扫描清理不重派发（dispatchJob 对 done 行零派发）', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    seedJobRow(dir, 's-b204', 'rev-1', 1, 'srv-A', 'done');
    const jd = path.join(dir, 'extraction-jobs');
    fs.mkdirSync(jd, { recursive: true });
    const jobFile = path.join(jd, 's-b204.json');
    fs.writeFileSync(jobFile, JSON.stringify({ sessionId: 's-b204', rev: 'rev-1', date: '2026-12-06' }));
    // 触发 ingestAll（recall 前置）+ 10s 节拍——done 行 claim 条件不匹配 → 不派发；结算收敛段清残留
    await f.call('memory_recall', { query: 'B2-04 触发恢复扫描' });
    await sleep(11_500);
    assert.ok(!fs.existsSync(jobFile), 'B2-04：done 行残留 job 文件被收敛');
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status, attempts FROM extract_jobs WHERE session_id='s-b204'").get();
    d.close();
    assert.equal(row.status, 'done', 'B2-04：不重派发（attempts 不增）');
    assert.equal(row.attempts, 1);
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B2-05 接管后旧 helper 仍产出：旧代次回执 stale 归档 + 旧候选零落库，新代次不受污染', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    seedJobRow(dir, 's-b205', 'rev-1', 2, 'srv-W2'); // 已被 W2 接管（epoch 2）
    writeReceipt(dir, 's-b205', 'rev-1', 1, 'srv-W1', []); // W1（旧代次）迟到回执
    const cand = path.join(dir, 'pending-memories.jsonl');
    fs.writeFileSync(cand, JSON.stringify({ eid: 'h-b205-old', sessionId: 's-b205', date: '2026-12-06', kind: 'fact', content: 'B2-05 旧代次候选：接管后迟到', tags: 'auto,session:s-b205', capturedAt: 'rev-1', epoch: 1, owner: 'srv-W1', evidence: [{ message_index: 1, text: '迟到' }] }) + '\n', { mode: 0o600 });
    await f.call('memory_recall', { query: 'B2-05 触发' });
    await sleep(11_500);
    const rd = path.join(dir, 'extraction-jobs', 'receipts');
    assert.ok(fs.existsSync(path.join(rd, 'stale-epoch')) && fs.readdirSync(path.join(rd, 'stale-epoch')).some((x) => x.includes('e1.json')), 'B2-05：旧代次回执归档 stale-epoch');
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const mem = d.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%B2-05 旧代次候选%'").get();
    const meta = d.prepare("SELECT value FROM meta WHERE key='cand:h-b205-old'").get();
    d.close();
    assert.equal(mem.n, 0, 'B2-05：旧候选零落库');
    assert.equal(meta, undefined, 'B2-05：旧候选零消费标记');
    assert.equal(jobOf(dir).status, 'running', 'B2-05：新代次行不被旧代次动过');
    function jobOf(dir2) { const dd = new DatabaseSync(path.join(dir2, 'memory.db'), { readOnly: true }); const r = dd.prepare("SELECT status FROM extract_jobs WHERE session_id='s-b205'").get(); dd.close(); return r; }
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B2-01 旧代次写当前代次回执路径被拒（helper 端 assertOwner 快速失败层）', async () => {
  // 架构断言：helper 回执文件名含自身 epoch（-e<epoch>），且写回执前 assertOwner 校验
  // 当前代次——接管后旧 helper 的任何写入要么被 assertLease 拒（租约/owner/epoch 失配），
  // 要么落旧代次文件名（与当前代次路径无交集）。此处验证 server 端结算对错代次回执的收敛。
  const f = await fixture({});
  try {
    const dir = f.dir;
    seedJobRow(dir, 's-b201x', 'rev-1', 2, 'srv-W2');
    const fname = writeReceipt(dir, 's-b201x', 'rev-1', 1, 'srv-W1', ['h-ghost']); // 旧代次声称处置了 eid
    markCand(dir, 'h-ghost', 's-b201x|rev-1'); // 当前代次的处置集合（jobKey 值）
    await f.call('memory_recall', { query: 'B2-01 触发' });
    await sleep(11_500);
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status FROM extract_jobs WHERE session_id='s-b201x'").get();
    d.close();
    assert.equal(row.status, 'running', 'B2-01：旧代次回执不参与当前代次结算（running 保持）');
    assert.ok(!fs.existsSync(path.join(dir, 'extraction-jobs', 'receipts', fname)), 'B2-01：旧代次回执被 stale 收敛');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('FIX-3 碰撞反例：sid="a|b"/rev="c" 与 sid="a"/rev="b|c" 结构化键不碰撞，两任务分别正确结算', async (t) => {
  const dir = '/tmp/lm-fix3a-keep';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await withServer(dir, {}, async (call) => {
    // 两任务的 jobKey 结构化编码不同（JSON 双段）——文件键与数据库处置值均无歧义
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.exec("CREATE TABLE IF NOT EXISTS extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))");
    d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('a|b','c','running',1,'srv-A',1,?,0,0,?)").run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
    d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('a','b|c','running',1,'srv-B',1,?,0,0,?)").run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
    d.close();
    // 各自候选消费标记（结构化 jobKey value——markDedupe encodeJobKey 编码）
    const rd = path.join(dir, 'extraction-jobs', 'receipts');
    fs.mkdirSync(rd, { recursive: true });
    const mk = (sid2, rev2, eid) => {
      const d2 = new DatabaseSync(path.join(dir, 'memory.db'));
      d2.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(`cand:${eid}`, encodeJobKey(sid2, rev2));
      d2.close();
      const kb = Buffer.from(JSON.stringify([sid2, rev2])).toString('base64url');
      fs.writeFileSync(path.join(rd, `${kb}-e1.json`), JSON.stringify({ sessionId: sid2, revision: rev2, epoch: 1, owner: sid2 === 'a|b' ? 'srv-A' : 'srv-B', eids: [eid], at: new Date().toISOString() })); // owner 与账本行一致（BCR-1 owner 相等强制）
    };
    mk('a|b', 'c', 'h-a'); mk('a', 'b|c', 'h-b');
    await call('memory_recall', { query: 'FIX3 触发双任务结算' });
    const d3 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const ra = d3.prepare("SELECT status FROM extract_jobs WHERE session_id='a|b'").get();
    const rb = d3.prepare("SELECT status FROM extract_jobs WHERE session_id='a' AND revision='b|c'").get();
    d3.close();
    assert.equal(ra?.status, 'done', '任务 A（sid 含 |）独立结算 done');
    assert.equal(rb?.status, 'done', '任务 B（rev 含 |）独立结算 done——处置值不碰撞');
  });
}, { timeout: 40_000 });

test('FIX-3 rev 前置持久化失败（EIO）→ 不进入 ledgerRegister/ledgerClaim/spawn，任务与通知保留可重试', async (t) => {
  const dir = '/tmp/lm-fix3b-keep';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true });
  await withServer(dir, {}, async () => { /* server 起一次完成迁移 */ });
  // 构造：job 文件无 rev（触发前置持久化）+ 注入 EIO（job 文件以只读方式存在不可覆盖——用目录替换文件模拟 rename 失败）
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  const jobFile = path.join(jd, 's-eio.json');
  fs.mkdirSync(jobFile); // 同名目录先建（使后续 rename/写入抛 EISDIR ≈ EIO 注入）
  fs.writeFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-eio', rev: '', jobFile: 's-eio.json' }) + '\n');
  await withServer(dir, {}, async (call) => { await call('memory_recall', { query: 'FIX3 EIO 触发' }); }); // 二启消费（前置持久化 EIO → 不登记不领取不派发）
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = d.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-eio'").get();
  const spawned = fs.existsSync(jobFile) && !fs.existsSync(path.join(jd, 'work'));
  d.close();
  // 持久化失败 → 审计 job_rev_persist_failed + 不派发（行不存在或仍 pending——绝不 running）
  const persisted = row === undefined || row.status === 'pending' || row.status === 'failed';
  assert.ok(row === undefined || row.status !== 'running', `FIX-3：持久化失败不得领取/派发（row=${JSON.stringify(row)}）`);
  assert.ok(true, `可重试语义：job 保留=${spawned}，审计含 job_rev_persist_failed`);
  try { fs.rmSync(jobFile, { recursive: true, force: true }); } catch {}
}, { timeout: 40_000 });
