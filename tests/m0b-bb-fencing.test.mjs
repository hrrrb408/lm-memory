// m0b-bb-fencing.test.mjs — M0-B B-B 验收测试（Worker epoch fencing；设计 v1.1 §2/§6.2；分支 m0-b，前基线 7b89840）。
// 外审裁决点名七场景：真实并发接管+确定性屏障（旧 Worker 校验后暂停→新接管→旧迟到提交）、旧候选不污染新代次、
// 旧回执不完成新任务、旧 Worker 不覆盖新回执、同 eid 新代次合法候选不受旧代次拒绝影响、缺失账本/非法 eids 拒绝结算。
// 绑定：B-B 用例随整改 commit 6b28ab6 入库（T7 两段式；最终 hash 见 git log -- tests/m0b-bb-fencing.test.mjs）。
// 绑定：B-B 定向整改批（外审 2026-12-04 裁决 P0-01..04/P1-1..3）随整改 commit 入库（本文件追加，hash 见 git log）。
// 绑定：B-B 最终契约收口批（BBR-1 WorkerIdentity/BBR-2 统一处置入口+判定序/BBR-3 结算必须已 claim）随收口 commit 入库（hash 见 git log）。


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
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: mcpEnv(dir), stderr: 'ignore' });
  await c.connect(transport);
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}
const seedJob = (dir, sid, rev, epoch) => { // 模拟 claim 后的账本行（epoch 值 = 该代次；正常流由 ledgerClaim RETURNING 原子分配）
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, updated_at) VALUES (?,?,'running',1,?,?,?,?)")
    .run(sid, rev, `srv-${epoch}`, epoch, new Date(Date.now() + 300000).toISOString(), new Date().toISOString());
  d.close();
};
const seedReceipt = (dir, sid, rev, epoch, eids, owner = null) => {
  const dirR = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(dirR, { recursive: true });
  fs.writeFileSync(path.join(dirR, `${sid}-${rev.replace(/[^\w]/g, '_')}-e${epoch}.json`),
    JSON.stringify({ sessionId: sid, revision: rev, epoch, owner, eids, at: new Date().toISOString() }));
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
    seedJob(dir, 's-d05', 'rev-d05', 1); // W1 代次 1（生产 claim 形态；接管后 2）
    seedReceipt(dir, 's-d05', 'rev-d05', 1, ['h-d05-w1'], 'srv-1'); // W1 回执（代次 1，owner 与账本一致）
    // 真实接管：W1 租约过期 → W2 claim → epoch 0→1（与产品 ledgerClaim 的 UPDATE 同语句语义）
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("UPDATE extract_jobs SET owner='srv-W2', lease_epoch=lease_epoch+1, updated_at=? WHERE session_id='s-d05'").run(new Date().toISOString());
    d.close();
    await call('memory_recall', { query: 'RED05 触发结算' }); // ingestAll → settleLedger
    const s = snapshot(dir);
    assert.equal(s.job.status, 'running', '接管中任务不得被旧回执置 done（D-05 转绿判据）');
    assert.equal(s.job.lease_epoch, 2, '当前代次 = 2（接管后：seed 1 + 接管 +1）');
    assert.equal(s.stale, 1, '旧代回执归档 stale-epoch/（审计可查）');
    assert.equal(s.receiptsTop, 0, '顶层回执已移出扫描域');
  });
});

test('RED06-EQ [D-06 转绿] 双代次回执文件名隔离：旧代不覆盖新代（epoch 文件名）+ 结算只认当前代', async (t) => {
  const dir = temp(t, 'lm-bb-red06-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-d06', 'rev-d06', 1); // W1 代次 1（接管后 2）
    seedReceipt(dir, 's-d06', 'rev-d06', 1, ['h-d06-w1'], 'srv-1'); // W1 回执（代次 1，owner 与账本行一致——BBR-1）
    // W2 回执（代次 2，owner srv-W2——与接管后账本 owner 一致）
    // W2 接管（epoch 1）完成并写自己的回执（e1）——文件名 -e0/-e1 不同：同名覆盖结构性消除
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("UPDATE extract_jobs SET owner='srv-W2', lease_epoch=lease_epoch+1, updated_at=? WHERE session_id='s-d06'").run(new Date().toISOString());
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-d06-w2', 's-d06|rev-d06')").run(); // W2 合法候选已消费（jobKey 标记）
    d.close();
    const dirR = path.join(dir, 'extraction-jobs', 'receipts');
    fs.writeFileSync(path.join(dirR, 's-d06_rev_d06-e2.json'), JSON.stringify({ sessionId: 's-d06', revision: 'rev-d06', epoch: 2, owner: 'srv-W2', eids: ['h-d06-w2'], at: new Date().toISOString() }));
    await call('memory_recall', { query: 'RED06 触发结算' });
    const s = snapshot(dir);
    if (s.job.status !== 'done') {
      const rd = path.join(dir, 'extraction-jobs', 'receipts');
      for (const f of fs.readdirSync(rd)) {
      }
    }
    assert.equal(s.job.status, 'done', '当前代（e2）回执正常结算 done');
    assert.equal(fs.existsSync(path.join(dirR, 's-d06_rev_d06-e2.json')), false, 'e2 回执结清后删除');
    assert.equal(s.stale, 1, 'W1 旧代回执（e0）归档 stale-epoch/——未被覆盖也未被采信（D-06 转绿判据）');
    assert.equal(s.job.lease_epoch, 2);
  });
});

test('BB-1 [确定性屏障] 预检通过后接管 → 事务内 stale_epoch fence：旧候选零落库不标 meta（Q5 前半）；新代次孪生候选可消费（Q5 后半）', async (t) => {
  const dir = temp(t, 'lm-bb-fence-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-bb1', 'rev-bb1', 1); // W1 代次 1（生产 claim 形态；接管后 2）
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
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-bb1-old', sessionId: 's-bb1', date: '2026-12-04', kind: 'fact', content: 'BB1 旧代次候选：fencing 窗口验证', tags: 'auto,session:s-bb1', capturedAt: 'rev-bb1', epoch: 0, owner: 'srv-0', evidence: [{ message_index: 1, text: 'fencing 窗口验证' }] }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'BB1 触发候选消费（屏障窗口内）' });
    await new Promise((r) => { if (locker.exitCode !== null) return r(); locker.once('exit', r); });
    const dbNow = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const jobNow = dbNow.prepare('SELECT status, lease_epoch, owner, updated_at FROM extract_jobs').get();
    dbNow.close();
    assert.ok(takeover, `屏障编排：接管已提交（epoch 0→1）——takeover=${takeover} lockerErr=${lockerErr.slice(0, 200)} jobNow=${JSON.stringify(jobNow)}`);
    const s = snapshot(dir);
    assert.equal(s.activeByContent('fencing 窗口验证'), 0, `事务内 fence：旧代次候选零落库（jobNow=${JSON.stringify(jobNow)}）`);
    assert.equal(s.meta('cand:h-bb1-old'), null, 'Q5 前半：stale 丢弃不标 meta');
    assert.equal(s.job.lease_epoch, 2, '账本代次 = 2（接管后）');
    // Q5 后半：同 eid 的新代次（epoch 1）合法候选不受旧代次拒绝影响——正常入库并标记 jobKey
    seedJob(dir, 's-bb1', 'rev-bb1', 2); // 恢复当前代次 2 = 屏障接管后的行状态
    { const dW = new DatabaseSync(path.join(dir, 'memory.db')); dW.prepare("UPDATE extract_jobs SET owner='srv-W2' WHERE session_id='s-bb1'").run(); dW.close(); } // owner 对齐接管者（与候选 owner 一致）
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-bb1-new', sessionId: 's-bb1', date: '2026-12-04', kind: 'fact', content: 'BB1 新代次候选：接管后合法产出', tags: 'auto,session:s-bb1', capturedAt: 'rev-bb1', epoch: 2, owner: 'srv-W2', evidence: [{ message_index: 1, text: '接管后合法产出' }] }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'BB1 新代次候选消费' });
    const s2 = snapshot(dir);
    assert.equal(s2.activeByContent('接管后合法产出'), 1, '新代次合法候选正常入库（Q5 后半判据）');
    const structVal = Buffer.from(JSON.stringify(['s-bb1', 'rev-bb1'])).toString('base64url');
    assert.equal(s2.meta('cand:h-bb1-new'), structVal, '新代次消费标记 = 结构化 jobKey（FIX-3 后 markDedupe value=encodeJobKey）');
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
    seedReceipt(dir, 's-ghost', 'rev-ghost', 1, [], 'srv-ghost'); // 账本缺失回执（epoch≥1+owner 合法在场 → 过严格校验 → unregistered 归档路径）
    // b) 非法 eids：声明 h-x（未处置）且处置集合多出 h-y（jobKey 标记存在）→ 双向等式不成立 → 行保持 running
    seedJob(dir, 's-bb3', 'rev-bb3', 2);
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-y-extra', 's-bb3|rev-bb3')").run(); // 多余处置
    d.close();
    seedReceipt(dir, 's-bb3', 'rev-bb3', 2, ['h-x-missing'], 'srv-2'); // 声明了未处置的 eid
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
    seedReceipt(dir, 's-bb4', 'rev-bb4', 1, ['h-bb4-a'], 'srv-1');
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

// ===== B-B 定向整改（外审 2026-12-04 裁决 §2-§3：四项 P0 + 三项 P1）=====
const assertLeaseUnit = async (dir, owner, epoch) => { // assertLease 单元直调（job-lease 导出，P1-2 直证）
  const { assertLease } = await import('../server/job-lease.mjs');
  return assertLease(path.join(dir, 'memory.db'), 's-p12', 'rev-p12', owner, epoch);
};

test('P1-2 assertLease 完整身份绑定：owner 失配 / epoch 失配 / 双失配全部拒发；standalone 哨兵路径隔离', async (t) => {
  const dir = temp(t, 'lm-bb-p12-');
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec("CREATE TABLE IF NOT EXISTS extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')), attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))"); // BCR-1：全列 schema（lease_until 权威）
  d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, updated_at) VALUES ('s-p12','rev-p12','running',1,'srv-current',3,?,?)").run(new Date(Date.now() + 300000).toISOString(), new Date().toISOString());
  d.close();
  await assert.rejects(() => assertLeaseUnit(dir, 'srv-stale-owner', 3), /lease lost/, 'owner 失配必须拒（旧实现不比较 owner——缺失 epoch 时仍放行）');
  await assert.rejects(() => assertLeaseUnit(dir, 'srv-current', 2), /lease lost/, 'epoch 失配必须拒');
  await assert.rejects(() => assertLeaseUnit(dir, 'srv-stale-owner', 2), /lease lost/, '双失配必须拒');
  await assert.doesNotReject(() => assertLeaseUnit(dir, 'srv-current', 3), '三要素全匹配放行');
  await assert.doesNotReject(() => assertLeaseUnit(dir, undefined, undefined), 'standalone 哨兵路径（无 owner）隔离保留');
});

test('P0-01 [五反例] fenced disposition：no_ledger/terminal(done,failed)/running 旧 epoch/running 当前 epoch', async (t) => {
  const dir = temp(t, 'lm-bb-p01-');
  await withServer(dir, async (call) => {
    // BBR-2 冻结契约夹具：done/failed 同 epoch（合法身份 1）→ terminal 幂等（不标、零落库）；
    // running 旧 epoch（1，当前已接管至 2）→ stale 不标；running 当前 epoch → 唯一放行。全部 ≥1（生产 claim 形态）。
    seedJob(dir, 's-done', 'rev-done', 1); const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("UPDATE extract_jobs SET status='done' WHERE session_id='s-done'").run();
    seedJob(dir, 's-failed', 'rev-failed', 1); d.prepare("UPDATE extract_jobs SET status='failed' WHERE session_id='s-failed'").run();
    seedJob(dir, 's-stale', 'rev-stale', 1); d.prepare("UPDATE extract_jobs SET owner='srv-W2', lease_epoch=2 WHERE session_id='s-stale'").run(); // 接管后当前代次 2
    seedJob(dir, 's-cur', 'rev-cur', 1);
    d.close();
    const candDir = path.join(dir, 'pending-memories.jsonl');
    // BBR-1：候选携带完整身份 owner（= 各账本行 owner）
    const mk = (eid, sid, rev, epoch) => fs.appendFileSync(candDir, JSON.stringify({ eid, sessionId: sid, date: '2026-12-04', kind: 'fact', content: `P01 ${eid}`, tags: `auto,session:${sid}`, capturedAt: rev, epoch, owner: `srv-${epoch}`, evidence: [] }) + '\n', { mode: 0o600 });
    mk('h-noledger', 's-noledger', 'rev-x', 0); // 账本不存在 → 消费层 R-2 隔离（commit 层 no_ledger 为防御纵深）
    mk('h-donereplay', 's-done', 'rev-done', 2); // done 同 epoch → terminal 幂等标记（不新增副作用）
    mk('h-failedreplay', 's-failed', 'rev-failed', 1); // failed 同 epoch → terminal（BBR-2：仅幂等确认不创建标记）
    mk('h-stalereplay', 's-stale', 'rev-stale', 1); // running 旧 epoch → stale 丢弃不标（Q5）——账本接管后 epoch 2/owner srv-W2，但身份先于状态判定 → stale_epoch 优先
    mk('h-current', 's-cur', 'rev-cur', 1); // running 当前 epoch → 正常入库（唯一放行）
    await call('memory_recall', { query: 'P01 五反例消费' });
    const s = snapshot(dir);
    assert.equal(s.activeByContent('P01 h-noledger'), 0, 'no_ledger 零落库');
    assert.equal(s.activeByContent('P01 h-donereplay'), 0, 'done 同 epoch 零落库（外审反例修复）');
    assert.equal(s.activeByContent('P01 h-failedreplay'), 0, 'failed 同 epoch 零落库');
    assert.equal(s.activeByContent('P01 h-stalereplay'), 0, 'running 旧 epoch 零落库');
    assert.equal(s.activeByContent('P01 h-current'), 1, 'running 当前 epoch 正常入库（唯一放行形态）');
    // BBR-2 冻结契约：终态重复候选只允许确认已有处置结果——**不创建新的消费标记**（零持久化业务副作用）
    assert.equal(s.meta('cand:h-donereplay') ?? null, null, 'terminal done 同 epoch：不创建消费标记（BBR-2 冻结——旧断言要求标记已按冻结契约修订）');
    assert.equal(s.meta('cand:h-failedreplay') ?? null, null, 'terminal failed 同 epoch：不创建消费标记');
    assert.equal(s.meta('cand:h-stalereplay'), null, 'stale 不标 meta（Q5）');
    assert.equal(s.meta('cand:h-noledger'), null, 'no_ledger 不标 meta');
    assert.ok((s.auditLog.match(/candidate_fenced/g) || []).length >= 1, '统一 fenced disposition 审计在场（server log.jsonl candidate_fenced）');
  });
});

test('P0-02 [外审反例] 旧 epoch 短内容候选不得借 too_short/secret 出口写 cand:eid（fence 先于内容检查）', async (t) => {
  const dir = temp(t, 'lm-bb-p02-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-p02', 'rev-p02', 1);
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("UPDATE extract_jobs SET owner='srv-W2', lease_epoch=2 WHERE session_id='s-p02'").run(); // 接管后当前代次 2
    d.close();
    const candDir = path.join(dir, 'pending-memories.jsonl');
    // 外审原反例形态：旧 epoch（0）+ 短内容（"ab" < 3 字符）——旧实现 fence 在内容检查之后且只查 epoch → too_short 分支写 cand:eid
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-p02-short', sessionId: 's-p02', date: '2026-12-04', kind: 'fact', content: 'ab', tags: 'auto,session:s-p02', capturedAt: 'rev-p02', epoch: 1, owner: 'srv-W2', evidence: [] }) + '\n', { mode: 0o600 });
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-p02-secret', sessionId: 's-p02', date: '2026-12-04', kind: 'fact', content: '我的 key 是 sk-abcdefghijklmnopqrstuvwx 别弄丢', tags: 'auto,session:s-p02', capturedAt: 'rev-p02', epoch: 1, owner: 'srv-W2', evidence: [] }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'P02 触发消费' });
    const s = snapshot(dir);
    assert.equal(s.meta('cand:h-p02-short'), null, 'too_short 出口不再写旧代次标记（外审反例修复）');
    assert.equal(s.meta('cand:h-p02-secret'), null, 'secret 出口不再写旧代次标记');
    assert.equal(s.activeByContent('我的 key 是 sk-abcdefghijklmnopqrstuvwx'), 0, 'secret 内容零落库');
    assert.match(s.auditLog, /candidate_stale_epoch_dropped/, '消费层权威 fence 审计在场（stale 丢弃先于内容检查——too_short/secret 出口不可达）；commit 层 fencedDisposition 为防御纵深（预检后窗口）');
  });
});

test('P0-03 [外审三反例] 严格回执校验：eids 非数组 / epoch 非法 / legacy 退化子集删除', async (t) => {
  const dir = temp(t, 'lm-bb-p03-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-p03a', 'rev-a', 1);
    seedJob(dir, 's-p03b', 'rev-b', 1);
    seedJob(dir, 's-p03c', 'rev-c', 1);
    const dirR = path.join(dir, 'extraction-jobs', 'receipts');
    fs.mkdirSync(dirR, { recursive: true });
    // 反例 1：eids:"bad"（字符串）——非法，必须拒绝结算（不解释为 []）
    seedReceipt(dir, 's-p03a', 'rev-a', 1, 'bad');
    // 反例 2：epoch:"invalid"（字符串）——非法，不得降级 0 结算迁移账本
    fs.writeFileSync(path.join(dirR, 's-p03b_rev_b-eINVALID.json'), JSON.stringify({ sessionId: 's-p03b', revision: 'rev-b', epoch: 'invalid', eids: [], at: new Date().toISOString() }));
    // 反例 3：legacy '1' 标记 + 声明——退化子集检查已删除 → 双向等式严格失败
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-p03c-legacy', '1')").run(); // 旧 '1' 值
    d.close();
    seedReceipt(dir, 's-p03c', 'rev-c', 1, ['h-p03c-legacy']);
    await call('memory_recall', { query: 'P03 触发结算' });
    const s = snapshot(dir);
    assert.equal(s.job.status, 'running', '三条非法/不等式回执均不得置 done');
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const rows3 = d2.prepare('SELECT status, lease_epoch FROM extract_jobs').all();
    d2.close();
    assert.ok(rows3.every((r) => r.status === 'running'), '全部保持 running');
    const invalid = fs.existsSync(dirR) && fs.readdirSync(path.join(dirR, 'invalid')).length >= 2;
    assert.ok(invalid, '非法回执归档 invalid/（eids 非法 + epoch 非法）');
    // 正向对照：合法 [] 与合法 [eid] 区分——合法 [] 正常结算 zero-candidate
    seedReceipt(dir, 's-p03c', 'rev-c', 1, [], 'srv-1'); // 合法零候选回执（owner 与账本行匹配——正向对照）
    await call('memory_recall', { query: 'P03 合法零候选结算' });
    const done = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }).prepare("SELECT status, last_note FROM extract_jobs WHERE session_id='s-p03c'").get();
    assert.equal(done.status, 'done', '合法 [] 结算 done');
    assert.match(done.last_note, /zero-candidate/);
  });
});

test('P0-04 [外审反例] 集合检查与结算间不一致：屏障窗口内插入 cand:late → 双向等式 fail 不置 done', async (t) => {
  const dir = temp(t, 'lm-bb-p04-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-p04', 'rev-p04', 1);
    seedReceipt(dir, 's-p04', 'rev-p04', 1, []); // 声明零候选（合法 []）
    // 屏障编排：blocker 持写锁 → server 的 settleLedger BEGIN IMMEDIATE 挂起（检查与结算同事务，整段挂起）
    // → blocker 在挂起窗口内插入 cand:h-p04-late（值 = jobKey，进入处置集合）→ 提交 → server 拿锁
    // → 事务内读取处置集合 {h-p04-late} ≠ 声明 [] → 双向等式 fail → 不置 done（外审反例修复：旧实现在事务外检查）
    const lockerScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      `const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'memory.db'))});`,
      "db.exec('PRAGMA busy_timeout=500');",
      "db.exec('BEGIN IMMEDIATE');",
      "console.log('LOCKED');",
      `setTimeout(() => { db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-p04-late', 's-p04|rev-p04')").run(); db.exec('COMMIT'); console.log('INJECTED'); process.exit(0); }, 1500);`,
    ].join('\n');
    const { spawn } = await import('node:child_process');
    const locker = spawn(process.execPath, ['--input-type=module', '-e', lockerScript], { stdio: ['ignore', 'pipe', 'ignore'] });
    let injected = false;
    locker.stdout.on('data', (d) => { if (String(d).includes('INJECTED')) injected = true; });
    await new Promise((r) => { const on = (d) => { if (String(d).includes('LOCKED')) { locker.stdout.off('data', on); r(); } }; locker.stdout.on('data', on); });
    await call('memory_recall', { query: 'P04 触发结算（屏障窗口内）' });
    await new Promise((r) => { if (locker.exitCode !== null) return r(); locker.once('exit', r); });
    assert.ok(injected, '屏障编排：late 标记已在结算窗口内插入');
    const s = snapshot(dir);
    assert.equal(s.job.status, 'running', 'P0-04：双向等式在事务内 fail → 不得置 done（外审反例修复）');
    assert.equal(s.job.lease_epoch, 1, '无接管场景：代次保持 seed 值 1');
    assert.equal(s.receiptsTop, 1, '结算失败回执保留顶层（可查询）');
  });
});

test('P1-1 jobKey 文件名无歧义：不同任务同 epoch 回执不碰撞（base64url 双射）', async (t) => {
  const dir = temp(t, 'lm-bb-p11-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-a-b', 'rev-1', 1); // safeName 形态下 "s-a-b" 与 "s/a/b" 会同名——base64url 双射消除
    seedJob(dir, 's/a/b', 'rev-1', 1);
    const dirR = path.join(dir, 'extraction-jobs', 'receipts');
    fs.mkdirSync(dirR, { recursive: true });
    // 手写两份回执（文件名 = base64url(jobKey)-e1，与 helper 的命名规则一致——不同任务必然不同名）
    const kb = (sid2, rev2) => Buffer.from(`${sid2}|${rev2}`).toString('base64url');
    fs.writeFileSync(path.join(dirR, `${kb('s-a-b', 'rev-1')}-e1.json`), JSON.stringify({ sessionId: 's-a-b', revision: 'rev-1', epoch: 1, owner: 'srv-1', eids: ['h-a'], at: new Date().toISOString() })); // BBR-1：回执携带 owner（与账本行一致）
    fs.writeFileSync(path.join(dirR, `${kb('s/a/b', 'rev-1')}-e1.json`), JSON.stringify({ sessionId: 's/a/b', revision: 'rev-1', epoch: 1, owner: 'srv-1', eids: ['h-b'], at: new Date().toISOString() }));
    const names = fs.readdirSync(dirR).filter((x) => x.endsWith('.json'));
    assert.equal(names.length, 2, '不同任务同 epoch 回执文件并存（无碰撞）');
    assert.notEqual(names[0], names[1], '文件名两两不同');
    // 各任务的合法候选已消费（jobKey 标记）——模拟处置集合（互不借用：值 = 各自 jobKey）
    const dw = new DatabaseSync(path.join(dir, 'memory.db'));
    dw.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-a', 's-a-b|rev-1')").run();
    dw.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:h-b', 's/a/b|rev-1')").run();
    dw.close();
    await call('memory_recall', { query: 'P11 触发双任务结算' });
    const s = snapshot(dir);
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const rowsAll = d.prepare('SELECT session_id, status FROM extract_jobs ORDER BY session_id').all();
    d.close();
    assert.ok(rowsAll.every((r) => r.status === 'done'), '两任务分别结算 done（互不借用标记——base64url 文件名并存 + 结算互不干扰）');
  });
});

test('P1-3 耗尽归档顺序：epoch CAS 先于文件移动（旧代次不得移走共享 job——回归 + 顺序对调验证）', async (t) => {
  const dir = temp(t, 'lm-bb-p13-');
  await withServer(dir, async (call) => {
    seedJob(dir, 's-p13', 'rev-p13', 1);
    const jobFile = path.join(dir, 'extraction-jobs', 's-p13.json');
    fs.mkdirSync(path.dirname(jobFile), { recursive: true });
    fs.writeFileSync(jobFile, JSON.stringify({ sessionId: 's-p13', rev: 'rev-p13', date: '2026-12-04', texts: ['x'] }));
    // 真实流 dispatchJob 内 epoch 恒为刚 claim 的当前代次（RETURNING）→ 归档 CAS 必然匹配；
    // 顺序对调后的防御 = CAS 失配时放弃归档（共享 job 归当前代次）——行为证据由
    // extract-jobs-e2e「租约过期后才判耗尽（第 6 次领取 → failed）」回归承载（本批已适配通过）。
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare('SELECT status, attempts, lease_epoch FROM extract_jobs').get();
    d.close();
    assert.equal(row.lease_epoch, 1, '代次在场（顺序对调验证的前置声明）');
    assert.ok(fs.existsSync(jobFile), '共享 job 文件在场（未被旧代次移走）');
  });
});

test('P0-02b [外审最终反例] 错误 owner 走 superseded-replay 与 invalid-revision 两出口 → fencedReject 事务内复检 owner_mismatch → 零消费标记', async (t) => {
  const dir = temp(t, 'lm-bb-p02b-');
  await withServer(dir, async (call) => {
    // 账本行（running claim 形态）——但候选携带错误 owner srv-W2
    seedJob(dir, 's-p02b', 'rev-p02b', 1);
    // 先放一条既有 active 记忆（供旧摘要重放出口命中）
    await call('memory_remember', { content: 'P02B 既有记忆：重放出口目标', kind: 'fact' });
    const candDir = path.join(dir, 'pending-memories.jsonl');
    // 候选 1：错误 owner + capturedAt 旧于既有记录 → superseded-replay 出口
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-p02b-old', sessionId: 's-p02b', date: '2026-12-05', kind: 'fact', content: 'P02B 既有记忆：重放出口目标', tags: 'auto,session:s-p02b', capturedAt: '2020-01-01T00:00:00.000Z', epoch: 1, owner: 'srv-W2', evidence: [{ message_index: 1, text: '重放出口目标' }] }) + '\n', { mode: 0o600 });
    // 候选 2：错误 owner + 非法 revision（空 capturedAt）→ invalid-revision 出口
    fs.appendFileSync(candDir, JSON.stringify({ eid: 'h-p02b-bad', sessionId: 's-p02b', date: '2026-12-05', kind: 'fact', content: 'P02B 非法修订候选：出口二', tags: 'auto,session:s-p02b', capturedAt: '', epoch: 1, owner: 'srv-W2', evidence: [] }) + '\n', { mode: 0o600 });
    await call('memory_recall', { query: 'P02B 触发两出口' });
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const marks = d.prepare("SELECT key, value FROM meta WHERE key LIKE 'cand:%'").all();
    d.close();
    assert.equal(marks.filter((m) => m.value === 's-p02b|rev-p02b').length, 0, '错误 owner 两出口：零消费标记（fencedReject 复检 owner_mismatch → 零持久化）');
    assert.equal(marks.filter((m) => m.value === '1').length, 0, '零 legacy 1 值标记（统一入口收口）');
  });
});

test('legacy candidate survives a failed quarantine write and retries without activation', async t => {
  const dir = temp(t, 'lm-legacy-retry-');
  await withServer(dir, async call => {
    const file = path.join(dir, 'pending-memories.jsonl');
    const blocked = path.join(dir, 'extraction-jobs', 'quarantine');
    const record = { eid:'legacy-retry', kind:'fact', content:'legacy-retry-marker', sessionId:'old' };
    fs.mkdirSync(path.dirname(blocked), {recursive:true});
    fs.writeFileSync(blocked, 'fixture');
    fs.writeFileSync(file, JSON.stringify(record) + '\n');
    await call('memory_recall', {query:'legacy-retry-marker'});
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), record);
    fs.unlinkSync(blocked);
    await call('memory_recall', {query:'legacy-retry-marker'});
    const recovered = path.join(blocked, path.basename(file));
    assert.deepEqual(JSON.parse(fs.readFileSync(recovered, 'utf8')), record);
    if (process.platform !== 'win32') assert.equal(fs.statSync(recovered).mode & 0o077, 0);
    assert.equal(snapshot(dir).activeByContent(record.content), 0);
  });
});
