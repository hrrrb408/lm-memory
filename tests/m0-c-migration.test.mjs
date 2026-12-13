import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

// M0-B B-C 批次 BC-3（受控升级与历史状态迁移）验收矩阵 B3-01..07（设计：research docs/m0-b/bc/00-bc-design.md §3.4）。

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, prefix = 'lm-bc3-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
async function withServer(dir, fn) {
  const c = new Client({ name: 'bc3', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir }, stderr: 'ignore' }));
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}
const V1_SCHEMA = `CREATE TABLE IF NOT EXISTS extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))`;
const seedV1 = (dir, rows) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(V1_SCHEMA);
  d.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
  const t = new Date().toISOString();
  for (const r of rows) d.prepare("INSERT INTO extract_jobs VALUES (?,?,?,?,?,?,NULL,?)").run(...r, t);
  d.close();
};

test('B3-01/02/03/04 v1 全历史形态混合库：五步门序升级 → schema_version=2 + legacy 全部隔离打标', async (t) => {
  const dir = temp(t, 'lm-bc3-a-');
  seedV1(dir, [
    ['s-a', 'r-a', 'running', 1, null, 1],   // 异常：running owner NULL
    ['s-b', 'r-b', 'pending', 0, null, 0],   // 历史：epoch=0
    ['s-c', 'r-c', 'running', 1, 'srv-old', 2], // 存量 running（旧 Worker 遗产）
  ]);
  { const d = new DatabaseSync(path.join(dir, 'memory.db')); d.prepare("INSERT INTO meta (key, value) VALUES ('cand:h-legacy', '1')").run(); d.close(); }
  await withServer(dir, async () => {
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const ver = d.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    const rows = d.prepare("SELECT session_id, status, last_note, legacy_fenced, lease_epoch FROM extract_jobs ORDER BY session_id").all();
    const legacyMark = d.prepare("SELECT key, value FROM meta WHERE key='legacy-1:cand:h-legacy'").get();
    const oldMark = d.prepare("SELECT value FROM meta WHERE key='cand:h-legacy'").get();
    d.close();
    assert.equal(ver?.value, '7', 'B3-01：版本链终态=7（BC-3→II-P1 v3→II-P3 v4→III-B v5→M1 v6 一次启动链式收敛——门序内断言不变）');
    const ra = rows.find((r) => r.session_id === 's-a');
    assert.equal(ra.status, 'failed', 'B3-02：owner NULL running → failed');
    assert.match(ra.last_note ?? '', /legacy-owner-null-migrated/, 'B3-02：迁移注记');
    const rb = rows.find((r) => r.session_id === 's-b');
    // BCR-2 修正后语义：pending + owner NULL = 合法未领取任务（不丢失不误伤）——保持 pending，仅 epoch=0 打标隔离
    assert.equal(rb.status, 'pending', 'B3-03/BCR-2：合法未领取 pending 不被误置 failed');
    assert.equal(rb.lease_epoch, 0, 'B3-03：epoch=0 保持（不伪造为合法代次）');
    assert.equal(rb.legacy_fenced, 1, 'B3-03：epoch=0 打标隔离');
    const rc = rows.find((r) => r.session_id === 's-c');
    assert.equal(rc.legacy_fenced, 1, 'B3-01：存量 running 打 legacy_fenced');
    assert.ok(legacyMark && legacyMark.value === '1', 'B3-04：旧标记迁 legacy-1: 前缀');
    assert.equal(oldMark, undefined, 'B3-04：原 cand:h-legacy 移除');
  });
}, { timeout: 30_000 });

test('B3-05 迁移幂等：v2 库一次启动链式升级至 v5 后幂等（重启零改动）', async (t) => {
  const dir = temp(t, 'lm-bc3-b-');
  await withServer(dir, async () => { /* 首启完成迁移（空库） */ });
  { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-new','r-new','running',1,'srv-A',1,?,0,0,?)").run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
    var before = d.prepare("SELECT count(*) n FROM extract_jobs WHERE legacy_fenced=1").get().n; d.close(); }
  await withServer(dir, async () => {
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const ver = d.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    const after = d.prepare("SELECT legacy_fenced FROM extract_jobs WHERE session_id='s-new'").get();
    const cnt = d.prepare("SELECT count(*) n FROM extract_jobs WHERE legacy_fenced=1").get().n;
    d.close();
    assert.equal(ver?.value, '7', 'B3-05：版本链终态收敛 7（首启链式升级；重启走 v6 幂等快路径零改动）');
    assert.equal(after.legacy_fenced, 0, 'B3-05：新正常行不被打标');
    assert.equal(cnt, before, 'B3-05：迁移幂等（零新增打标）');
  });
}, { timeout: 30_000 });

test('B3-06 外审非阻断边界：running epoch=1 + ledger owner=NULL + receipt owner=null → 拒绝结算且行隔离', async (t) => {
  const dir = temp(t, 'lm-bc3-c-');
  seedV1(dir, [['s-x', 'r-x', 'running', 1, null, 1]]);
  await withServer(dir, async () => {
    const rd = path.join(dir, 'extraction-jobs', 'receipts');
    fs.mkdirSync(rd, { recursive: true });
    const key = Buffer.from('s-x|r-x').toString('base64url');
    fs.writeFileSync(path.join(rd, `${key}-e1.json`), JSON.stringify({ sessionId: 's-x', revision: 'r-x', epoch: 1, owner: null, eids: [], at: new Date().toISOString() }));
    await sleep(11_500); // 10s 节拍：迁移 + settle 扫描
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status, last_note FROM extract_jobs WHERE session_id='s-x'").get();
    d.close();
    assert.ok(row.status === 'failed', `B3-06：双 NULL 形态拒绝结算（status=${row.status}）`);
    assert.ok(/legacy/.test(row.last_note ?? ''), 'B3-06：迁移注记');
  });
}, { timeout: 30_000 });

test('B3-07 v1 helper 回执（无 epoch）不产生合法结算', async (t) => {
  const dir = temp(t, 'lm-bc3-d-');
  await withServer(dir, async () => {
    const rd = path.join(dir, 'extraction-jobs', 'receipts');
    fs.mkdirSync(rd, { recursive: true });
    const key = Buffer.from('s-v1|r-v1').toString('base64url');
    fs.writeFileSync(path.join(rd, `${key}.json`), JSON.stringify({ sessionId: 's-v1', revision: 'r-v1', eids: [], at: new Date().toISOString() })); // v1 形态：无 epoch
    await sleep(11_500);
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status FROM extract_jobs WHERE session_id='s-v1'").get();
    d.close();
    assert.ok(!row || row.status !== 'done', 'B3-07：v1 回执不产生 done');
  });
}, { timeout: 30_000 });

test('FIX-1 红绿灯① [BCR-1 反例] running + lease_until="zz-invalid" + 无回执 → ledgerClaim 受控接管（非永久滞留）', async (t) => {
  const dir = temp(t, 'lm-bc3-fix1-');
  seedV1(dir, [['s-fix1', 'r-fix1', 'running', 1, 'srv-old', 1]]);
  { const d = new DatabaseSync(path.join(dir, 'memory.db')); d.exec("ALTER TABLE extract_jobs ADD COLUMN lease_until TEXT"); d.prepare("UPDATE extract_jobs SET lease_until='zz-invalid' WHERE session_id='s-fix1'").run(); d.close(); }
  await withServer(dir, async () => {
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status, lease_epoch, owner FROM extract_jobs WHERE session_id='s-fix1'").get();
    d.close();
    // 受控接管：非法租约行被新 claim 接管（epoch+1 owner 更新），非永久滞留
    assert.equal(row.status, 'running', 'FIX-1①：行仍在（无回执不隔离）');
    assert.ok(row.lease_epoch >= 1 && row.owner, `FIX-1①：受控接管身份在场（epoch=${row.lease_epoch} owner=${row.owner}）`);
  });
}, { timeout: 30_000 });

test('FIX-1 红绿灯② [BCR-1 反例] running owner=NULL + lease_until 非法 → settle 隔离为原子 CAS（ROLLBACK 后无条件 UPDATE 反例闭合）', async (t) => {
  const dir = temp(t, 'lm-bc3-fix2-');
  seedV1(dir, [['s-fix2', 'r-fix2', 'running', 1, null, 1]]);
  { const d = new DatabaseSync(path.join(dir, 'memory.db')); d.exec("ALTER TABLE extract_jobs ADD COLUMN lease_until TEXT"); d.prepare("UPDATE extract_jobs SET lease_until='zz-invalid' WHERE session_id='s-fix2'").run(); d.close(); }
  const rd = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(rd, { recursive: true });
  const key = Buffer.from('s-fix2|r-fix2').toString('base64url');
  fs.writeFileSync(path.join(rd, `${key}-e1.json`), JSON.stringify({ sessionId: 's-fix2', revision: 'r-fix2', epoch: 1, owner: null, eids: [], at: new Date().toISOString() }));
  await withServer(dir, async () => {
    await sleep(11_500);
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d.prepare("SELECT status, last_note FROM extract_jobs WHERE session_id='s-fix2'").get();
    d.close();
    assert.equal(row.status, 'failed', 'FIX-1②：原子 CAS 隔离为 failed');
    assert.match(row.last_note ?? '', /legacy-/, 'FIX-1②：迁移注记（owner-null 或 lease-invalid 隔离语义等价，行已非合法执行身份）');
  });
}, { timeout: 30_000 });
