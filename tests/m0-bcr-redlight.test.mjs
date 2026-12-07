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
async function withServer(dir, env, fn) {
  const c = new Client({ name: 'rl', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stderr: 'ignore' }));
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

// 红灯 B：合法未过期 lease + owner=NULL + 回执 owner=NULL（避开非法 lease 优先分支）→ ROLLBACK 后并发注入新代次不得被误杀
test('RED-B settle 异常 owner 隔离不得误杀并发新代次', async (t) => {
  const dir = temp(t, 'lm-rl-b-');
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(FULL);
  d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, updated_at) VALUES ('s-b','r-b','running',1,NULL,1,?,?)").run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
  d.close();
  const rd = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(rd, { recursive: true });
  const key = Buffer.from('s-b|r-b').toString('base64url');
  fs.writeFileSync(path.join(rd, `${key}-e1.json`), JSON.stringify({ sessionId: 's-b', revision: 'r-b', epoch: 1, owner: null, eids: [], at: new Date().toISOString() }));
  await withServer(dir, {}, async () => {
    await sleep(11_000); // settle 轮：owner NULL → 旧实现 ROLLBACK 后无条件 UPDATE
    // 并发注入：ROLLBACK 后窗口注入新代次（外审两连接场景复刻）
    const w = new DatabaseSync(path.join(dir, 'memory.db'));
    w.prepare("UPDATE extract_jobs SET status='running', owner='new', lease_epoch=2, updated_at=? WHERE session_id='s-b' AND revision='r-b'").run(new Date().toISOString());
    w.close();
    await sleep(2_000);
    const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const row = d2.prepare("SELECT status, owner, lease_epoch FROM extract_jobs WHERE session_id='s-b'").get();
    d2.close();
    // 新代次（owner=new epoch=2）不得被旧结算流程误杀（status 不得因旧 owner-NULL 隔离变 failed）
    assert.ok(!(row.status === 'failed' && row.owner === 'new' && row.lease_epoch === 2), `RED-B：并发新代次被误杀（${JSON.stringify(row)}）`);
  });
}, { timeout: 40_000 });
