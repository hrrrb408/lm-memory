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
async function withServer(dir, env, fn, spawnScript) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const c = new Client({ name: 'fix3', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [spawnScript ?? fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url))], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stderr: 'ignore' }));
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

test('FIX-C rev 前置持久化失败（定向 rename EIO）→ persist-failed 可重试：不登记/不领取/不 spawn，job 与通知保留，故障解除后完整恢复', async (t) => {
  // 外审令重做（旧形态废弃）：旧测试把 jobFile 建成目录（JSON.parse 在派发前就抛异常，从未执行到前置
  // rename）且通知 rev 为空 + assert.ok(true) 无效断言。本版：真实普通 job 文件（可读取、无 rev、
  // 通知 rev 非空）+ 驱动器仅在目标 rename 调用点注入真实 EIO（fired-once）+ 全链无效断言清单。
  const dir = '/tmp/lm-fixc-keep';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  writeConfigSource(dir, { allowRemote: true }); // 穿过派发前置授权检查（否则到不了前置持久化）
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  const jobFile = path.join(jd, 's-fc.json');
  fs.writeFileSync(jobFile, JSON.stringify({ sessionId: 's-fc', date: '2026-12-06', texts: ['FIX-C 定向 EIO 反例'], llm: { model: 'mock', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'LM_TEST_KEY' } })); // 无 rev → 触发前置持久化；mock 不可达 → helper 快速失败无外呼
  // 会话 1（EIO 驱动器）：boot 不带通知；boot 后落通知 + memory_recall 同步触发 ingestAll。故障解除
  // 由 LM_EIO_CLEAR_FILE 标记闸门控制（解除前同一调用内的多轮 ingest 全部稳定 EIO——窗口状态收敛可断言），
  // 窗口断言完成后测试进程创建标记（解除），恢复由会话 2（普通 server）的保留通知重试完成。
  const DRIVER = fileURLToPath(new URL('./fixtures/dispatch-eio-driver.mjs', import.meta.url));
  const clearMarker = path.join(dir, 'eio-clear.marker');
  await withServer(dir, { LM_EIO_RENAME_TARGET: jobFile, LM_EIO_CLEAR_FILE: clearMarker, LM_TEST_KEY: 'test' }, async (call) => {
    fs.writeFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: 's-fc', rev: 'notif-rev-1', jobFile: 's-fc.json' }) + '\n');
    await call('memory_recall', { query: 'FIX-C 故障窗口触发' }); // 同步 ingestAll → ingestPendingJobs → dispatchJob → 目标 rename EIO
    fs.writeFileSync(clearMarker, 'cleared'); // 窗口断言在下方、本回调 return 后执行——断言全部观察故障态，再解除
  }, DRIVER);
  // ---- 故障窗口断言（外审清单：账本无新增、无 claim、无 spawn、job 保留、通知保留）----
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const rows = d.prepare("SELECT session_id, revision, status FROM extract_jobs WHERE session_id='s-fc'").all();
  const claimed = d.prepare("SELECT COUNT(*) AS c FROM outbox WHERE op='extract_claimed'").get().c;
  d.close();
  assert.equal(rows.length, 0, `FIX-C：持久化失败不得登记账本（实际 ${rows.length} 行：${JSON.stringify(rows)}）`);
  assert.equal(claimed, 0, `FIX-C：不得领取（extract_claimed 事件 ${claimed} 条）`);
  assert.ok(!fs.existsSync(path.join(jd, 'work')), 'FIX-C：不得 spawn（无代次快照目录）');
  const jobOnDisk = JSON.parse(fs.readFileSync(jobFile, 'utf8')); // 真实可读取 job 文件
  assert.equal(jobOnDisk.rev, undefined, `FIX-C：job 文件保留且 rev 未落盘（持久化未成功前身份不落盘；实际 ${JSON.stringify(jobOnDisk.rev)}）`);
  const tmpLeft = fs.readdirSync(jd).filter((x) => x.endsWith('.tmp'));
  assert.equal(tmpLeft.length, 0, `FIX-C：预写 tmp 残留清理（实际 ${JSON.stringify(tmpLeft)}）`);
  const notifPath = path.join(dir, 'pending-jobs.jsonl');
  const notif1 = fs.existsSync(notifPath) ? fs.readFileSync(notifPath, 'utf8') : '';
  assert.ok(notif1.includes('s-fc'), `FIX-C：通知保留可重试（实际 ${JSON.stringify(notif1.slice(0, 80))}）`);
  const audit1 = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.ok(audit1.includes('job_rev_persist_failed'), 'FIX-C：持久化失败审计在场');
  assert.ok(audit1.includes('"op":"extract_claimed"') === false, 'FIX-C：审计无领取事件');
  // ---- 会话 2（普通 server，故障已解除）：保留的通知重试 → 完整恢复 ----
  await withServer(dir, { LM_TEST_KEY: 'test' }, async () => {});
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const rec = d2.prepare("SELECT status, attempts, lease_epoch FROM extract_jobs WHERE session_id='s-fc'").get();
  d2.close();
  assert.ok(rec && rec.status === 'running' && rec.attempts >= 1 && rec.lease_epoch >= 1, `FIX-C：故障解除后恢复——登记+领取成功（实际 ${JSON.stringify(rec)}）`);
  const audit2 = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.ok(audit2.includes('job_rev_persisted_pre_claim'), 'FIX-C：恢复——rev 前置持久化成功落盘');
  assert.ok(audit2.includes('job_dispatched'), 'FIX-C：恢复——spawn 发生');
  assert.ok(fs.existsSync(path.join(jd, 'work')), 'FIX-C：恢复——代次快照目录在场');
  const notif2 = fs.existsSync(notifPath) ? fs.readFileSync(notifPath, 'utf8') : '';
  assert.ok(!notif2.includes('s-fc'), `FIX-C：恢复——通知已消费（实际 ${JSON.stringify(notif2.slice(0, 80))}）`);
  const jobRecovered = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  assert.ok(typeof jobRecovered.rev === 'string' && jobRecovered.rev.length > 0, 'FIX-C：恢复——job.rev 已落盘');
}, { timeout: 60_000 });
