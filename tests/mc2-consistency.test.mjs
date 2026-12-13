// MC-2 派生索引一致性：孤儿/缺失检测与修复收敛（权威分离——memories 行为唯一权威，派生索引全部可重建）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { checkAndRepairIndexConsistency, checkIndexConsistency } from '../server/index-consistency.mjs';

async function build() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc2-'));
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT, tags TEXT DEFAULT '', status TEXT DEFAULT 'active', invalidated INTEGER NOT NULL DEFAULT 0, emb BLOB, emb_en BLOB);
CREATE VIRTUAL TABLE memories_fts USING fts5(content, tags, content='memories', content_rowid='id', tokenize='trigram');
CREATE TABLE passage_vectors (memory_id INTEGER NOT NULL, model TEXT, ordinal INTEGER, vec BLOB);
CREATE TABLE edges (src INTEGER NOT NULL, dst INTEGER NOT NULL, rel TEXT, weight REAL DEFAULT 1);`);
  const ins = db.prepare("INSERT INTO memories (id, content, status) VALUES (?, ?, 'active')");
  ins.run(1, '一致性验证场景 权威记忆甲（FTS 在场形态）');
  db.prepare("INSERT INTO memories_fts(rowid, content, tags) VALUES (1, '一致性验证场景 权威记忆甲（FTS 在场形态）', '')").run();
  ins.run(2, '一致性验证场景 权威记忆乙（无 FTS 行——周期 rebuild 收敛）');
  // ③ passage 孤儿（权威行 99 不存在）
  db.prepare("INSERT INTO passage_vectors (memory_id, model, ordinal, vec) VALUES (99, 'm', 0, ?)").run(Buffer.from([1, 2]));
  // ④ edges 孤儿（dst=88 不存在）
  db.prepare("INSERT INTO edges (src, dst, rel) VALUES (1, 88, 'similar')").run();
  return { db, dir };
}

test('MC-2 检测：FTS 孤儿/缺失、passage 孤儿、edges 孤儿全部识别（before）', async (t) => {
  const { db } = await build();
  const issues = checkIndexConsistency(db);
  assert.ok(typeof issues.ftsOrphan === 'number' && typeof issues.passageOrphan === 'number', '孤儿检测在场（FTS 索引覆盖归周期 rebuild——external content 无法查询检测）');
  assert.ok(issues.passageOrphan === 1, `passage 孤儿识别=${issues.passageOrphan}`);
  assert.ok(issues.edgesOrphan === 1, `edges 孤儿识别=${issues.edgesOrphan}`);
}, { timeout: 60_000 });

test('MC-2 修复收敛：repair 后二次检测零孤儿+权威行无损+FTS 全覆盖', async (t) => {
  const { db } = await build();
  const r = checkAndRepairIndexConsistency(db);
  const after = checkIndexConsistency(db);
  assert.equal(after.ftsOrphan, 0, 'FTS 孤儿清零');
  assert.equal(after.passageOrphan, 0, '修复后 passage 孤儿清零');
  assert.equal(after.passageOrphan, 0, 'passage 孤儿清零');
  assert.equal(after.edgesOrphan, 0, 'edges 孤儿清零');
  // 权威分离：memories 行内容无损（修复只动派生索引）
  const rows = db.prepare('SELECT id, content, status FROM memories ORDER BY id').all();
  assert.equal(rows.length, 2, '权威行数不变');
  assert.ok(rows.every((r) => r.content && r.status === 'active'), '权威行内容完好');
  // FTS 覆盖：rebuild 后 trigram 短语可检索（'验证场景' ≥3 字短语——trigram 索引两行皆含该连续序列）
  const integ = (() => { try { db.prepare("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')").run(); return 'ok'; } catch (e) { return 'fail: ' + e.message.slice(0, 60); } })();
  assert.equal(integ, 'ok', `FTS integrity-check 通过（rebuild 收敛）`);
  const hit2 = db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH '\"验证场景\"'").get().n;
  assert.ok(hit2 >= 2, `FTS 可检索（命中 ${hit2}）`);
}, { timeout: 60_000 });
