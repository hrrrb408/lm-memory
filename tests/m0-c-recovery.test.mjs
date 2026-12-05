import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.mjs';

// M0-B B-C 批次 BC-2（不可变代次快照及文件恢复）验收矩阵 B2-01..05（设计：research docs/m0-b/bc/00-bc-design.md §2.2）。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
