import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, prefix = 'lm-rl-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
async function withServer(dir, env, fn, spawnScript) {
  const c = new Client({ name: 'rl', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [spawnScript ?? SERVER], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stderr: 'ignore' }));
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}
const FULL = `CREATE TABLE IF NOT EXISTS extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))`;

// 红灯 A：running epoch=1 owner=old lease_until="zz-invalid" + 无回执 → ledgerClaim 必须受控接管（epoch 增长且 owner 改变）
test('RED-A ledgerClaim 非法租约受控接管', async (t) => {
  const dir = '/tmp/lm-rl-a-keep';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(FULL);
  d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, updated_at) VALUES ('s-a','r-a','running',1,'old',1,'zz-invalid',?)").run(new Date().toISOString());
  d.close();
  // 真实链路触发：job 文件（mtime 拨回跨孤儿窗）→ lease-tick respawn → dispatchJob → ledgerClaim
  writeConfigSource(dir, { allowRemote: true }); // 与 e2e 同源（否则 dispatchJob config-source-unavailable 前置拦截）
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  const jf = path.join(jd, 's-a.json');
  fs.writeFileSync(jf, JSON.stringify({ sessionId: 's-a', rev: 'r-a', date: '2026-12-06', texts: ['x'] }));
  const past = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(jf, past, past);
  await withServer(dir, { LM_TEST_KEY: 'test' }, async () => {
    await sleep(12_000); // 覆盖一个 lease-tick（真实 ledgerClaim 链路）
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d2.prepare("SELECT status, lease_epoch, owner FROM extract_jobs WHERE session_id='s-a'").get();
    d2.close();
    assert.ok(row.lease_epoch >= 2 && row.owner !== 'old', `RED-A：受控接管（epoch=${row.lease_epoch} owner=${row.owner}）——非法租约不得永久滞留`);
  });
}, { timeout: 40_000 });

// 红灯 B（FIX-A 确定性屏障版，2026-12-08 外审令重做）：账本 owner=NULL（异常历史）行结算时，
// 隔离必须保留在原事务内——旧实现 ROLLBACK 后无条件 UPDATE 存在竞态窗口：屏障间隙新代次接管
// 会被覆盖为 failed（外审两连接反例：最终 status=failed、owner=new、epoch=2）。
// 旧 RED-B 用 sleep(11000) 后注入新代次——不是真正的竞态屏障（外审令废弃）；本版在**精确语句边界**
// 用第二连接注入（fixtures/sqlite-race-driver.mjs），零 sleep、零窗口猜测。
test('RED-B settle 异常 owner 隔离：确定性语句边界屏障（两连接），新代次不得被覆盖', async (t) => {
  const dir = temp(t, 'lm-rl-b-');
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(FULL);
  d.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')").run(); // v2 库：启动迁移短路（屏障 SQL 只在 settleLedger 出现，杜绝启动期误触发）
  d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-b','r-b','running',1,NULL,1,?,0,0,?)")
    .run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
  d.close();
  const rd = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(rd, { recursive: true });
  const key = Buffer.from(JSON.stringify(['s-b', 'r-b'])).toString('base64url');
  fs.writeFileSync(path.join(rd, `${key}-e1.json`), JSON.stringify({ sessionId: 's-b', revision: 'r-b', epoch: 1, owner: null, eids: [], at: new Date().toISOString() }));
  const evidence = path.join(dir, 'barrier-evidence.jsonl');
  const DRIVER = fileURLToPath(new URL('./fixtures/sqlite-race-driver.mjs', import.meta.url));
  await withServer(dir, {
    LM_RACE_BARRIER: '1', LM_RACE_DB: path.join(dir, 'memory.db'),
    LM_RACE_SID: 's-b', LM_RACE_REV: 'r-b', LM_RACE_EVIDENCE: evidence,
  }, async (call) => {
    await call('memory_recall', { query: 'RED-B 屏障触发' }); // 同步 ingestAll → settleLedger（屏障在隔离 UPDATE 语句边界注入）
  }, DRIVER);
  const evLines = fs.existsSync(evidence) ? fs.readFileSync(evidence, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.equal(evLines.length, 1, `RED-B：屏障必须在目标语句边界恰好触发一次（实际 ${evLines.length} 次）`);
  const ev = JSON.parse(evLines[0]);
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = d2.prepare("SELECT status, owner, lease_epoch, last_note FROM extract_jobs WHERE session_id='s-b' AND revision='r-b'").get();
  d2.close();
  // 反例断言（修复前必失败）：ROLLBACK 后无条件 UPDATE 把屏障注入的新代次覆盖为 failed/new/2
  assert.ok(!(row.status === 'failed' && row.owner === 'new' && row.lease_epoch === 2),
    `RED-B：屏障注入的新代次被覆盖（${JSON.stringify(row)}，屏障=${ev.barrier}）——隔离必须保留在原事务内或绑定完整身份 CAS`);
  // 修复后语义（绿灯）：屏障写被事务写锁拒（SQLITE_BUSY，busy_timeout=0 立即失败）→ 新代次从未存在；
  // 行以原身份（owner=NULL、epoch=1）受控隔离为 failed。
  assert.equal(ev.barrier, 'blocked', `RED-B：隔离语句必须在原事务内执行（屏障写须被写锁拒绝，实际=${ev.barrier}）`);
  assert.equal(row.status, 'failed', `RED-B：异常历史行受控隔离为 failed（实际 ${row.status}）`);
  assert.equal(row.owner, null, `RED-B：隔离不伪造身份（owner 保持 NULL，实际 ${JSON.stringify(row.owner)}）`);
  assert.equal(row.lease_epoch, 1, `RED-B：隔离不改代次（epoch 保持 1，实际 ${row.lease_epoch}）`);
  assert.equal(row.last_note, 'legacy-owner-null-migrated', `RED-B：隔离注记在场（实际 ${row.last_note}）`);
}, { timeout: 40_000 });
