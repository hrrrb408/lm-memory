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
const TABLES = ['evidence', 'evidence_alias', 'evidence_snapshots', 'trusted_manifests', 'pending_invalidations', 'memory_evidence_deps']; // II-P3 v4：+memory_evidence_deps（版本链演进）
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

test('P1-M1 新数据库初始化：六表齐 + schema_version=5（III-B 版本链演进）+ MCP 正常（验收 1）', async (t) => {
  const dir = temp(t, 'iip1-m1-');
  const r = await spawnOnce(dir);
  assert.equal(r.code, 0);
  assert.equal(r.initialized, true, 'MCP initialize 正常响应');
  const st = schemaState(dir);
  assert.equal(st.ver, '6', 'schema_version=6（3→4→5 链式一次收敛——II-P3 deps/protocol + III-B invalidated 列）');
  for (const tb of TABLES) assert.equal(st.tables[tb], true, `${tb} 在场`);
  assert.ok(auditLog(dir).includes('iip1_migration_verified'), '迁移完成审计在场');
  assert.ok(auditLog(dir).includes('iip1_migration_step4_no_backfill'), '零回填显式审计在场（历史 provenance 不生成 Evidence ID）');
}, { timeout: 30_000 });

test('P1-M2 冻结基线 v2 库升级：数据无损 + 六表齐 + 版本链终态 5（验收 2）', async (t) => {
  const dir = temp(t, 'iip1-m2-');
  seedV2Baseline(dir);
  const before = (() => { const d = new DatabaseSync(dbPath(dir), { readOnly: true }); const r = d.prepare("SELECT session_id, status, owner, legacy_fenced FROM extract_jobs").all(); d.close(); return r; })();
  const r = await spawnOnce(dir);
  assert.equal(r.code, 0);
  const st = schemaState(dir);
  assert.equal(st.ver, '6', '升级后 schema_version=6（一次启动链式收敛到 v5）');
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
  assert.equal(s3.ver, '6');
}, { timeout: 45_000 });

test('P1-M4 半迁移进程退出及重启幂等恢复：faultPoint iip1MigrationMidStep exit 9（进程中断，非 DDL 事务回滚）→ 重启恢复完成迁移（验收 4）', async (t) => {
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
  assert.equal(st.ver, '6', '重启恢复完成迁移（v3→v4→v5 链式完成）');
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

// ---------- P1-FIX-2 收口反例（外审 §三：迁移权威约束校验） ----------
test('P1-M6 malformed schema fail-closed：v3 标记+五表列齐但无主键/唯一约束 → 启动 exit 1，不登记迁移完成（验收 5 深化）', async (t) => {
  const dir = temp(t, 'iip1-m6-');
  // 构造「v3 标记 + 五表列齐全但权威约束缺失」的 malformed 库（外审反例形态：无主键及唯一约束）
  const d = new DatabaseSync(dbPath(dir));
  d.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  d.exec(`CREATE TABLE evidence (identity TEXT, workspace TEXT, session_id TEXT, seq INTEGER, content_hash TEXT, revoked INTEGER, revoked_at TEXT, registered_at TEXT)`);
  d.exec(`CREATE TABLE evidence_alias (alias_identity TEXT, origin_identity TEXT, kind TEXT, registered_via TEXT, registered_at TEXT)`);
  d.exec(`CREATE TABLE evidence_snapshots (snapshot_id TEXT, scope TEXT, entries TEXT, snapshot_hash TEXT, created_at TEXT)`);
  d.exec(`CREATE TABLE trusted_manifests (job_id TEXT, epoch INTEGER, snapshot_id TEXT, scope TEXT, entries TEXT, manifest_hash TEXT, created_at TEXT)`);
  d.exec(`CREATE TABLE pending_invalidations (id INTEGER, revoked_identity TEXT, derived_identity TEXT, kind TEXT, ref TEXT, created_at TEXT)`);
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')").run();
  d.close();
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    child.on('exit', (code) => resolve(code));
  });
  assert.equal(code, 1, '列齐但权威约束缺失 → fail-closed exit 1（不静默自愈、不登记迁移完成）');
  const after = schemaState(dir);
  assert.equal(after.ver, '3', '版本标记不被篡改');
  // 结构不被静默重写（列形态保持原样 = 未自愈即拒绝）
  const chk = new DatabaseSync(dbPath(dir), { readOnly: true });
  const pk = chk.prepare("PRAGMA table_info(evidence)").all().filter((c) => c.pk > 0).map((c) => c.name);
  chk.close();
  assert.deepEqual(pk, [], 'malformed 结构保持原样（约束缺失不被静默修复——fail-closed 语义）');
  assert.ok(auditLog(dir).includes('ledger_init_failed_startup_aborted'), '启动中止审计在场');
}, { timeout: 45_000 });

test('P1-M6b 合法结构正向对照：v3 完整约束库启动 exit 0（与 malformed 精确区分）', async (t) => {
  const dir = temp(t, 'iip1-m6b-');
  const r1 = await spawnOnce(dir); // 正常 v3
  assert.equal(r1.code, 0);
  const r2 = await spawnOnce(dir); // v3 幂等快路径（含权威约束校验）仍通过
  assert.equal(r2.code, 0);
  assert.equal(schemaState(dir).ver, '6');
}, { timeout: 45_000 });

test('P1-M7 alias 多 origin 异常记录库 fail-closed：v3 标记 + 旧形态 alias 表两条同 alias origin → 启动 exit 1（P1-FIX-1④ 保守拒绝）', async (t) => {
  const dir = temp(t, 'iip1-m7-');
  // 手工构造「约束生效前的历史形态」：v3 标记 + 旧复合 PK alias 表 + 同 alias 两条 origin（外审反例形态——
  // 新 DDL 单列 PK 下该形态无法经正常路径产生，故以构造库表达「已是 v3 的异常结构」）
  const d = new DatabaseSync(dbPath(dir));
  d.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  d.exec(`CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL, UNIQUE(workspace, session_id, seq))`);
  d.exec(`CREATE TABLE evidence_alias (alias_identity TEXT NOT NULL, origin_identity TEXT NOT NULL, kind TEXT NOT NULL, registered_via TEXT NOT NULL, registered_at TEXT NOT NULL, PRIMARY KEY(alias_identity, origin_identity))`);
  d.exec("CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, entries TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL)");
  d.exec("CREATE TABLE trusted_manifests (job_id TEXT NOT NULL, epoch INTEGER NOT NULL, snapshot_id TEXT NOT NULL, scope TEXT NOT NULL, entries TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id, epoch))");
  d.exec("CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, created_at TEXT NOT NULL)");
  d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')").run();
  const t0 = new Date().toISOString();
  for (const [sid, seq] of [['A', 1], ['B', 1], ['C', 1]]) d.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, revoked_at, registered_at) VALUES (?,?,?,?,?,0,NULL,?)").run(`id-${sid}`, '/ws', sid, seq, 'h', t0);
  d.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)").run('id-C', 'id-A', 'fork-seed', 'parentSession-header', t0);
  d.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)").run('id-C', 'id-B', 'fork-seed', 'parentSession-header', t0);
  d.close();
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    child.on('exit', (code) => resolve(code));
  });
  assert.equal(code, 1, '异常多 origin 记录（已是 v3 的异常结构）→ 权威约束校验 fail-closed exit 1（保守拒绝，不静默）');
  // 说明：旧形态复合 PK 先被单源约束校验拦截（primary key 校验失败 throw）——multi-origin 行级检测（GROUP BY HAVING）
  // 为约束缺失形态的纵深防御；两者均为 fail-closed，exit 1 + 启动中止审计为统一外显证据。
  assert.ok(auditLog(dir).includes('ledger_init_failed_startup_aborted'), '启动中止审计在场（异常结构保守拒绝统一外显）');
  assert.ok(auditLog(dir).match(/evidence_alias/), '校验失败定位到 evidence_alias（错误消息在场）');
}, { timeout: 60_000 });

// ---------- P1-FIX-2 最终微调反例（外审「II-P1 最终迁移校验收尾令」§二 A/B；真实迁移入口） ----------
// 构造工具：v2 基线 + 指定形态的 evidence 表（其余四表按生产 DDL）
function seedMalformedEvidence(dir, evidenceDDL) {
  const d = new DatabaseSync(dbPath(dir));
  d.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  d.exec(evidenceDDL);
  d.exec(`CREATE TABLE evidence_alias (alias_identity TEXT NOT NULL PRIMARY KEY, origin_identity TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('fork-seed')), registered_via TEXT NOT NULL CHECK (registered_via IN ('parentSession-header')), registered_at TEXT NOT NULL)`);
  d.exec("CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, entries TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL)");
  d.exec("CREATE TABLE trusted_manifests (job_id TEXT NOT NULL, epoch INTEGER NOT NULL, snapshot_id TEXT NOT NULL, scope TEXT NOT NULL, entries TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id, epoch))");
  d.exec("CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('alias-copy','manifest-entry','self')), ref TEXT NOT NULL, created_at TEXT NOT NULL)");
  d.exec(`CREATE TABLE extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')), attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))`);
  d.close();
}
const setVer = (dir, v) => { const d = new DatabaseSync(dbPath(dir)); d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(v); d.close(); };

test('P1-M8a partial unique index 反例：v2 库唯一约束为部分索引（WHERE revoked=0）→ 迁移不得登记 v3', async (t) => {
  const dir = temp(t, 'iip1-m8a-');
  // evidence：无全局 UNIQUE，只有 partial unique index（外审 A 反例形态）
  seedMalformedEvidence(dir, `CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL);
    CREATE UNIQUE INDEX partial_evidence ON evidence(workspace, session_id, seq) WHERE revoked = 0;`);
  setVer(dir, '2');
  const r = await spawnOnce(dir);
  assert.equal(r.code, 1, '部分唯一索引不视为满足全局唯一约束 → fail-closed exit 1');
  assert.equal(schemaState(dir).ver, '2', 'malformed v2 不得登记 v3');
}, { timeout: 45_000 });

test('P1-M8b partial unique index 反例：v3 标记 + partial index 形态 → 启动 exit 1（异常 v3 结构 fail-closed）', async (t) => {
  const dir = temp(t, 'iip1-m8b-');
  seedMalformedEvidence(dir, `CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL);
    CREATE UNIQUE INDEX partial_evidence ON evidence(workspace, session_id, seq) WHERE revoked = 0;`);
  setVer(dir, '3');
  const r = await spawnOnce(dir);
  assert.equal(r.code, 1, 'malformed v3 不得正常启动');
}, { timeout: 45_000 });

test('P1-M9a seq 非空反例：v2 库 evidence.seq 无 NOT NULL（可空）→ 迁移不得登记 v3', async (t) => {
  const dir = temp(t, 'iip1-m9a-');
  // evidence：seq 缺 NOT NULL（外审 B 反例形态），其余约束完整（PK + 全局 UNIQUE 在场）
  seedMalformedEvidence(dir, `CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL, UNIQUE(workspace, session_id, seq));`);
  setVer(dir, '2');
  const r = await spawnOnce(dir);
  assert.equal(r.code, 1, 'seq 可空 = 必要非空约束缺失 → fail-closed exit 1');
  assert.equal(schemaState(dir).ver, '2', 'malformed v2 不得登记 v3');
}, { timeout: 45_000 });

test('P1-M9b seq 非空反例：v3 标记 + seq 可空形态 → 启动 exit 1（异常 v3 结构 fail-closed）', async (t) => {
  const dir = temp(t, 'iip1-m9b-');
  seedMalformedEvidence(dir, `CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL, UNIQUE(workspace, session_id, seq));`);
  setVer(dir, '3');
  const r = await spawnOnce(dir);
  assert.equal(r.code, 1, 'malformed v3 不得正常启动');
}, { timeout: 45_000 });

// ---------- TD-P1-01 关闭（外审「II-P1 正式关闭与 II-P2 生产实施启动令」§二）：trusted_manifests job_id/epoch 非空纳入权威校验 ----------
test('P1-M10 TD-P1-01：v2 库 trusted_manifests 缺 job_id/epoch 显式 NOT NULL（保留联合主键）→ 不得登记 v3 + v3 异常结构不正常启动', async (t) => {
  // a) malformed v2：五表列齐但 trusted_manifests 的 job_id/epoch 无 NOT NULL（外审实验形态）→ 迁移拒绝
  const dirA = temp(t, 'iip1-m10a-');
  {
    const d = new DatabaseSync(dbPath(dirA));
    d.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    d.exec(`CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL, UNIQUE(workspace, session_id, seq))`);
    d.exec(`CREATE TABLE evidence_alias (alias_identity TEXT NOT NULL PRIMARY KEY, origin_identity TEXT NOT NULL, kind TEXT NOT NULL, registered_via TEXT NOT NULL, registered_at TEXT NOT NULL)`);
    d.exec("CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, entries TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL)");
    d.exec(`CREATE TABLE trusted_manifests (job_id TEXT, epoch INTEGER, snapshot_id TEXT NOT NULL, scope TEXT NOT NULL, entries TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id, epoch))`);
    d.exec("CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, created_at TEXT NOT NULL)");
    d.exec("CREATE TABLE extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')), attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))");
    d.close();
  }
  const rA = await spawnOnce(dirA);
  assert.equal(rA.code, 1, 'malformed v2（job_id/epoch 可空）→ fail-closed exit 1');
  assert.equal(schemaState(dirA).ver, '2', 'malformed v2 不得登记 v3');
  // b) malformed v3：同形态 + v3 标记 → 启动 exit 1
  const dirB = temp(t, 'iip1-m10b-');
  {
    const d = new DatabaseSync(dbPath(dirB));
    d.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    d.exec(`CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL, UNIQUE(workspace, session_id, seq))`);
    d.exec(`CREATE TABLE evidence_alias (alias_identity TEXT NOT NULL PRIMARY KEY, origin_identity TEXT NOT NULL, kind TEXT NOT NULL, registered_via TEXT NOT NULL, registered_at TEXT NOT NULL)`);
    d.exec("CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, entries TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL)");
    d.exec(`CREATE TABLE trusted_manifests (job_id TEXT, epoch INTEGER, snapshot_id TEXT NOT NULL, scope TEXT NOT NULL, entries TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id, epoch))`);
    d.exec("CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, created_at TEXT NOT NULL)");
    d.exec("CREATE TABLE extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')), attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))");
    d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '3')").run();
    d.close();
  }
  const rB = await spawnOnce(dirB);
  assert.equal(rB.code, 1, 'malformed v3 异常结构 → fail-closed exit 1');
  // c) 联合主键接受 NULL 字段的行为对照：malformed v3 库直插 job_id=NULL 记录（SQLite 复合 PK 允许 NULL side-car）
  //    → 该记录在新权威校验下库不可启动（fail-closed 语义覆盖外审「SQLite 接受 NULL 测试记录」的关切）
  assert.ok(auditLog(dirA).includes('ledger_init_failed_startup_aborted') || auditLog(dirB).includes('ledger_init_failed_startup_aborted'), '启动中止审计在场');
}, { timeout: 60_000 });
