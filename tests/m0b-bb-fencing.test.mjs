// m0b-bb-fencing.test.mjs — M0-B B-B 验收测试（Worker epoch fencing；设计 v1.1 §2/§6.2；分支 m0-b，前基线 7b89840）。
// 外审裁决点名七场景：真实并发接管+确定性屏障（旧 Worker 校验后暂停→新接管→旧迟到提交）、旧候选不污染新代次、
// 旧回执不完成新任务、旧 Worker 不覆盖新回执、同 eid 新代次合法候选不受旧代次拒绝影响、缺失账本/非法 eids 拒绝结算。
// 绑定：B-B 用例随整改 commit 6b28ab6 入库（T7 两段式；最终 hash 见 git log -- tests/m0b-bb-fencing.test.mjs）。
// 红灯对照：tests/m0b-concurrency-red.test.mjs 的 RED-05/RED-06 在新协议下 fixture 形态不可达（fail = 旧缺陷形态消除，
// 等价转绿场景由本文件 RED05-EQ/RED06-EQ 承载——真实接管经代次推进（epoch 0→1）重演）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SERVER = path.join(ROOT, 'server', 'memory-server.mjs');
const temp = (t, prefix = 'lm-bb-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
const mcpEnv = (dir) => ({ ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0', LM_REMOTE_DISABLED: '1' });
async function withServer(dir, fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const c = new Client({ name: 'm0b-bb', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: mcpEnv(dir), stderr: 'ignore' }));
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}
const seedJob = (dir, sid, rev, epoch) => { // 模拟 claim 后的账本行（epoch 值 = 该代次；正常流由 ledgerClaim RETURNING 原子分配）
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, updated_at) VALUES (?,?,'running',1,?,?,?)")
    .run(sid, rev, `srv-${epoch}`, epoch, new Date().toISOString());
  d.close();
};
const seedReceipt = (dir, sid, rev, epoch, eids) => {
  const dirR = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(dirR, { recursive: true });
  fs.writeFileSync(path.join(dirR, `${sid}-${rev.replace(/[^\w]/g, '_')}-e${epoch}.json`),
    JSON.stringify({ sessionId: sid, revision: rev, epoch, eids, at: new Date().toISOString() }));
};
const snapshot = (dir) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const job = d.prepare('SELECT status, lease_epoch, attempts, owner FROM extract_jobs LIMIT 1').get() ?? null;
  const rec = (sub) => fs.existsSync(path.join(dir, 'extraction-jobs', 'receipts', sub)) ? fs.readdirSync(path.join(dir, 'extraction-jobs', 'receipts', sub)).length : 0;
  const s = {
    job,
    res: d.prepare('SELECT count(*) n FROM conflict_resolutions').get().n,
    receiptsTop: fs.existsSync(path.join(dir, 'extraction-jobs', 'receipts')) ? fs.readdirSync(path.join(dir, 'extraction-jobs', 'receipts')).filter((x) => x.endsWith('.json')).length : 0,
    stale: rec('stale-epoch'),
    unreg: rec('unregistered'),
    quarantine: fs.existsSync(path.join(dir, 'extraction-jobs', 'quarantine', 'pending-memories.jsonl')) ? fs.readFileSync(path.join(dir, 'extraction-jobs', 'quarantine', 'pending-memories.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0,
    meta: (key) => { const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); try { return d2.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null; } finally { d2.close(); } },
    activeByContent: (frag) => { const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); try { return d2.prepare("SELECT count(*) n FROM memories WHERE content LIKE ? AND status='active'").get(`%${frag}%`).n; } finally { d2.close(); } },
    changes: fs.existsSync(path.join(dir, 'changes.jsonl')) ? fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8') : '',
    auditLog: fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '',
  };
  d.close();
  return s;
};

test('RED05-EQ [D-05 转绿] 真实接管（epoch 0→1）后旧代回执 → stale 归档，任务保持 running 不被置 done', async (t) => {
  const dir = temp(t, 'lm-bb-red05-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-d05', 'rev-d05', 0); // W1 代次 0
    seedReceipt(dir, 's-d05', 'rev-d05', 0, ['h-d05-w1']); // W1 回执
    // 真实接管：W1 租约过期 → W2 claim → epoch 0→1（与产品 ledgerClaim 的 UPDATE 同语句语义）
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("UPDATE extract_jobs SET owner='srv-W2', lease_epoch=lease_epoch+1, updated_at=? WHERE session_id='s-d05'").run(new Date().toISOString());
    d.close();
    await call('memory_recall', { query: 'RED05 触发结算' }); // ingestAll → settleLedger
    const s = snapshot(dir);
    assert.equal(s.job.status, 'running', '接管中任务不得被旧回执置 done（D-05 转绿判据）');
    assert.equal(s.job.lease_epoch, 1, '当前代次 = 1（接管后）');
    assert.equal(s.stale, 1, '旧代回执归档 stale-epoch/（审计可查）');
    assert.equal(s.receiptsTop, 0, '顶层回执已移出扫描域');
  });
});

test('RED06-EQ [D-06 转绿] 双代次回执文件名隔离：旧代不覆盖新代（epoch 文件名）+ 结算只认当前代', async (t) => {
  const dir = temp(t, 'lm-bb-red06-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-d06', 'rev-d06', 0);
    seedReceipt(dir, 's-d06', 'rev-d06', 0, ['h-d06-w1']); // W1 回执（e0）
    // W2 接管（epoch 1）完成并写自己的回执（e1）——文件名 -e0/-e1 不同：同名覆盖结构性消除
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("UPDATE extract_jobs SET owner='srv-W2', lease_epoch=lease_epoch+1, updated_at=? WHERE session_id='s-d06'").run(new Date().toISOString());
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-d06-w2', 's-d06|rev-d06')").run(); // W2 合法候选已消费（jobKey 标记）
    d.close();
    const dirR = path.join(dir, 'extraction-jobs', 'receipts');
    fs.writeFileSync(path.join(dirR, 's-d06_rev_d06-e1.json'), JSON.stringify({ sessionId: 's-d06', revision: 'rev-d06', epoch: 1, eids: ['h-d06-w2'], at: new Date().toISOString() }));
    await call('memory_recall', { query: 'RED06 触发结算' });
    const s = snapshot(dir);
    assert.equal(s.job.status, 'done', '当前代（e1）回执正常结算 done');
    assert.equal(fs.existsSync(path.join(dirR, 's-d06_rev_d06-e1.json')), false, 'e1 回执结清后删除');
    assert.equal(s.stale, 1, 'W1 旧代回执（e0）归档 stale-epoch/——未被覆盖也未被采信（D-06 转绿判据）');
    assert.equal(s.job.lease_epoch, 1);
  });
});

test('BB-1 [确定性屏障] 预检通过后接管 → 事务内 stale_epoch fence：旧候选零落库不标 meta（Q5 前半）；新代次孪生候选可消费（Q5 后半）', async (t) => {
  const dir = temp(t, 'lm-bb-fence-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-bb1', 'rev-bb1', 0); // W1 代次 0
    // 屏障编排（R-7 同款已验证手法）：blocker 进程先持 memory.db 写锁 → 主进程入队旧候选（epoch 0）并触发消费
    // → server 预检读到 epoch 0（通过，WAL 读不受写锁阻）→ commitMemoryTx BEGIN IMMEDIATE 挂起 →
    // blocker 1.5s 后提交「接管」（epoch 0→1，等价真实 claim 的递增语义）→ server 拿锁进事务 →
    // 事务内 jobFence 权威复检读到 epoch 1 ≠ 候选 0 → stale_epoch 整体回滚（不落库、不标 meta）。
    // 事务内 fence 的窗口在 server 单进程同步流中无法被外部锚定挂起——本屏障用「预检与事务之间被接管插入」
    // 达成同一判据（消费循环返回时序由锁交接决定，确定性成立，R-7 屏障同法已验证）。
    const lockerScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      `const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'memory.db'))});`,
      "db.exec('PRAGMA busy_timeout=500');",
      "db.exec('BEGIN IMMEDIATE');",
      "console.log('LOCKED');",
      `setTimeout(() => { db.prepare("UPDATE extract_jobs SET owner='srv-W2', lease_epoch=lease_epoch+1, updated_at=? WHERE session_id='s-bb1'").run(new Date().toISOString()); db.exec('COMMIT'); console.log('TAKEOVER'); process.exit(0); }, 1500);`,
    ].join('\n');
    const { spawn } = await import('node:child_process');
    const locker = spawn(process.execPath, ['--input-type=module', '-e', lockerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    let takeover = false, lockerErr = '';
    locker.stdout.on('data', (d) => { if (String(d).includes('TAKEOVER')) takeover = true; });
    locker.stderr.on('data', (d) => { lockerErr += String(d); });
    await new Promise((r) => { const on = (d) => { if (String(d).includes('LOCKED')) { locker.stdout.off('data', on); r(); } }; locker.stdout.on('data', on); });
    const candDir = path.join(dir, 'pending-memories.jsonl');
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-bb1-old', sessionId: 's-bb1', date: '2026-12-04', kind: 'fact', content: 'BB1 旧代次候选：fencing 窗口验证', tags: 'auto,session:s-bb1', capturedAt: 'rev-bb1', epoch: 0, evidence: [{ message_index: 1, text: 'fencing 窗口验证' }] }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'BB1 触发候选消费（屏障窗口内）' });
    await new Promise((r) => { if (locker.exitCode !== null) return r(); locker.once('exit', r); });
    const dbNow = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const jobNow = dbNow.prepare('SELECT status, lease_epoch, owner, updated_at FROM extract_jobs').get();
    dbNow.close();
    assert.ok(takeover, `屏障编排：接管已提交（epoch 0→1）——takeover=${takeover} lockerErr=${lockerErr.slice(0, 200)} jobNow=${JSON.stringify(jobNow)}`);
    const s = snapshot(dir);
    assert.equal(s.activeByContent('fencing 窗口验证'), 0, `事务内 fence：旧代次候选零落库（jobNow=${JSON.stringify(jobNow)}）`);
    assert.equal(s.meta('cand:h-bb1-old'), null, 'Q5 前半：stale 丢弃不标 meta');
    assert.equal(s.job.lease_epoch, 1, '账本代次 = 1（接管后）');
    // Q5 后半：同 eid 的新代次（epoch 1）合法候选不受旧代次拒绝影响——正常入库并标记 jobKey
    seedJob(dir, 's-bb1', 'rev-bb1', 1); // 恢复当前代次 1（屏障后的行状态）
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-bb1-new', sessionId: 's-bb1', date: '2026-12-04', kind: 'fact', content: 'BB1 新代次候选：接管后合法产出', tags: 'auto,session:s-bb1', capturedAt: 'rev-bb1', epoch: 1, evidence: [{ message_index: 1, text: '接管后合法产出' }] }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'BB1 新代次候选消费' });
    const s2 = snapshot(dir);
    assert.equal(s2.activeByContent('接管后合法产出'), 1, '新代次合法候选正常入库（Q5 后半判据）');
    assert.equal(s2.meta('cand:h-bb1-new'), 's-bb1|rev-bb1', '新代次消费标记 = jobKey（R-5 集合等式基础）');
  });
});

test('BB-2 [R-1] 无 epoch 旧自动候选 → 隔离区不直通；[R-2] 无账本行候选 → 隔离区', async (t) => {
  const dir = temp(t, 'lm-bb-iso-');
  await withServer(dir, async (call) => {
    const candDir = path.join(dir, 'pending-memories.jsonl');
    // R-1：无 epoch 的旧自动候选（迁移期形态）→ 隔离区保留（不直通、不不可逆丢弃）
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-legacy-noepoch', sessionId: 's-iso', date: '2026-12-04', kind: 'fact', content: 'BB2 旧形态候选：无 epoch 字段', tags: 'auto,session:s-iso', capturedAt: 'rev-iso', evidence: [] }) + '\n', { mode: 0o600 });
    // R-2：有 epoch 但无账本行
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-noledger', sessionId: 's-iso2', date: '2026-12-04', kind: 'fact', content: 'BB2 无账本候选', tags: 'auto,session:s-iso2', capturedAt: 'rev-nowhere', epoch: 3, evidence: [] }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'BB2 触发隔离' });
    const s = snapshot(dir);
    assert.equal(s.quarantine, 2, '两条非直通候选全部隔离（quarantine/pending-memories.jsonl）');
    assert.equal(s.activeByContent('BB2 旧形态候选'), 0, '旧形态候选零直通');
    assert.equal(s.activeByContent('BB2 无账本候选'), 0, '无账本候选零直通');
    assert.match(s.auditLog, /candidate_legacy_quarantined|candidate_no_ledger_quarantined/, '隔离审计在场（log.jsonl 运维视图——隔离事实本身由 quarantine 文件承载）');
  });
});

test('BB-3 [R-5] 缺失账本回执拒绝结算（归档 unregistered）；非法 eids（声明≠处置）拒绝 done', async (t) => {
  const dir = temp(t, 'lm-bb-settle-');
  await withServer(dir, async (call) => {
    // a) 无账本行回执 → 归档 unregistered，绝不置 done（账本行都不存在）
    seedReceipt(dir, 's-ghost', 'rev-ghost', 0, []);
    // b) 非法 eids：声明 h-x（未处置）且处置集合多出 h-y（jobKey 标记存在）→ 双向等式不成立 → 行保持 running
    seedJob(dir, 's-bb3', 'rev-bb3', 2);
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-y-extra', 's-bb3|rev-bb3')").run(); // 多余处置
    d.close();
    seedReceipt(dir, 's-bb3', 'rev-bb3', 2, ['h-x-missing']); // 声明了未处置的 eid
    await call('memory_recall', { query: 'BB3 触发结算' });
    const s = snapshot(dir);
    assert.equal(s.unreg, 1, '无账本回执归档 unregistered/');
    assert.equal(s.job.status, 'running', '非法 eids（声明≠处置）→ 行保持 running 不置 done');
    assert.equal(s.receiptsTop, 1, '结算失败回执保留在顶层（可查询，不静默消失）');
  });
});

test('BB-4 五环节审计链：extract_claimed / extract_settled 事件与状态变更同事务', async (t) => {
  const dir = temp(t, 'lm-bb-audit-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-bb4', 'rev-bb4', 1);
    seedReceipt(dir, 's-bb4', 'rev-bb4', 1, ['h-bb4-a']);
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-bb4-a', 's-bb4|rev-bb4')").run();
    d.close();
    await call('memory_recall', { query: 'BB4 触发结算' });
    await call('memory_remember', { kind: 'fact', content: 'BB4 补投触发条目' }); // settle 的 extract_settled 事件滞留 outbox（ingestAll 的 flush 在 settle 之前）→ 下一次 flush 补投
    const s = snapshot(dir);
    assert.equal(s.job.status, 'done');
    assert.match(s.changes, /"op":"extract_settled"/, 'extract_settled 事件（R-6：结算关键事实入事务→投递）');
    const payload = JSON.parse(s.changes.split('\n').filter((l) => l.includes('extract_settled')).pop());
    assert.equal(payload.epoch, 1, '结算事件携带代次');
    assert.equal(payload.candidates, 1, '结算事件携带候选数');
    // extract_claimed 事件的完整链验证由 dispatchJob 真实流承载（candidates-e2e/extract-jobs-e2e 的派发场景）；
    // 此处直接验证 claim 路径的事件形态（SQL 模拟 claim 后手工事件由产品代码写——单元级见 ledgerClaim 实现与 diff）
  });
});
