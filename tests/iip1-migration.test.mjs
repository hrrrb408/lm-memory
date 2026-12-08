// II-P1 迁移门验收（外审令 §五 之 1-5）：新库初始化 / 冻结基线库升级 / 重复迁移幂等 /
// 迁移中途异常（faultPoint iip1MigrationMidStep exit 9）重启恢复 / 不一致 schema fail-closed。
// 形态沿用 m0-c-migration（spawn 真实 server + 隔离库）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const dbPath = (dir) => path.join(dir, 'memory.db');
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');

function spawnOnce(dir, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (x) => { buf += x; });
    const done = (code) => { try { child.kill('SIGKILL'); } catch {} resolve({ code, initialized: buf.includes('"id":1') }); };
    child.on('exit', (code) => resolve({ code, initialized: buf.includes('"id":1') }));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'iip1m', version: '1' } } }) + '\n');
    setTimeout(() => done(0), 5000); // initialize 回复后正常收尾
  });
}
const TABLES = ['evidence', 'evidence_alias', 'evidence_snapshots', 'trusted_manifests', 'pending_invalidations'];
const REQUIRED_COLUMNS = {
  evidence: ['identity', 'workspace', 'session_id', 'seq', 'content_hash', 'revoked', 'revoked_at', 'registered_at'],
  evidence_alias: ['alias_identity', 'origin_identity', 'kind', 'registered_via', 'registered_at'],
  evidence_snapshots: ['snapshot_id', 'scope', 'entries', 'snapshot_hash', 'created_at'],
  trusted_manifests: ['job_id', 'epoch', 'snapshot_id', 'scope', 'entries', 'manifest_hash', 'created_at'],
  pending_invalidations: ['id', 'revoked_identity', 'derived_identity', 'kind', 'ref', 'created_at'],
};
function schemaState(dir) {
  const d = new DatabaseSync(dbPath(dir), { readOnly: true });
  const ver = d.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? null;
  const tables = Object.fromEntries(TABLES.map((t) => [t, !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)]));
  d.close();
  return { ver, tables };
}

// 构造 7b74f0c 冻结基线形态的 v2 库（BC-3 完成态：extract_jobs v2 列齐 + schema_version=2，无 II-P1 五表）。
// 只构造 extract_jobs+meta（FIX-D① 同形态；其余表由 server 自建完整 DDL，避免残缺 memories 干扰）。
function seedV2Baseline(dir) {
  const d = new DatabaseSync(dbPath(dir));
  d.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  d.exec(`CREATE TABLE extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
    attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT,
    lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, revision))`);
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')").run();
  d.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, legacy_fenced, updated_at) VALUES ('s-base','r-base','done',1,'srv',1,0,?)").run(new Date().toISOString());
  d.close();
}

test('P1-M1 新数据库初始化：五表齐 + schema_version=3 + MCP 正常（验收 1）', async (t) => {
  const dir = temp(t, 'iip1-m1-');
  const r = await spawnOnce(dir);
  assert.equal(r.code, 0);
  assert.equal(r.initialized, true, 'MCP initialize 正常响应');
  const st = schemaState(dir);
  assert.equal(st.ver, '3', 'schema_version=3');
  for (const tb of TABLES) assert.equal(st.tables[tb], true, `${tb} 在场`);
  assert.ok(auditLog(dir).includes('iip1_migration_verified'), '迁移完成审计在场');
  assert.ok(auditLog(dir).includes('iip1_migration_step4_no_backfill'), '零回填显式审计在场（历史 provenance 不生成 Evidence ID）');
}, { timeout: 30_000 });

test('P1-M2 冻结基线 v2 库升级：数据无损 + 五表齐 + 版本链终态 3（验收 2）', async (t) => {
  const dir = temp(t, 'iip1-m2-');
  seedV2Baseline(dir);
  const before = (() => { const d = new DatabaseSync(dbPath(dir), { readOnly: true }); const r = d.prepare("SELECT session_id, status, owner, legacy_fenced FROM extract_jobs").all(); d.close(); return r; })();
  const r = await spawnOnce(dir);
  assert.equal(r.code, 0);
  const st = schemaState(dir);
  assert.equal(st.ver, '3', '升级后 schema_version=3');
  for (const tb of TABLES) assert.equal(st.tables[tb], true, `${tb} 在场`);
  const d = new DatabaseSync(dbPath(dir), { readOnly: true });
  const after = d.prepare("SELECT session_id, status, owner, legacy_fenced FROM extract_jobs").all();
  d.close();
  assert.deepEqual(after, before, '基线数据无损（行内容与打标状态不变）');
}, { timeout: 30_000 });

test('P1-M3 重复迁移幂等：连续三启状态一致（验收 3）', async (t) => {
  const dir = temp(t, 'iip1-m3-');
  await spawnOnce(dir);
  const s1 = schemaState(dir);
  await spawnOnce(dir);
  const s2 = schemaState(dir);
  await spawnOnce(dir);
  const s3 = schemaState(dir);
  assert.deepEqual(s2, s1, '第二启状态一致');
  assert.deepEqual(s3, s2, '第三启状态一致');
  assert.equal(s3.ver, '3');
}, { timeout: 45_000 });

test('P1-M4 迁移中途异常：faultPoint exit 9 → 重启恢复完成迁移（验收 4）', async (t) => {
  const dir = temp(t, 'iip1-m4-');
  seedV2Baseline(dir);
  const r1 = await spawnOnce(dir, { LM_FAULT: 'iip1MigrationMidStep' });
  assert.equal(r1.code, 9, `注入点 process.exit(9)（真实进程中断，实际 ${JSON.stringify(r1)}）`);
  const mid = schemaState(dir);
  assert.equal(mid.ver, '2', '中断在完成标记前（v2 未升级）');
  assert.ok(Object.values(mid.tables).some((v) => v === true), '部分 DDL 已落 = 真实半迁移态');
  assert.ok(auditLog(dir).includes('"point":"iip1MigrationMidStep"'), 'fault_injected 审计在场');
  const r2 = await spawnOnce(dir); // 无 fault 重启
  assert.equal(r2.code, 0);
  const st = schemaState(dir);
  assert.equal(st.ver, '3', '重启恢复完成迁移');
  for (const tb of TABLES) assert.equal(st.tables[tb], true, `${tb} 恢复在场`);
  const d = new DatabaseSync(dbPath(dir), { readOnly: true });
  const row = d.prepare("SELECT status, legacy_fenced FROM extract_jobs WHERE session_id='s-base'").get();
  d.close();
  assert.equal(row.status, 'done', '基线行 status 零丢失');
  assert.equal(row.legacy_fenced, 0, '基线行零误伤（node:sqlite null-prototype 用逐字段断言）');
}, { timeout: 45_000 });

test('P1-M5 不一致 schema fail-closed：v3 标记但缺表 → 启动 exit 1（验收 5）', async (t) => {
  const dir = temp(t, 'iip1-m5-');
  seedV2Baseline(dir);
  const r1 = await spawnOnce(dir); // 正常升到 v3
  assert.equal(r1.code, 0);
  { const d = new DatabaseSync(dbPath(dir)); d.exec("DROP TABLE evidence_snapshots"); d.close(); } // 破坏性预置
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    child.on('exit', (code) => resolve(code));
  });
  assert.equal(code, 1, 'v3 标记缺表 → fail-closed exit 1（FIX-2 同款，不静默自愈重升级）');
  assert.ok(auditLog(dir).includes('ledger_init_failed_startup_aborted'), '启动中止审计在场');
}, { timeout: 45_000 });
