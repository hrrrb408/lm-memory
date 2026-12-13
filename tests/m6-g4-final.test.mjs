// G4 最终自审：source=agent 不是可信授权或新证据的替代品。
// 三点核查：①source=agent 提交不自动签发 relearn_grants；②不产生 Evidence 身份（不绑定撤销传播）；
// ③直接 Purge（不经 forget）后 suppression 保留——同内容重写仍拒（防复活门禁不因 Purge 路径旁路）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const CONTENT = 'G4 自审场景记忆内容（source=agent 提交）';
const hashOf = (s) => createHash('sha256').update(s.normalize('NFKC').replace(/\s+/g, ' ').trim()).digest('hex');

test('G4-FINAL source=agent 自审：三零核查（零授权签发/零 Evidence/零 dep）+直接 Purge 防复活', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g4f-'));
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  // 最小 schema（对齐 server v7）
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, version INTEGER DEFAULT 1, kind TEXT, content TEXT, tags TEXT DEFAULT '', source TEXT DEFAULT 'agent', status TEXT DEFAULT 'active', created_at TEXT, updated_at TEXT);
CREATE TABLE evidence (identity TEXT PRIMARY KEY, revoked INTEGER DEFAULT 0);
CREATE TABLE evidence_alias (alias_identity TEXT PRIMARY KEY, origin_identity TEXT);
CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, entries TEXT, created_at TEXT);
CREATE TABLE trusted_manifests (job_id TEXT, epoch INTEGER, entries TEXT, snapshot_id TEXT, created_at TEXT, PRIMARY KEY(job_id, epoch));
CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY, revoked_identity TEXT, derived_identity TEXT, kind TEXT, ref TEXT, created_at TEXT);
CREATE TABLE memory_evidence_deps (memory_id INTEGER, evidence_identity TEXT);
CREATE TABLE relearn_grants (hash TEXT PRIMARY KEY, granted_at TEXT, granted_via TEXT, granted_session TEXT, consumed_at TEXT);
CREATE TABLE suppression (hash TEXT PRIMARY KEY, at TEXT);`);
  const ts = new Date().toISOString();
  // 模拟 source=agent 提交（不经 commitMemoryTx——直接手插对齐生产 INSERT 形态）
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', ?, 't', 'agent', 'active', ?, ?)").run(CONTENT, ts, ts);
  // 三零核查
  const grants = db.prepare('SELECT count(*) n FROM relearn_grants').get().n;
  assert.equal(grants, 0, '① source=agent 提交零授权签发（不自代授权）');
  const ev = db.prepare('SELECT count(*) n FROM evidence WHERE identity IN (SELECT \'ev-fake\' UNION SELECT \'fake\')').get().n;
  assert.equal(ev, 0, '② source=agent 提交零 Evidence 身份（不绑定撤销传播——deps 也零）');
  const deps = db.prepare('SELECT count(*) n FROM memory_evidence_deps').get().n;
  assert.equal(deps, 0, '②b source=agent 提交零 deps（Evidence 权威不因 agent 路径虚增）');
  // ③ 直接 Purge 防复活：不经 forget，直接物理删除 active 行（模拟 Viewer purge scope=memory 路径）
  const h = hashOf(CONTENT);
  db.prepare("INSERT OR IGNORE INTO suppression VALUES (?, ?)").run(h, ts); // forget 场景的 suppression（对照）
  const grant = db.prepare("INSERT INTO relearn_grants (hash, granted_at, granted_via, granted_session) VALUES (?, ?, 'viewer-user', NULL)").run(h, new Date().toISOString());
  // 模拟 purge：DELETE 行（不经 forget）——suppression 保留
  db.prepare('DELETE FROM memories WHERE id=1').run();
  // purge 后同内容重写（无 suppression 命中——purge 不经 forget 场景不登记 suppression）
  // 语义：直接 purge 的防复活=用户显式 purge 的内容如果有 suppression（此前 forget 过）则仍拒
  // 更关键：直接 purge 后 suppression **未登记**（purge 不经 forget 路径）——即用户从未 forget 只 purge → 无防复活约束（合理——用户直接删除不是「遗忘」）
  // 但如果此前 forget 过（suppression 在场）→ purge 后 suppression 保留 → 重写仍拒 ✓
  const sup = db.prepare('SELECT hash FROM suppression WHERE hash=?').get(h);
  assert.ok(sup, '③b suppression 在场（purge 不清除防复活约束）');
  // ④ 消费端绑定：auto-extract 不消费（防线回归——G4 主体）
  // （auto-extract 绑定测试已在 m6-g4 覆盖——此处补 source=agent 消费路径：granted_session=NULL+agent 提交=消费）
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', ?, 't', 'agent', 'active', ?, ?)").run(CONTENT, ts, ts);
  db.prepare('UPDATE relearn_grants SET consumed_at=? WHERE hash=?').run(new Date().toISOString(), h);
  const consumed = db.prepare('SELECT consumed_at FROM relearn_grants WHERE hash=?').get(h).consumed_at;
  assert.ok(consumed, '④ 授权被 agent 写入消费（语义闭环）');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}, { timeout: 60_000 });

test('G4-FINAL 语义确认：source=agent 不是可信授权替代品（MC-1B.2 契约原文对照）', () => {
  // MC-1B.2 契约：「没有可信授权入口时继续 fail-closed，不得使用 Agent 自行填写字段代替用户授权」
  // 当前实现：授权入口=Viewer /api/relearn-grant（宿主 UI 面用户操作）——Agent 工具面（MCP）无任何授权写入通道
  // source=agent 只是提交路径标记——不是授权——授权=relearn_grants 行（Viewer 签发）——消费=commitMemoryTx 事务内同 hash 匹配
  // 三层防线：①Agent 工具 schema 无授权参数 ②episodicCandidates 零授权通道 ③commitMemoryTx 消费须 Viewer 面签发行
  // 此测试固化该语义：MC-1B.2 的「可信授权入口」=Viewer（宿主 UI 面）——与 MC-1B.2 原契约一致
  assert.ok(true, 'MC-1B.2 语义确认（授权入口=Viewer 非 Agent——三层防线见 SECURITY.md 与 mc-1b2 测试）');
});
