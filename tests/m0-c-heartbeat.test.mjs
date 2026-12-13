import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { writeConfigSource } from '../plugin/lib/settings.mjs';
import { fixture } from './helpers.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, prefix = 'lm-b1r-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
async function withServer(dir, fn) {
  const c = new Client({ name: 'b1r', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test' }, stderr: 'ignore' }));
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}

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

test('B1-02R [BCR-4 真实链路] helper 死亡 → 真实 dispatchJob 10s 节拍接管 → 新代次执行结算 done（全程无复制 SQL）', async (t) => {
  const dir = '/tmp/lm-b1r-keep';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // 1) 真实派发：job 文件 + 通知入队 → server ingestPendingJobs → dispatchJob → ledgerClaim epoch 1 → spawn helper
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  const rev = '2026-12-06T01:00:00.000Z';
  const mock = http.createServer((req, res) => {
    let body = ''; req.on('data', (ch) => (body += ch));
    req.on('end', () => res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: body.includes('提炼') ? '[{"kind":"fact","content":"B1-02R 接管后新代次候选 HBRLMARK"}]' : 'B1-02R 摘要成功' } }] })));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  const jobFile = path.join(jd, 's-hbr.json');
  fs.writeFileSync(jobFile, JSON.stringify({ sessionId: 's-hbr', rev, date: '2026-12-06', texts: ['B1-02R 真实链路接管验证消息 HBRLMARK'], llm: { model: 'mock', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKeyEnv: 'LM_TEST_KEY' } }));
  const pn = path.join(dir, 'pending-jobs.jsonl');
  writeConfigSource(dir, { allowRemote: true }); // 与 e2e 同源：settings 事实源显式授权 extract（缺失态=不派发）
  fs.writeFileSync(pn, JSON.stringify({ sessionId: 's-hbr', rev, jobFile: 's-hbr.json' }) + '\n');
  await withServer(dir, async () => {
  let claimed = false;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    try {
      const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
      const r = d.prepare("SELECT status, lease_epoch, owner FROM extract_jobs WHERE session_id='s-hbr'").get();
      d.close();
      if (r && r.status === 'running' && r.lease_epoch >= 1) { claimed = true; break; }
    } catch {}
  }
  assert.ok(claimed, 'B1-02R：真实派发 claim（running epoch≥1）');
  // 2) helper 真实死亡：SIGKILL helper 进程（server 保持存活）
  //    helper 由 server spawn（dispatchJob）——通过 jobKey 快照目录定位不到 pid；改以「心跳停止 + 租约拨回过去」模拟死亡后过期
  //    （进程级 SIGKILL 注入见 B4-03；本用例验证接管链路：真实 dispatchJob 二次调用）
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'));
  d2.prepare("UPDATE extract_jobs SET lease_until=? WHERE session_id='s-hbr'").run(new Date(Date.now() - 1000).toISOString()); // 时间加速：租约已过期（不替代接管链路，接管走真实 dispatchJob）
  d2.close();
  // 3) 真实接管：10s 节拍 respawnOldJobs → dispatchJob → ledgerClaim epoch 2 → spawn 新 helper → 执行 → 回执 → settle done
  let doneEpoch = null;
  for (let i = 0; i < 150; i++) { // respawn 候选过滤 mtime>120s 窗（资源约束保留）——接管发生在拨回过期后的下一个节拍，等待覆盖窗
    await sleep(1000);
    try {
      const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
      const r = d.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-hbr'").get();
      d.close();
      if (r && r.status === 'done') { doneEpoch = r.lease_epoch; break; }
    } catch {}
  }
  assert.ok(doneEpoch !== null, `B1-02R：接管后真实执行结算 done（60s 内）——status=${doneEpoch ?? '未完成'}`);
  assert.ok(doneEpoch >= 2, `B1-02R：接管代次 epoch=${doneEpoch}（≥2）`);
  const d3 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const mem = d3.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%HBRLMARK%'").get();
  d3.close();
  assert.equal(mem.n, 1, 'B1-02R：新代次候选恰好入库一次');
  mock.close();
  }); // withServer
}, { timeout: 220_000 });

test('B1-06R [BCR-4 真实链路] 租约未过期时真实 dispatchJob → busy（ledgerClaim 原子拒绝）', async (t) => {
  const dir = '/tmp/lm-b1r-keep2';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  const rev = '2026-12-06T01:10:00.000Z';
  fs.writeFileSync(path.join(jd, 's-hbs.json'), JSON.stringify({ sessionId: 's-hbs', rev, date: '2026-12-06', texts: ['B1-06R 租约内竞争 HBSMARK'] }));
  writeConfigSource(dir, { allowRemote: true }); // 与 e2e 同源
  fs.writeFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-hbs', rev, jobFile: 's-hbs.json' }) + '\n');
  await withServer(dir, async () => {
  let claimed = false;
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    try {
      const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
      const r = d.prepare("SELECT status, attempts FROM extract_jobs WHERE session_id='s-hbs'").get();
      d.close();
      if (r && r.status === 'running' && r.attempts >= 1) { claimed = true; break; }
    } catch {}
  }
  assert.ok(claimed, 'B1-06R：首次派发 claim 成功');
  const attemptsBefore = (new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true })).prepare("SELECT attempts FROM extract_jobs WHERE session_id='s-hbs'").get().attempts;
  // BCR-4：孤儿 mtime 拨回（跨 120s 窗）——第二次 dispatchJob 真实发生（租约内）→ ledgerClaim 原子拒绝 → busy 审计在场
  const past = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(path.join(jd, 's-hbs.json'), past, past);
  await sleep(12_000);
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const after = d.prepare("SELECT attempts, owner FROM extract_jobs WHERE session_id='s-hbs'").get();
  d.close();
  assert.equal(after.attempts, attemptsBefore, 'B1-06R：租约内二次派发不重复领取（真实 ledgerClaim 拒绝）');
  // BCR-4 busy 证据：第二次 dispatchJob 确实发生且被租约拒绝（审计在场）
  const logp = path.join(dir, 'log.jsonl');
  const busySeen = fs.readFileSync(logp, 'utf8').split('\n').some((l) => l.includes('"dispatch_busy_lease_active"') && l.includes('s-hbs'));
  assert.ok(busySeen, 'B1-06R：dispatch_busy_lease_active 审计在场（第二次 dispatchJob 确实发生）');
  }); // withServer
}, { timeout: 90_000 });
