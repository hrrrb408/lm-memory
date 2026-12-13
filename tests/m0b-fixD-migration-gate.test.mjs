import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

// FIX-D 迁移门收口（2026-12-08 外审令第三节）：
// ① version=2 字段验证失败统一抛异常进已通过的启动退出路径（exit 1）——无消费者 env 失败标记废除；
// ② 真实迁移中断证据（faultPoint exit 9 于步 2 后 = 真实进程中断，与构造中间态准确区分）+ 幂等恢复；
// ③ 构造中间态对照（手工 SQL 造「列齐但 version=1」）；
// ④ 旧写入者隔离证据：迁移打标（只打标不伪造）后旧 Worker 产物（无 epoch 回执/旧协议心跳）全拒。

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, prefix = 'lm-fixd-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};
const spawnExitCode = (dir, env, waitMs = 8_000) => new Promise((resolve) => {
  const ch = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stdio: 'ignore' });
  let done = false;
  const fin = (v) => { if (!done) { done = true; resolve(v); } };
  const guard = setTimeout(() => { try { ch.kill('SIGKILL'); } catch {} fin('timeout-no-exit'); }, waitMs); // 不退出的形态（旧 fail-open 行为）→ 超时杀掉回报
  ch.on('exit', (code) => { clearTimeout(guard); fin(code); });
  ch.on('error', () => { clearTimeout(guard); fin('spawn-error'); });
});
async function withServer(dir, fn) {
  const c = new Client({ name: 'fixd', version: '1' });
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
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');

// ---- FIX-D① v2 验证形态收口 ----
// 外审令：「version=2 字段验证失败统一抛出异常，进入已经通过的启动退出路径，不保留无消费者失败标记」。
// 生产序列事实：safeAddColumn 先幂等补列（v2 缺列自愈），验证失败路径为纵深防御（throw → 已通过的
// exit(1) catch）。可动态验证的整改面：①无消费者失败标记（LM_LEDGER_INIT_FAILED / bc3_schema_verify_failed_v2）
// 形态废除（源码静态断言 + 运行时审计零出现）；②v2 缺列库启动自愈补列、schema_version 保持 2；
// ③验证失败 throw 文本在场（源码静态断言——进入已通过退出路径的唯一入口形态）。
test('FIX-D① v2 验证形态收口：无消费者 env 标记废除（throw 进已通过 exit 路径）+ v2 缺列自愈', async (t) => {
  const src = fs.readFileSync(SERVER, 'utf8');
  assert.ok(!src.includes('LM_LEDGER_INIT_FAILED'), 'FIX-D①：无消费者 env 失败标记废除（源码零出现——旧形态：标记后继续启动）');
  assert.ok(!src.includes('bc3_schema_verify_failed_v2'), 'FIX-D①：旧标记审计 op 废除');
  assert.ok(src.includes('throw new Error(`bc3 schema verify failed (v2): column ${col} missing`)'), 'FIX-D①：验证失败统一抛异常形态在场（唯一入口 = 已通过的启动退出 catch → exit 1）');

  const dir = temp(t, 'lm-fixd1-');
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(`CREATE TABLE extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')), attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))`);
  d.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')").run();
  d.close();
  const code = await spawnExitCode(dir, {});
  assert.equal(code, 0, `FIX-D①：v2 缺列由 safeAddColumn 幂等自愈（正常启动，实际 ${JSON.stringify(code)}）`);
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const cols = d2.prepare("PRAGMA table_info(extract_jobs)").all().map((c) => c.name);
  assert.ok(cols.includes('hb_seq'), `FIX-D①：缺列自愈补齐（实际 ${cols.join(',')}）`);
  assert.equal(d2.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value, '6', 'FIX-D①：v2 缺列自愈后链式完成 II-P1 v3→II-P3 v4→III-B v5（版本链终态）——bc3 补列断言保留');
  d2.close();
  const log = auditLog(dir);
  assert.ok(!log.includes('bc3_schema_verify_failed_v2'), 'FIX-D①：运行时审计零出现（无消费者标记形态废除）');
}, { timeout: 30_000 });

// ---- FIX-D② 真实迁移中断（faultPoint exit 9）→ 幂等恢复 ----
test('FIX-D② 真实迁移中断：faultPoint 于步 2 后 exit 9（真实进程中断）→ 重启幂等完成 v2、数据零丢失', async (t) => {
  const dir = temp(t, 'lm-fixd2-');
  seedV1(dir, [['s-w', 'r-w', 'running', 1, 'srv-old', 1]]);
  { const d = new DatabaseSync(path.join(dir, 'memory.db')); d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cand:x', '1')").run(); d.close(); } // 旧标记
  const code = await spawnExitCode(dir, { LM_FAULT: 'bc3MigrationMidStep' });
  assert.equal(code, 9, `FIX-D②：真实中断 exit 9（实际 ${JSON.stringify(code)}）`);
  // 中断现场取证（真实半迁移态：步 2 已落、步 4/完成标记未落）
  assert.ok(auditLog(dir).includes('"point":"bc3MigrationMidStep"'), 'FIX-D②：fault_injected 审计在场');
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const sv = d.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  assert.ok(!sv || sv.value !== '2', `FIX-D②：中断在完成标记前（实际 ${JSON.stringify(sv)}）`);
  const cols = d.prepare("PRAGMA table_info(extract_jobs)").all().map((c) => c.name);
  assert.ok(cols.includes('legacy_fenced') && cols.includes('hb_seq'), 'FIX-D②：部分 DDL 已完成 = 真实半迁移态');
  const w = d.prepare("SELECT status, legacy_fenced FROM extract_jobs WHERE session_id='s-w'").get();
  assert.equal(w?.legacy_fenced, 1, 'FIX-D②：步 2 打标已落（真实中断证据）');
  d.close();
  // 重启（无 fault）：迁移幂等重跑完成
  await withServer(dir, async () => {});
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  assert.equal(d2.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value, '6', 'FIX-D②：重启幂等完成 bc3+链式 iip1+iip3+iiib → 终态 6（M1 v6）');
  const w2 = d2.prepare("SELECT status, legacy_fenced, lease_epoch, owner FROM extract_jobs WHERE session_id='s-w'").get();
  assert.ok(w2 && w2.status === 'running' && w2.legacy_fenced === 1 && w2.lease_epoch === 1 && w2.owner === 'srv-old',
    `FIX-D②：中断前行数据零丢失、打标保留（实际 ${JSON.stringify(w2)}）`);
  assert.ok(!d2.prepare("SELECT 1 FROM meta WHERE key='cand:x'").get(), 'FIX-D②：旧标记迁出');
  assert.ok(d2.prepare("SELECT 1 FROM meta WHERE key='legacy-1:cand:x'").get(), 'FIX-D②：旧标记迁移 legacy-1:cand:x 在场');
  d2.close();
  assert.ok(auditLog(dir).includes('bc3_migration_verified'), 'FIX-D②：重启迁移完成审计在场');
}, { timeout: 40_000 });

// ---- FIX-D③ 构造中间态对照 ----
test('FIX-D③ 构造中间态对照（手工 SQL：列齐全但 schema_version=1，非进程中断）→ 直接启动完成迁移', async (t) => {
  const dir = temp(t, 'lm-fixd3-');
  seedV1(dir, [['s-c', 'r-c', 'pending', 0, null, 0]]);
  { // 手工构造「列已全、标记未落」——模拟 D2 中断现场但为构造态（无 fault_injected 审计、无 exit 9）
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.exec("ALTER TABLE extract_jobs ADD COLUMN lease_until TEXT");
    d.exec("ALTER TABLE extract_jobs ADD COLUMN hb_seq INTEGER");
    d.exec("ALTER TABLE extract_jobs ADD COLUMN legacy_fenced INTEGER NOT NULL DEFAULT 0");
    d.close();
  }
  await withServer(dir, async () => {});
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  assert.equal(d.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value, '6', 'FIX-D③：构造中间态直接完成迁移（版本链终态 6（M1 v6 身份迁移演进）——链式收敛）');
  d.close();
  const log = auditLog(dir);
  assert.ok(!log.includes('fault_injected'), 'FIX-D③：构造态无进程中断审计（与 D② 真实中断准确区分）');
}, { timeout: 30_000 });

// ---- FIX-D④ 旧写入者隔离证据 ----
test('FIX-D④ 旧写入者隔离：迁移只打标不伪造；旧 Worker 产物（无 epoch 回执→invalid 归档、旧协议心跳→拒绝续租）全拒', async (t) => {
  const dir = temp(t, 'lm-fixd4-');
  seedV1(dir, [['s-w1', 'r-w1', 'running', 1, 'srv-old', 0]]); // 旧列语义：epoch=0（旧 Worker 无代次概念）
  await withServer(dir, async (call) => {
    const rd = path.join(dir, 'extraction-jobs', 'receipts');
    fs.mkdirSync(rd, { recursive: true });
    const key = Buffer.from('s-w1|r-w1').toString('base64url');
    fs.writeFileSync(path.join(rd, `${key}.json`), JSON.stringify({ sessionId: 's-w1', revision: 'r-w1', eids: [], at: new Date().toISOString() })); // 旧格式回执：无 epoch
    const hbDir = path.join(dir, 'extraction-jobs', 'heartbeat');
    fs.mkdirSync(hbDir, { recursive: true });
    fs.writeFileSync(path.join(hbDir, `${key}.json`), JSON.stringify({ sessionId: 's-w1', revision: 'r-w1', owner: 'srv-old', at: new Date().toISOString() })); // 旧协议心跳：无 epoch/seq
    await sleep(11_500); // 一个 10s 节拍：renewHeartbeats + settleLedger 真实执行
    await call('memory_recall', { query: 'FIX-D④ settle 触发' });
    const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const w = d.prepare("SELECT status, legacy_fenced, lease_epoch, lease_until, owner FROM extract_jobs WHERE session_id='s-w1' AND revision='r-w1'").get();
    const settled = d.prepare("SELECT COUNT(*) AS c FROM outbox WHERE op='extract_settled'").get().c;
    d.close();
    // 打标不伪造：状态/身份原样保留，仅隔离标记与迁移注记语义在场（逐字段断言——node:sqlite 返回 null 原型对象）
    assert.ok(w && w.status === 'running' && w.legacy_fenced === 1 && w.lease_epoch === 0 && w.lease_until === null && w.owner === 'srv-old',
      `FIX-D④：迁移只打标不伪造（实际 ${JSON.stringify(w)}）`);
    // 旧回执：无 epoch = 非法回执 → invalid 归档，绝不结算
    const top = fs.readdirSync(rd).filter((x) => x.endsWith('.json'));
    assert.equal(top.length, 0, `FIX-D④：旧格式回执归档 invalid（顶层残留 ${JSON.stringify(top)}）`);
    assert.ok(fs.existsSync(path.join(rd, 'invalid')), 'FIX-D④：invalid 归档目录在场');
    assert.equal(settled, 0, `FIX-D④：零结算（extract_settled ${settled} 条）`);
    // 旧心跳：协议级身份校验拒绝续租——lease_until 保持 NULL（fenced 行续租守卫 L1246 + 无 epoch 身份拒绝）
    const log = auditLog(dir);
    assert.ok(log.includes('hb_identity_invalid_rejected'), 'FIX-D④：旧协议心跳身份拒绝审计在场');
    assert.ok(log.includes('settle_receipt_invalid_archived'), 'FIX-D④：旧格式回执归档审计在场');
  });
}, { timeout: 40_000 });
