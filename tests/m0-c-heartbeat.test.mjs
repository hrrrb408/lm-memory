import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture } from './helpers.mjs';

// M0-B B-C 批次 BC-1（心跳与续租）验收矩阵 B1-01..07（设计：research docs/m0-b/bc/00-bc-design.md §1.2）。
// 心跳通道：helper 写文件 extraction-jobs/heartbeat/…；server 10s 节拍 renewHeartbeats 条件续租 CAS。
// 测试直接构造心跳文件 + 等待 server 10s 节拍（真实消费路径），慢但为行为级。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HB = (dir) => path.join(dir, 'extraction-jobs', 'heartbeat');
const beat = (dir, sid, rev, owner, epoch, seq, atOffsetMs = 0) => {
  fs.mkdirSync(HB(dir), { recursive: true });
  const key = Buffer.from(`${sid}|${rev}`).toString('base64url');
  const fp = path.join(HB(dir), `${key}-e${epoch}.json`);
  fs.writeFileSync(fp, JSON.stringify({ sessionId: sid, revision: rev, owner, epoch, seq, at: new Date(Date.now() + atOffsetMs).toISOString() }));
  return fp;
};
const ledger = (dir) => new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
const job = (dir, sid = 's-hb') => ledger(dir).prepare("SELECT status, lease_epoch, owner, lease_until, hb_seq FROM extract_jobs WHERE session_id=?").get(sid);

test('B1-01 心跳续租：合法心跳被消费，lease_until 推进、hb_seq 记录、心跳文件清掉', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES ('s-hb','rev-1','running',1,'srv-A',1,?,0,?)")
      .run(new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
    d.close();
    const before = job(dir);
    const fp = beat(dir, 's-hb', 'rev-1', 'srv-A', 1, 1);
    await sleep(11_500); // server 10s 节拍 + 余量
    const after = job(dir);
    assert.equal(after.status, 'running', 'B1-01：running 保持');
    assert.equal(after.hb_seq, 1, 'B1-01：hb_seq 记录心跳序号');
    assert.ok(new Date(after.lease_until) > new Date(before.lease_until), `B1-01：lease_until 推进（${before.lease_until} → ${after.lease_until}）`);
    assert.ok(!fs.existsSync(fp), 'B1-01：心跳文件消费后删除');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B1-05 错误 owner/epoch 心跳：changes=0 不续租（账本行不动）', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES ('s-hb','rev-1','running',1,'srv-A',3,?,7,?)")
      .run(new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
    d.close();
    beat(dir, 's-hb', 'rev-1', 'srv-B', 2, 8); // 错 owner + 错 epoch
    await sleep(11_500);
    const after = job(dir);
    assert.equal(after.owner, 'srv-A', 'B1-05：owner 不被改写');
    assert.equal(after.lease_epoch, 3, 'B1-05：epoch 不被改写');
    assert.equal(after.hb_seq, 7, 'B1-05：hb_seq 不被推进');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B1-04 过期租约 + 旧 owner 心跳：拒绝（lease_until > now 条件失败——过期租约不可复活）', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES ('s-hb','rev-1','running',1,'srv-A',1,?,0,?)")
      .run(new Date(Date.now() - 60_000).toISOString(), new Date().toISOString()); // 已过期
    d.close();
    beat(dir, 's-hb', 'rev-1', 'srv-A', 1, 2); // 同 owner 同 epoch 的「迟到」心跳
    await sleep(11_500);
    const after = job(dir);
    assert.ok(new Date(after.lease_until) < new Date(), 'B1-04：过期租约不被复活');
    assert.equal(after.hb_seq, 0, 'B1-04：hb_seq 不被推进');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B1-03 旧 seq 迟到心跳在接管后：新代次 owner/epoch 不匹配 → 零效果', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    // 行已被 W2 接管（epoch 2 owner srv-W2，租约有效）
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES ('s-hb','rev-1','running',2,'srv-W2',2,?,5,?)")
      .run(new Date(Date.now() + 120_000).toISOString(), new Date().toISOString());
    d.close();
    beat(dir, 's-hb', 'rev-1', 'srv-A', 1, 2); // W1（旧代次）迟到心跳
    await sleep(11_500);
    const after = job(dir);
    assert.equal(after.owner, 'srv-W2', 'B1-03：接管者保持');
    assert.equal(after.lease_epoch, 2, 'B1-03：新代次保持');
    assert.equal(after.hb_seq, 5, 'B1-03：旧 seq 不推进');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B1-02 helper 死亡（心跳停 + 租约过期）→ 接管 epoch+1（ledgerClaim 条件）', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES ('s-hb','rev-1','running',1,'srv-A',1,?,3,?)")
      .run(new Date(Date.now() - 6 * 60_000).toISOString(), new Date(Date.now() - 6 * 60_000).toISOString()); // 死亡 6min：租约早已过期
    d.close();
    // 直接走 server 的 ledgerClaim 同款条件（真实接管路径由 dispatchJob 调用；此处复刻条件断言）
    const w = new DatabaseSync(path.join(dir, 'memory.db'));
    const t = new Date().toISOString();
    const r = w.prepare("UPDATE extract_jobs SET status='running', attempts=attempts+1, owner='srv-B', lease_epoch=lease_epoch+1, updated_at=?, lease_until=? WHERE session_id='s-hb' AND revision='rev-1' AND (status='pending' OR (status='running' AND (lease_until IS NULL OR lease_until < ?))) RETURNING lease_epoch").run(t, new Date(Date.now() + 300_000).toISOString(), t);
    w.close();
    assert.equal(r.changes, 1, 'B1-02：过期租约可被接管');
    const after = job(dir);
    assert.equal(after.lease_epoch, 2, 'B1-02：接管 epoch+1');
    assert.equal(after.owner, 'srv-B', 'B1-02：接管者身份写入');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B1-06 租约未过期的接管尝试：抢不到', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES ('s-hb','rev-1','running',1,'srv-A',1,?,2,?)")
      .run(new Date(Date.now() + 4 * 60_000).toISOString(), new Date().toISOString()); // 租约还有 4min
    d.close();
    const w = new DatabaseSync(path.join(dir, 'memory.db'));
    const t = new Date().toISOString();
    const r = w.prepare("UPDATE extract_jobs SET status='running', attempts=attempts+1, owner='srv-B', lease_epoch=lease_epoch+1, updated_at=? WHERE session_id='s-hb' AND revision='rev-1' AND (status='pending' OR (status='running' AND (lease_until IS NULL OR lease_until < ?)))").run(t, t);
    w.close();
    assert.equal(r.changes, 0, 'B1-06：租约内接管被拒');
    const after = job(dir);
    assert.equal(after.owner, 'srv-A', 'B1-06：原持有者保持');
  } finally { await f.close(); }
}, { timeout: 30_000 });

test('B1-08 时钟偏移心跳拒绝（新鲜度校验独立于 seq 单调——裁决明示）', async () => {
  const f = await fixture({});
  try {
    const dir = f.dir;
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, updated_at) VALUES ('s-hb','rev-1','running',1,'srv-A',1,?,0,?)")
      .run(new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
    d.close();
    beat(dir, 's-hb', 'rev-1', 'srv-A', 1, 9, 60_000); // at 偏移 +60s（超 10s 容忍）
    await sleep(11_500);
    const after = job(dir);
    assert.equal(after.hb_seq, 0, 'B1-08：时钟偏移心跳不续租');
    assert.ok(new Date(after.lease_until) < new Date(Date.now() + 61_000), 'B1-08：租约未被推进');
  } finally { await f.close(); }
}, { timeout: 30_000 });
