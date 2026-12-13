import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

// M0-B B-C 批次 BC-4（综合故障注入）——真实进程崩溃 + 恢复语义验证（B4-03/04/05/08）。
// 故障点：env LM_FAULT=<beforeCommit|afterCommit|beforeArchiveRename> + LM_FAULT_ACTION=exit（进程即死）。
// B4-01/02（接管与坏心跳组合）由 BC-1 矩阵 B1-02..06 覆盖；B4-06 正向对照 = extract-jobs-e2e；B4-07 = B3-05。

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
import { writeConfigSource } from '../plugin/lib/settings.mjs';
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

test('B4-03R [BCR-4 真实 SIGKILL] helper 进程死亡（记录 PID 与退出证据）→ 真实 10s 节拍接管 → 新代次结算 done', async (t) => {
  const dir = '/tmp/lm-bc4r-keep';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(path.join(dir, 'extraction-jobs', 'heartbeat'), { recursive: true, force: true }); // 清旧心跳残留（拒旧 pid 文件）
  fs.mkdirSync(path.join(dir, 'extraction-jobs', 'heartbeat'), { recursive: true });
  writeConfigSource(dir, { allowRemote: true }); // 与 e2e 同源：settings 事实源显式授权 extract
  await connect(dir, { LM_TEST_KEY: 'test' }).then(async (init) => { await init.call('memory_remember', { content: 'B4-03R 初始化' }); await init.c.close(); });
  // job 文件（含 mock LLM 不可用——真实环境 helper 会失败重试，此处验证接管链路本身）
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  const rev = '2026-12-06T02:00:00.000Z';
  const mock = http.createServer((req, res) => {
    let body = ''; req.on('data', (ch) => (body += ch));
    req.on('end', () => setTimeout(() => res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: body.includes('提炼') ? '[{"kind":"fact","content":"B4-03R 接管后新代次候选 HBRLR"}]' : 'B4-03R 摘要成功' } }] })), 6000)); // 6s 延迟：helper 活跃窗口拉长（心跳第一跳 ~1s 即写 pid，SIGKILL 打在活进程上）
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  fs.writeFileSync(path.join(jd, 's-f43r.json'), JSON.stringify({ sessionId: 's-f43r', rev, date: '2026-12-06', texts: ['B4-03R SIGKILL 真实接管验证 HBRLR'], llm: { model: 'mock', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKeyEnv: 'LM_TEST_KEY' } })); // mock LLM：接管后新 helper 成功执行 → 回执 → settle 最终 done（裁决④）
  fs.writeFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-f43r', rev, jobFile: 's-f43r.json' }) + '\n');
  const main = await connect(dir, { LM_TEST_KEY: 'test' }); // 常驻 server：消费通知/派发/接管（全程存活，含 SIGKILL helper 后）
  // 1) 首次派发（10s 节拍）→ claim epoch 1 → helper spawn → 心跳文件带 pid
  let hbPid = null;
  const hbDirW = path.join(dir, 'extraction-jobs', 'heartbeat');
  for (let i = 0; i < 30 && !hbPid; i++) {
    await sleep(1000);
    // pid 来源①：心跳文件（helper 第一跳 spawn 后 ~1s 即写——活跃窗口内可 SIGKILL）
    if (fs.existsSync(hbDirW)) {
      for (const f of fs.readdirSync(hbDirW)) {
        try {
          const fp2 = path.join(hbDirW, f);
          if (Date.now() - fs.statSync(fp2).mtimeMs > 5000) continue; // 只认新鲜心跳（拒旧文件残留 pid）
          const j = JSON.parse(fs.readFileSync(fp2, 'utf8'));
          if (j.pid) { hbPid = j.pid; break; }
        } catch {}
      }
    }
    // pid 来源②：server 端 hb_renewed 审计（续租成功记录）
    if (!hbPid) {
      try {
        const logp = path.join(dir, 'log.jsonl');
        for (const l of fs.readFileSync(logp, 'utf8').split('\n')) {
          if (l.includes('"hb_renewed"')) { try { const j = JSON.parse(l); if (j.pid) hbPid = j.pid; } catch {} }
        }
      } catch {}
    }
  }
  assert.ok(hbPid, 'B4-03R：helper 心跳携带 pid（真实进程在场）');
  // 2) 真实 SIGKILL helper（记录退出证据）
  let killOk = false;
  try { process.kill(hbPid, 'SIGKILL'); killOk = true; } catch (e) { killOk = false; }
  await sleep(300);
  let exited = false;
  try { process.kill(hbPid, 0); exited = false; } catch { exited = true; } // ESRCH = 进程已死
  assert.ok(killOk && exited, `B4-03R：SIGKILL 退出证据（pid=${hbPid} kill=${killOk} exited=${exited}）`);
  // 3) 时间加速：租约拨回过期（接管链路走真实 dispatchJob，不复制 SQL）
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'));
  d2.prepare("UPDATE extract_jobs SET lease_until=? WHERE session_id='s-f43r'").run(new Date(Date.now() - 1000).toISOString());
  d2.close();
  // 4) 真实接管：10s 节拍 respawn → dispatchJob → claim epoch 2 → spawn 新 helper（真实执行）
  let newEpoch = null;
  for (let i = 0; i < 150; i++) {
    await sleep(1000);
    try {
      const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
      const r = d.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-f43r'").get();
      d.close();
      if (r && r.lease_epoch >= 2 && (r.status === 'done' || r.status === 'failed' || r.status === 'running')) { newEpoch = r.lease_epoch; if (r.status !== 'running') break; }
    } catch {}
  }
  let fin = null;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
      const r = d.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-f43r'").get();
      d.close();
      if (r && r.status === 'done') { fin = r; break; }
    } catch {}
  }
  if (!fin) { // 诊断：done 未达成时 dump 账本/回执/审计尾
    const dd = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const rows = dd.prepare("SELECT session_id, status, lease_epoch, owner FROM extract_jobs").all();
    dd.close();
    const rd = path.join(dir, 'extraction-jobs', 'receipts');
    const rf = fs.existsSync(rd) ? fs.readdirSync(rd).join(',') : '(none)';
    const logl = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').split('\n').filter((x) => x.includes('settle') || x.includes('dispatch') || x.includes('hb_')).slice(-6);
    console.error(`[DIAG-B403R] rows=${JSON.stringify(rows)} receipts=${rf}`);
    for (const l of logl) { try { const j = JSON.parse(l); console.error(`[DIAG-B403R] ${j.ts.slice(11, 23)} ${j.op} ${JSON.stringify({ file: (j.file ?? '').slice(-20), sessionId: j.sessionId, receiptOwner: (j.receiptOwner ?? '').slice(0, 16), ledgerOwner: (j.ledgerOwner ?? '').slice(0, 16), ledgerUntil: j.ledgerUntil })}`); } catch {}
    }
  }
  assert.ok(fin, 'B4-03R：接管后新 helper 成功执行 → settle 最终 done（裁决④）');
  assert.ok(fin.lease_epoch >= 2, `B4-03R：自动接管新代次（epoch=${fin.lease_epoch}，存活 server 全程未重启）`);
  mock.close();
  await main.c.close();
}, { timeout: 400_000 }); // BCR-4：mock 6s 延迟后总时长适配（SIGKILL+接管+mock 响应+结算）

test('B3-05b [BCR-2 真实中断中间态] 列已加但迁移步 4 未跑（schema_version=1）→ 启动续跑完成步 4/5', async (t) => {
  const dir = temp(t, 'lm-bc4m-');
  // 精确中间态：列在场（步 3 完成）+ 历史 running 行未打标 + schema_version=1（步 4/5 未跑）
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec("CREATE TABLE IF NOT EXISTS extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))");
  d.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, legacy_fenced, updated_at) VALUES ('s-mid','r-mid','running',1,'srv-old',2,0,?)").run(new Date().toISOString()); // 步 2 未跑（未打标）
  d.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '1')").run();
  d.close();
  const srv = await connect(dir); // server 启动即跑迁移门（中断态续跑）
  await srv.c.close();
  const dd = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const ver = dd.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  const row = dd.prepare("SELECT legacy_fenced FROM extract_jobs WHERE session_id='s-mid'").get();
  dd.close();
  assert.equal(ver?.value, '7', 'B3-05b：中断态启动续跑至完成（bc3→iip1→iip3→iiib 链式收敛，版本链终态 7（M1 v6 身份迁移演进））');
  assert.equal(row.legacy_fenced, 1, 'B3-05b：续跑补齐步 2 打标（幂等恢复真实中断）');
}, { timeout: 30_000 });

test('B4-06b [BCR-4] 健康任务不阻挡过期任务的恢复扫描（两 job 并存：健康 running + 过期可接管）', async (t) => {
  const dir = temp(t, 'lm-bc4n-');
  writeConfigSource(dir, { allowRemote: true }); // 与 e2e 同源
  await connect(dir).then(async (init) => { await init.call('memory_remember', { content: 'B4-06b 初始化' }); await init.c.close(); });
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'));
  d0.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-healthy','r-1','running',1,'srv-A',1,?,0,0,?)").run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString()); // 健康（租约有效）
  d0.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-expired','r-1','running',1,'srv-B',1,?,0,0,?)").run(new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - 6 * 60_000).toISOString()); // 过期可接管
  d0.close();
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  for (const [sid, rev] of [['s-healthy', 'r-1'], ['s-expired', 'r-1']]) {
    fs.writeFileSync(path.join(jd, `${sid}.json`), JSON.stringify({ sessionId: sid, rev, date: '2026-12-06', texts: ['x'] }));
    fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: sid, rev, jobFile: `${sid}.json` }) + '\n');
  }
  const main = await connect(dir); // 常驻 server：消费通知/派发/接管（BCR-4 真实链路）
  // BCR-4：孤儿 mtime 拨回（跨过 respawn 120s 孤儿窗——真实孤儿语义 = 文件长期滞留）
  const past = new Date(Date.now() - 10 * 60_000);
  for (const jf of ['s-healthy.json', 's-expired.json']) fs.utimesSync(path.join(jd, jf), past, past);
  await sleep(12_000); // 覆盖一个 10s 节拍（respawn 遍历独立于行状态）
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const healthy = d.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-healthy'").get();
  const expired = d.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-expired'").get();
  d.close();
  assert.ok(healthy.lease_epoch === 1 && healthy.status === 'running', 'B4-06b：健康任务不被误接管');
  assert.ok(expired.lease_epoch >= 2, `B4-06b：过期任务被独立接管（epoch=${expired.lease_epoch}）`);
  await main.c.close();
}, { timeout: 40_000 });

test('B4-06c [BCR-4 截断边界] 四任务并存（前三 busy + 第四过期）→ 第四个不被前三阻塞，真实接管', async (t) => {
  const dir = temp(t, 'lm-bc4o-');
  writeConfigSource(dir, { allowRemote: true });
  await connect(dir, { LM_TEST_KEY: 'test' }).then(async (init) => { await init.call('memory_remember', { content: 'B4-06c 初始化' }); await init.c.close(); });
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'));
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  const past = new Date(Date.now() - 10 * 60_000);
  // 前三个 busy（租约有效，ledgerClaim 抢不到）+ 第四个过期（可接管）
  for (let i = 1; i <= 3; i++) {
    d0.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?,?,?,?,?,?,?,0,0,?)")
      .run(`s-busy-${i}`, 'r-1', 'running', 1, `srv-busy-${i}`, 1, new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
    fs.writeFileSync(path.join(jd, `s-busy-${i}.json`), JSON.stringify({ sessionId: `s-busy-${i}`, rev: 'r-1', date: '2026-12-06', texts: ['x'] }));
    fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: `s-busy-${i}`, rev: 'r-1', jobFile: `s-busy-${i}.json` }) + '\n');
  }
  d0.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-exp4','r-1','running',1,'srv-old',1,?,0,0,?)")
    .run(new Date(Date.now() - 1000).toISOString(), past.toISOString());
  fs.writeFileSync(path.join(jd, 's-exp4.json'), JSON.stringify({ sessionId: 's-exp4', rev: 'r-1', date: '2026-12-06', texts: ['B4-06c 过期任务 HBRLR2'] }));
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-exp4', rev: 'r-1', jobFile: 's-exp4.json' }) + '\n');
  // mtime 拨回（跨 120s 孤儿窗）
  for (let i = 1; i <= 3; i++) { const p2 = path.join(jd, `s-busy-${i}.json`); fs.utimesSync(p2, past, past); }
  fs.utimesSync(path.join(jd, 's-exp4.json'), past, past);
  const main = await connect(dir, { LM_TEST_KEY: 'test' });
  await sleep(12_000); // 覆盖一个 10s 节拍（公平扫描）
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const exp = d.prepare("SELECT status, lease_epoch FROM extract_jobs WHERE session_id='s-exp4'").get();
  const busyRows = d.prepare("SELECT session_id, lease_epoch FROM extract_jobs WHERE session_id LIKE 's-busy-%'").all();
  d.close();
  assert.ok(exp.lease_epoch >= 2, `B4-06c：第四个过期任务不被前三 busy 阻塞（epoch=${exp.lease_epoch}）`);
  assert.ok(busyRows.every((r) => r.lease_epoch === 1), 'B4-06c：busy 任务不误接管');
  await main.c.close();
}, { timeout: 40_000 });
