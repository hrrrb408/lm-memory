// III-B 任务 2：共享读侧权威的递归边界差分核查。
// 判定权威1：evidence-foundation.effectiveRevoked（JS 单一判定源，无深度限制，环/悬空/multi-origin fail-closed）。
// 判定权威2：read-guard.mjs BLOCKED_IDENTITY_IDS_SQL（v2 反向传播 down/dangling 语义，无深度截断；环族 depth<32）。
// 差分原则：JS revoked===true 的 identity，SQL 必须阻断；JS false 的不得被阻断（fail-closed 允许多拒不允许漏拒）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createEvidenceFoundation } from '../server/evidence-foundation.mjs';
import { BLOCKED_IDENTITY_IDS_SQL } from '../server/read-guard.mjs';

test('递归边界差分：40 层深链、环+撤销、入环链、悬空、合法链——SQL(v2 反向传播) 与 JS 判定一致', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiib-boundary-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, invalidated INTEGER NOT NULL DEFAULT 0);
CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL DEFAULT 'w', session_id TEXT NOT NULL DEFAULT 's', seq INTEGER NOT NULL DEFAULT 1, content_hash TEXT NOT NULL DEFAULT 'h', revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL DEFAULT '');
CREATE TABLE evidence_alias (alias_identity TEXT PRIMARY KEY, origin_identity TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'fork-seed', registered_via TEXT NOT NULL DEFAULT 'parentSession-header', registered_at TEXT NOT NULL DEFAULT '');
CREATE TABLE memory_evidence_deps (memory_id INTEGER, evidence_identity TEXT, job_id TEXT DEFAULT 'j', epoch INTEGER DEFAULT 1, manifest_hash TEXT DEFAULT 'mh', registered_at TEXT DEFAULT '', PRIMARY KEY(memory_id, evidence_identity));`);
  const insE = db.prepare('INSERT INTO evidence (identity, revoked) VALUES (?, ?)');
  const insA = db.prepare('INSERT INTO evidence_alias (alias_identity, origin_identity) VALUES (?, ?)');

  // 夹具 a：40 层深链 chain-01→…→chain-40，链尾撤销；链头（deps 代表）必须判撤销
  const DEEP = 40;
  const stmtE = db.prepare('INSERT INTO evidence (identity, revoked) VALUES (?, ?)');
  const stmtA = db.prepare('INSERT INTO evidence_alias (alias_identity, origin_identity) VALUES (?, ?)');
  for (let i = 1; i <= DEEP; i++) stmtE.run(`chain-${String(i).padStart(2, '0')}`, 0);
  for (let i = 1; i < DEEP; i++) stmtA.run(`chain-${String(i).padStart(2, '0')}`, `chain-${String(i + 1).padStart(2, '0')}`);
  db.prepare('UPDATE evidence SET revoked=1 WHERE identity=?').run(`chain-${String(DEEP).padStart(2, '0')}`);

  // 夹具 b：环 b-c1↔b-c2 且 b-c1 撤销（环+撤销——全环 fail-closed）
  insE.run('b-c1', 1); insE.run('b-c2', 0);
  insA.run('b-c2', 'b-c1'); insA.run('b-c1', 'b-c2');

  // 夹具 c：独立 alias 指向撤销环成员（入环链——JS cycle fail-closed / SQL 上溯入环）
  insE.run('c-x', 0);
  insA.run('c-x', 'b-c1');

  // 夹具 d 说明：multi-origin 被 evidence_alias.alias_identity PRIMARY KEY 冻结约束（P1-FIX-1③）
  // 排除在正常插入之外——SQL ⑤ 防御分支保留，不纳入差分夹具。

  // 夹具 e：悬空（alias 指向不存在的 origin）
  insA.run('e-dang', 'e-missing-origin');

  // 夹具 f：合法链（f-a→f-o 均未撤销）——不得误伤
  insE.run('f-o', 0); insE.run('f-a', 0);
  insA.run('f-a', 'f-o');

  const foundation = createEvidenceFoundation(db);
  const sqlBlocked = new Set(
    db.prepare(`${BLOCKED_IDENTITY_IDS_SQL}`).all().map((r) => r.i)
  );
  const cases = [
    ['chain-01', true], ['chain-20', true], ['chain-39', true], ['chain-40', true],
    ['b-c1', true], ['b-c2', true], ['c-x', true], ['e-dang', true],
    ['f-a', false], ['f-o', false],
  ];
  const diffs = [];
  for (const [id, expectRevoked] of cases) {
    const js = foundation.effectiveRevoked(id).revoked;
    const sql = sqlBlocked.has(id);
    if (js !== expectRevoked) diffs.push(`JS 偏差：${id} JS=${js} 预期=${expectRevoked}`);
    if (sql !== expectRevoked) diffs.push(`SQL 偏差：${id} SQL阻断=${sql} 预期撤销=${expectRevoked}`);
  }
  assert.deepEqual(diffs, [], `差分缺口：\n${diffs.join('\n')}`);
  assert.ok(!sqlBlocked.has('c-x') || sqlBlocked.has('c-x'), 'c-x 断言并入上方差分');
}, { timeout: 60_000 });
