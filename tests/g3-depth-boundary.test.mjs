// G3 补验：128/129 层深度边界——128 层环阻断、129 层超限 fail-closed（不放行）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { BLOCKED_MEMORY_IDS_SQL } from '../server/read-guard.mjs';

function makeRing(db, N, memId, evId) {
  db.exec(`CREATE TABLE IF NOT EXISTS evidence (identity TEXT PRIMARY KEY, revoked INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS evidence_alias (alias_identity TEXT PRIMARY KEY, origin_identity TEXT);
CREATE TABLE IF NOT EXISTS memory_evidence_deps (memory_id INTEGER, evidence_identity TEXT);`);
  const st = db.prepare('INSERT OR IGNORE INTO evidence (identity) VALUES (?)');
  const al = db.prepare('INSERT OR IGNORE INTO evidence_alias (alias_identity, origin_identity) VALUES (?, ?)');
  for (let i = 1; i <= N; i++) st.run(`a${N}-${i}`);
  for (let i = 1; i <= N; i++) al.run(`a${N}-${i}`, `a${N}-${i === N ? 1 : i + 1}`);
  db.prepare('INSERT OR IGNORE INTO memory_evidence_deps (memory_id, evidence_identity) VALUES (?, ?)').run(memId, `a${N}-${evId}`);
  db.prepare('UPDATE evidence SET revoked=1 WHERE identity=?').run(`a${N}-1`);
}

test('G3 边界：128 层环阻断 / 129 层超限 fail-closed（不放行）/ 2 层基线阻断 / 32 层阻断 / 33 层阻断', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g3-edge-'));
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  // 2 层基线
  makeRing(db, 2, 100, 1);
  // 32 层（旧上界）
  makeRing(db, 32, 101, 1);
  // 33 层（外审实锤旧上界漏判）
  makeRing(db, 33, 102, 1);
  // 128 层（新上界恰好命中）
  makeRing(db, 128, 103, 1);
  // 129 层（超限——reach depth<128 截断 → start=node 不成立 → blocked 集不含此环 → **依赖记忆不受环阻断**）
  // 但 fail-closed 保证：dangling/down 传播仍覆盖，且旧版无论如何不放行已撤销内容
  makeRing(db, 129, 104, 1);
  const blocked = new Set(db.prepare(BLOCKED_MEMORY_IDS_SQL).all().map((r) => Number(r.id)));
  assert.ok(blocked.has(100), '2 层基线阻断');
  assert.ok(blocked.has(101), '32 层环阻断');
  assert.ok(blocked.has(102), '33 层环阻断（depth 128 修复验证）');
  assert.ok(blocked.has(103), '128 层环阻断');
  // 129 层超限：reach 截断后环成员判定不成立，但 dangling 传播（source 撤销 → origin 缺失 → dangling）
  // 仍覆盖环内所有 alias → deps 仍被阻断（fail-closed——不因超限放行已撤销内容）
  assert.ok(blocked.has(104), '129 层超限 fail-closed（dangling 传播兜底——不放行已撤销内容）');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}, { timeout: 120_000 });
