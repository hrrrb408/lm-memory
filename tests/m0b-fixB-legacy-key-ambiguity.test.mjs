import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { decodeJobKey, encodeJobKey } from '../server/recall-utils.mjs';

// FIX-B（2026-12-08 外审令）：历史拼接键歧义归属反例——
// 外审构造 a|b/c 与 a/b|c 两个任务，只有一条 cand:old=a|b|c 历史记录，两个回执均声明 old：
// 旧实现 settleLedger 结构化键+拼接键「双查并集」让两个不同 (sid,rev) 都命中同一历史值
// → 两任务均 done、settleLedger 返回 2（归属歧义被强行合法化）。
// 契约：历史归属不明确时不得纳入合法处置集合；decodeJobKey 不得对多分隔符历史键按首分隔符猜测；
// 仅对有唯一可信归属证据的旧键兼容（拼接可逆 ⇔ sid/rev 均不含 "|"），否则受控隔离。

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const temp = (t, prefix = 'lm-fixb-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
async function withServer(dir, fn) {
  const c = new Client({ name: 'fixb', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir }, stderr: 'ignore' }));
  try { return await fn(async (name, args) => (await c.callTool({ name, arguments: args })).content?.[0]?.text ?? ''); } finally { await c.close(); }
}
const FULL = `CREATE TABLE IF NOT EXISTS extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))`;
const OWNER = 'srv-A';

test('FIX-B 红灯：歧义历史拼接键 a|b|c 不得被两个不同 (sid,rev) 同时合法处置', async (t) => {
  const dir = temp(t);
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(FULL);
  d.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')").run();
  const lease = new Date(Date.now() + 300_000).toISOString();
  for (const [sid, rev] of [['a|b', 'c'], ['a', 'b|c']]) {
    d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?,?, 'running', 1, ?, 1, ?, 0, 0, ?)")
      .run(sid, rev, OWNER, lease, new Date().toISOString());
  }
  // 唯一历史记录：旧拼接格式 value=a|b|c（可能来自 ('a|b','c') 也可能来自 ('a','b|c')——归属歧义）
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:old', 'a|b|c')").run();
  d.close();
  const rd = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(rd, { recursive: true });
  for (const [sid, rev] of [['a|b', 'c'], ['a', 'b|c']]) {
    fs.writeFileSync(path.join(rd, `${encodeJobKey(sid, rev)}-e1.json`), JSON.stringify({ sessionId: sid, revision: rev, epoch: 1, owner: OWNER, eids: ['old'], at: new Date().toISOString() }));
  }
  await withServer(dir, async (call) => {
    await call('memory_recall', { query: 'FIX-B 歧义键结算触发' }); // 同步 ingestAll → settleLedger
  });
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row1 = d2.prepare("SELECT status FROM extract_jobs WHERE session_id='a|b' AND revision='c'").get();
  const row2 = d2.prepare("SELECT status FROM extract_jobs WHERE session_id='a' AND revision='b|c'").get();
  const candOld = d2.prepare("SELECT value FROM meta WHERE key='cand:old'").get();
  d2.close();
  const receipts = fs.readdirSync(rd).filter((x) => x.endsWith('.json'));
  // 反例断言（修复前必失败）：两个不同 (sid,rev) 均借同一歧义历史值结算 done（外审观察 settleLedger 返回 2）
  assert.ok(!(row1?.status === 'done' && row2?.status === 'done'),
    `FIX-B：歧义历史键被两个不同任务同时合法处置（row(a|b,c)=${row1?.status}，row(a,b|c)=${row2?.status}）——历史归属不明确时不得纳入合法处置集合`);
  // 修复后语义（绿灯）：歧义历史值受控隔离——不结算、不删回执、历史记录原样保留
  assert.equal(row1?.status, 'running', `FIX-B：任务(a|b,c) 保持 running 待真实执行（实际 ${row1?.status}）`);
  assert.equal(row2?.status, 'running', `FIX-B：任务(a,b|c) 保持 running 待真实执行（实际 ${row2?.status}）`);
  assert.equal(candOld?.value, 'a|b|c', 'FIX-B：歧义历史记录原样保留（不猜测归属、不删除）');
  assert.equal(receipts.length, 2, `FIX-B：两回执保留顶层待重新结算（实际 ${receipts.length} 份）`);
}, { timeout: 40_000 });

test('FIX-B 绿灯：decodeJobKey 单分隔符旧键唯一可信拆分，多分隔符拒绝猜测', () => {
  // 结构化键不受影响
  const k = encodeJobKey('a|b', 'c');
  const dk = decodeJobKey(k);
  assert.deepEqual({ sessionId: dk.sessionId, revision: dk.revision, legacy: dk.legacy }, { sessionId: 'a|b', revision: 'c', legacy: false });
  // 单分隔符旧键（base64url 包裹的 "a|b"）→ 唯一可信拆分
  const legacyKey = Buffer.from('a|b', 'utf8').toString('base64url');
  const lk = decodeJobKey(legacyKey);
  assert.ok(lk && lk.legacy === true && lk.sessionId === 'a' && lk.revision === 'b', `单分隔符旧键唯一拆分（实际 ${JSON.stringify(lk)}）`);
  // 多分隔符旧键（"a|b|c"：可拆 ('a','b|c') 也可拆 ('a|b','c')）→ 拒绝首分隔符猜测，返回 null（受控隔离）
  const ambKey = Buffer.from('a|b|c', 'utf8').toString('base64url');
  assert.equal(decodeJobKey(ambKey), null, `多分隔符历史键不得按首分隔符猜测归属（实际 ${JSON.stringify(decodeJobKey(ambKey))}）`);
});
