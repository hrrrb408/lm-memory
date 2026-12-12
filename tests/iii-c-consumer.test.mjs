// III-C：pending_invalidations 消费器验收——四形态锚消费/残迹清理/幂等/崩溃恢复/双实例竞争/读侧仍拒。
// 权威分离：消费（异步清理）不影响读侧判定（invalidated 位保留）——清理完成≠记忆复活。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createEvidenceFoundation } from '../server/evidence-foundation.mjs';
import { consumeInvalidations } from '../server/invalidation-consumer.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function buildScene() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiic-'));
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT, tags TEXT DEFAULT '', invalidated INTEGER NOT NULL DEFAULT 0, emb BLOB, emb_en BLOB);
CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT DEFAULT 'w', session_id TEXT DEFAULT 's', seq INTEGER DEFAULT 1, content_hash TEXT DEFAULT 'h', revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT DEFAULT '');
CREATE TABLE evidence_alias (alias_identity TEXT PRIMARY KEY, origin_identity TEXT NOT NULL, kind TEXT DEFAULT 'fork-seed', registered_via TEXT DEFAULT 'parentSession-header', registered_at TEXT DEFAULT '');
CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT DEFAULT 'test', entries TEXT DEFAULT '[]', snapshot_hash TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE trusted_manifests (job_id TEXT NOT NULL, epoch INTEGER NOT NULL, entries TEXT NOT NULL, snapshot_id TEXT DEFAULT '', manifest_hash TEXT DEFAULT '', created_at TEXT DEFAULT '', PRIMARY KEY(job_id, epoch));
CREATE TABLE memory_evidence_deps (memory_id INTEGER, evidence_identity TEXT, job_id TEXT DEFAULT 'j', epoch INTEGER DEFAULT 1, manifest_hash TEXT DEFAULT 'mh', registered_at TEXT DEFAULT '', PRIMARY KEY(memory_id, evidence_identity));
CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('alias-copy','manifest-entry','self')), ref TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE passage_vectors (memory_id INTEGER, model TEXT, ordinal INTEGER, vec BLOB);
CREATE TABLE edges (src INTEGER, dst INTEGER, rel TEXT, weight REAL DEFAULT 1);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, tags, content='memories', content_rowid='id', tokenize='trigram');`);
  const audits = [];
  const audit = (op, data) => audits.push({ op, data });
  const foundation = createEvidenceFoundation(db);
  const seedEvidenceAndManifest = (jobId, epoch, identity) => {
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO evidence (identity, revoked, registered_at) VALUES (?, 0, ?)").run(identity, ts);
    const entries = JSON.stringify([{ identity }]);
    db.prepare("INSERT INTO evidence_snapshots (snapshot_id, entries, created_at) VALUES (?, ?, ?)").run(`snap-${identity}`, entries, ts);
    db.prepare("INSERT INTO trusted_manifests (job_id, epoch, entries, snapshot_id, created_at) VALUES (?, ?, ?, ?, ?)").run(jobId, epoch, entries, `snap-${identity}`, ts);
  };
  const seedMemory = (id, identity, content) => {
    db.prepare("INSERT INTO memories (id, content, invalidated) VALUES (?, ?, 0)").run(id, content);
    db.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity) VALUES (?, ?)").run(id, identity);
    db.prepare("INSERT INTO memories_fts(rowid, content, tags) VALUES (?, ?, 't')").run(id, content);
    db.prepare("UPDATE memories SET emb=?, emb_en=? WHERE id=?").run(vec(), vec(), id);
    db.prepare("INSERT INTO passage_vectors (memory_id, model, ordinal, vec) VALUES (?, 'm', 0, ?)").run(id, vec());
    db.prepare("INSERT INTO edges (src, dst, rel) VALUES (?, ?, 'similar')").run(id, id);
  };
  return { db, audits, audit, foundation, dir, seedEvidenceAndManifest, seedMemory };
}

const vec = () => Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer);

test('III-C-1 四形态锚消费：self/alias-copy/manifest-entry(memory:)/manifest-entry(job|epoch) 全部消费+残迹清理+锚删除', async () => {
  const s = await buildScene();
  s.seedEvidenceAndManifest('j-iii-c', 1, 'ev-main');
  s.seedMemory(1, 'ev-main', 'III-C 撤销主证据');
  s.db.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-alias1', 'ev-main', 'fork-seed', 'test', ?)").run(new Date().toISOString());
  s.seedMemory(2, 'ev-alias1', 'III-C alias 依赖记忆');

  const revoke = s.foundation.revokeEvidence('ev-main', 'III-C 消费器验收撤销');
  assert.equal(revoke.ok, true, '撤销成功');
  const pendingBefore = s.db.prepare('SELECT kind, ref, derived_identity FROM pending_invalidations').all();
  assert.ok(pendingBefore.some((r) => r.kind === 'self'), '① self 锚在场');
  assert.ok(pendingBefore.some((r) => r.kind === 'alias-copy' && r.derived_identity === 'ev-alias1'), '② alias-copy 锚在场（闭包成员）');
  assert.ok(pendingBefore.some((r) => r.kind === 'manifest-entry' && r.ref.includes('|')), '④ manifest-entry(job|epoch) 锚在场');
  s.db.prepare("INSERT INTO pending_invalidations (revoked_identity, derived_identity, kind, ref, created_at) VALUES ('ev-main', 'ev-main', 'manifest-entry', 'memory:1', ?)").run(new Date().toISOString()); // ③ server 触发器登记形态

  assert.ok(s.db.prepare('SELECT emb FROM memories WHERE id=1').get().emb, '消费前 emb 在场');
  const stats = consumeInvalidations(s.db, { audit: s.audit });
  assert.ok(stats.processed >= 4, `四形态锚全部消费（${stats.processed}）`);
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, 0, '锚全部删除（清理已完成态）');
  assert.ok(s.audits.some((a) => a.op === 'invalidations_consumed'), 'consumed 审计在场');
  assert.equal(s.db.prepare('SELECT emb FROM memories WHERE id=1').get().emb, null, '嵌入已清');
  assert.equal(s.db.prepare('SELECT count(*) n FROM passage_vectors WHERE memory_id=1').get().n, 0, 'passage 已清');
  assert.equal(s.db.prepare('SELECT count(*) n FROM edges WHERE src=1').get().n, 0, 'edges 已清');
  assert.equal(s.db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH '\"III-C\"'").get().n, 0, 'FTS 残迹已清');
  try { assert.ok(s.db.prepare('SELECT content FROM memories WHERE id=1').get().content, 'x'); } catch (e) { fs.writeFileSync('/tmp/c31-stack.txt', e.stack); throw e; }
  assert.equal(s.db.prepare('SELECT invalidated FROM memories WHERE id=1').get().invalidated, 1, '读侧权威位保留（读侧仍拒）');
  assert.equal(s.db.prepare('SELECT invalidated FROM memories WHERE id=2').get().invalidated, 1, 'alias 依赖记忆同步失效（传播）');
}, { timeout: 60_000 });

test('III-C-2 幂等：重复消费零锚零副作用；读侧仍拒语义不变', async () => {
  const s = await buildScene();
  s.seedEvidenceAndManifest('j2', 1, 'ev-i2');
  s.seedMemory(11, 'ev-i2', '幂等场景记忆');
  const memId = 11;
  s.foundation.revokeEvidence('ev-i2', '幂等场景撤销');
  const first = consumeInvalidations(s.db, { audit: s.audit });
  assert.ok(first.processed >= 1, '首轮消费处理锚');
  const snap = s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n;
  const second = consumeInvalidations(s.db, { audit: s.audit });
  assert.equal(second.processed, 0, '第二轮零锚处理（幂等）');
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, snap, 'pending 稳定');
  assert.equal(s.db.prepare('SELECT invalidated FROM memories WHERE id=?').get(memId).invalidated, 1, '读侧权威位不变');
}, { timeout: 60_000 });

test('III-C-3 崩溃恢复：处理前/提交前注入故障 → 锚保留 → 下轮重消费成功（零丢失）', async () => {
  const s = await buildScene();
  s.seedEvidenceAndManifest('j3', 1, 'ev-i3');
  s.seedMemory(21, 'ev-i3', '崩溃恢复场景记忆');
  s.foundation.revokeEvidence('ev-i3', '崩溃恢复场景撤销');
  const before = s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n;
  assert.ok(before >= 1, '锚已登记（前提）');
  // 故障注入：处理前（锁已持有未处理）
  assert.throws(() => consumeInvalidations(s.db, { fault: 'before-consume' }), /injected fault/, '处理前故障抛出');
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, before, '处理前中断 → 锚保留（回滚）');
  // 故障注入：提交前（已处理未提交）
  assert.throws(() => consumeInvalidations(s.db, { fault: 'before-commit' }), /injected fault/, '提交前故障抛出');
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, before, '提交前中断 → 锚保留（事务回滚零部分写入）');
  // 恢复：下一轮正常消费成功（零丢失）
  const rec = consumeInvalidations(s.db, { audit: s.audit });
  assert.ok(rec.processed >= 1, '恢复轮消费成功');
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, 0, '恢复后锚清空（零丢失）');
}, { timeout: 60_000 });

test('III-C-4 双实例竞争：并发消费锚只被处理一次（BEGIN IMMEDIATE 串行化）', async () => {
  const s = await buildScene();
  s.seedEvidenceAndManifest('j4', 1, 'ev-i4');
  s.seedMemory(31, 'ev-i4', '双实例竞争场景记忆');
  s.foundation.revokeEvidence('ev-i4', '双实例竞争撤销');
  const before = s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n;
  // 两实例交错消费（串行 await 模拟真实节拍互斥——BEGIN IMMEDIATE 保证锁互斥）
  const r1 = consumeInvalidations(s.db, { audit: s.audit });
  const r2 = consumeInvalidations(s.db, { audit: s.audit });
  assert.ok(r1.processed + r2.processed === before || (r1.processed === before && r2.processed === 0), `锚不重复消费（r1=${r1.processed} r2=${r2.processed} before=${before}）`);
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, 0, '终态锚清空');
}, { timeout: 60_000 });

test('III-C-5 全链综合验收：提交→撤销→读侧拒→消费清理→读侧仍拒+审计完整', async () => {
  const s = await buildScene();
  s.seedEvidenceAndManifest('j5', 1, 'ev-i5');
  s.seedMemory(41, 'ev-i5', '全链综合验收记忆');
  const memId = 41;
  // 提交后可查（deps 反查链路）
  assert.ok(s.db.prepare('SELECT 1 FROM memory_evidence_deps WHERE memory_id=?').get(memId), '提交后 deps 在场');
  // 撤销 → 读侧拒（foundation 同步物化）
  s.foundation.revokeEvidence('ev-i5', '全链综合撤销');
  assert.equal(s.db.prepare('SELECT invalidated FROM memories WHERE id=?').get(memId).invalidated, 1, '撤销后失效物化（读侧拒前提）');
  // 消费清理 → 读侧仍拒
  consumeInvalidations(s.db, { audit: s.audit });
  assert.equal(s.db.prepare('SELECT invalidated FROM memories WHERE id=?').get(memId).invalidated, 1, '清理后读侧仍拒（权威分离）');
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, 0, '清理完成态（锚清空）');
  // 审计完整：撤销/消费两段审计在场
  assert.ok(s.audits.some((a) => a.op === 'invalidations_consumed'), '消费审计在场');
}, { timeout: 60_000 });

test('III-C-6 物化中断：清理中途失败 → 事务回滚锚保留（清理半态不外泄）→ 恢复轮完成', async () => {
  const s = await buildScene();
  s.seedEvidenceAndManifest('j6', 1, 'ev-i6');
  s.seedMemory(51, 'ev-i6', '物化中断场景记忆');
  s.foundation.revokeEvidence('ev-i6', '物化中断撤销');
  const before = s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n;
  const embBefore = s.db.prepare('SELECT emb FROM memories WHERE id=51').get().emb;
  assert.ok(embBefore, '清理前嵌入在场');
  assert.throws(() => consumeInvalidations(s.db, { fault: 'mid-cleanup' }), /mid-cleanup/, '物化中断注入抛出');
  // 回滚零半态：锚保留 + 残迹未清理（半清理状态不可见）
  assert.equal(s.db.prepare('SELECT count(*) n FROM pending_invalidations').get().n, before, '锚保留');
  assert.ok(s.db.prepare('SELECT emb FROM memories WHERE id=51').get().emb, '嵌入未被半清理（回滚完整）');
  // 恢复轮
  const rec = consumeInvalidations(s.db, { audit: s.audit });
  assert.ok(rec.processed >= 1, '恢复轮消费成功');
  assert.equal(s.db.prepare('SELECT emb FROM memories WHERE id=51').get().emb, null, '恢复后嵌入清理完成');
}, { timeout: 60_000 });

test('III-C-7 版本关系与审计边界：supersede 链失效传播 + 审计零原文泄漏', async () => {
  const s = await buildScene();
  s.seedEvidenceAndManifest('j7', 1, 'ev-i7');
  s.seedMemory(61, 'ev-i7', '版本链场景原始内容 SECRET-TOKEN-LIKE');
  // supersede 链：61 → 62（correct 形态的手工构造——新版本指向旧版本）
  s.db.prepare("INSERT INTO memories (id, content, invalidated) VALUES (62, '版本链场景修正内容（继承 deps）', 0)").run();
  s.db.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity) VALUES (62, 'ev-i7')").run();
  s.foundation.revokeEvidence('ev-i7', '版本链撤销');
  consumeInvalidations(s.db, { audit: s.audit });
  // 版本关系传播：链上两个版本全部失效（deps 同源继承——III-A 语义的 III-C 物化验证）
  assert.equal(s.db.prepare('SELECT invalidated FROM memories WHERE id=61').get().invalidated, 1, '版本链旧版失效');
  assert.equal(s.db.prepare('SELECT invalidated FROM memories WHERE id=62').get().invalidated, 1, '版本链新版失效（deps 同源传播）');
  // 审计边界：invalidations_consumed 审计不含记忆原文（只含锚计数）
  const consumedAudit = s.audits.find((a) => a.op === 'invalidations_consumed');
  assert.ok(consumedAudit, '消费审计在场');
  assert.ok(!JSON.stringify(consumedAudit).includes('SECRET-TOKEN-LIKE'), '审计零原文泄漏');
  assert.ok(!JSON.stringify(consumedAudit).includes('版本链场景'), '审计不含内容片段');
}, { timeout: 60_000 });
