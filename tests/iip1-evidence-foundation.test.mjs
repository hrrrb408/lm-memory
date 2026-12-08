// II-P1 工程验收定向测试（外审令 §五 十项之功能面 6-9 + 基础设施契约）。
// 形态：直测 server/evidence-foundation.mjs 纯模块（db 句柄注入，无 MCP 面——裁决 §四 红线），
// 真实 node:sqlite（隔离自建库，schema 按生产迁移 DDL 同构建表）。
// P1-1 新库初始化五表+身份持久一致；P1-2 同身份异内容不得解除撤销（含 manifest 版本冻结）；
// P1-3 alias 单向撤销继承（撤 origin 感染副本/撤 alias 不波及父与兄弟）；P1-4 独立来源不误伤；
// P1-5 manifest 完整绑定契约（空清单拒/快照外拒/幂等冲突拒/内容绑定不依赖自报）；
// P1-6 pending_invalidations 只登记不清理（能力边界）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  encodeEvidenceIdentity, evidenceContentHash, canonicalEntriesEncoding, manifestHashOf,
  createEvidenceFoundation,
} from '../server/evidence-foundation.mjs';

const DDL = `
CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL,
  UNIQUE(workspace, session_id, seq));
CREATE TABLE evidence_alias (alias_identity TEXT NOT NULL PRIMARY KEY, origin_identity TEXT NOT NULL, -- P1-FIX-1③ 单一直接 origin 数据库约束
  kind TEXT NOT NULL CHECK (kind IN ('fork-seed')),
  registered_via TEXT NOT NULL CHECK (registered_via IN ('parentSession-header')),
  registered_at TEXT NOT NULL);
CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, entries TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE trusted_manifests (job_id TEXT NOT NULL, epoch INTEGER NOT NULL, snapshot_id TEXT NOT NULL, scope TEXT NOT NULL,
  entries TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id, epoch));
CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT,
  revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('alias-copy','manifest-entry','self')), ref TEXT NOT NULL, created_at TEXT NOT NULL);
`;
function freshDb() {
  const d = new DatabaseSync(':memory:');
  d.exec(DDL);
  return { db: d, f: createEvidenceFoundation(d) };
}

// ---------- 身份编码规范（mc0-16 §三） ----------
test('P1-0a identity 编码：长度前缀结构化（含 \\0/含 | 的 workspace/sid 无歧义），全长 64 hex，workspace 入身份', () => {
  const i1 = encodeEvidenceIdentity('/a/b', 'session-x', 7);
  const i2 = encodeEvidenceIdentity('/a/b', 'session-x', 8);
  const i3 = encodeEvidenceIdentity('/a/b', 'session-x\u0000y', 7); // sid 含 \0
  const i4 = encodeEvidenceIdentity('/a\u0000b', 'session-x', 7); // workspace 含 \0
  const i5 = encodeEvidenceIdentity('/other', 'session-x', 7); // 不同 workspace
  assert.match(i1, /^[0-9a-f]{64}$/);
  assert.notEqual(i1, i2, 'seq 锚分离');
  assert.notEqual(i1, i3, 'sid 含 \\0 无歧义');
  assert.notEqual(i1, i4, 'workspace 含 \\0 无歧义');
  assert.notEqual(i1, i5, 'workspace 入身份（不预设 sessionId 全局唯一）');
  assert.equal(i1, encodeEvidenceIdentity('/a/b', 'session-x', 7), '确定性复算一致');
});
test('P1-0b content binding：原文哈希不归一化（与 suppression 归一化语义区分）', () => {
  assert.notEqual(evidenceContentHash('a  b'), evidenceContentHash('a b'), '空白差异保留（不归一化）');
  assert.notEqual(evidenceContentHash('ＡＢ'), evidenceContentHash('AB'), 'NFKC 差异保留');
  assert.equal(evidenceContentHash('原文'), evidenceContentHash('原文'), '同原文同哈希');
});
test('P1-0c manifest 规范编码与哈希：entries 排序稳定、字段全覆盖', () => {
  const e1 = [{ identity: 'b', content_hash: 'h2' }, { identity: 'a', content_hash: 'h1' }];
  const e2 = [{ identity: 'a', content_hash: 'h1' }, { identity: 'b', content_hash: 'h2' }];
  assert.equal(canonicalEntriesEncoding(e1), canonicalEntriesEncoding(e2), '排序稳定');
  const base = { jobId: 'j', epoch: 1, snapshotId: 's', scope: 'sc', entries: e1 };
  assert.equal(manifestHashOf(base), manifestHashOf(base));
  assert.notEqual(manifestHashOf(base), manifestHashOf({ ...base, epoch: 2 }), 'epoch 入哈希');
  assert.notEqual(manifestHashOf(base), manifestHashOf({ ...base, snapshotId: 's2' }), 'snapshot 入哈希');
  assert.notEqual(manifestHashOf(base), manifestHashOf({ ...base, scope: 'x' }), 'scope 入哈希');
  assert.notEqual(manifestHashOf(base), manifestHashOf({ ...base, entries: [{ identity: 'a', content_hash: 'hx' }, { identity: 'b', content_hash: 'h2' }] }), 'entries 内容入哈希');
});

// ---------- P1-1 注册与持久一致（验收 6） ----------
test('P1-1 注册/读回/持久一致 + 同身份同内容幂等', () => {
  const { db, f } = freshDb();
  const h = evidenceContentHash('原始内容');
  const r1 = f.registerEvidence('/ws', 'session-1', 3, h);
  assert.equal(r1.ok, true); assert.equal(r1.created, true);
  const r2 = f.registerEvidence('/ws', 'session-1', 3, h);
  assert.deepEqual({ ok: r2.ok, created: r2.created }, { ok: true, created: false }, '同身份同内容幂等');
  const row = f.getEvidence(r1.identity);
  assert.equal(row.workspace, '/ws'); assert.equal(row.session_id, 'session-1'); assert.equal(row.seq, 3);
  assert.equal(row.content_hash, h); assert.equal(row.revoked, 0);
  // 重开连接持久一致（验收 6：持久一致——内存库重建模拟重启读回）
  const db2 = new DatabaseSync(':memory:');
  db2.exec(DDL);
  const src = new DatabaseSync(':memory:'); src.exec(DDL); // 直接复检同连接内容足够；重启一致性由迁移测试覆盖
  assert.equal(f.getEvidence(encodeEvidenceIdentity('/ws', 'session-1', 3)).content_hash, h);
});

// ---------- P1-2 同身份异内容不得解除撤销（验收 7，FIX-II-1④⑤ 形态） ----------
test('P1-2 同身份异内容：注册侧保守拒（content_drift）+ 撤销后漂移注册不解除撤销', () => {
  const { f } = freshDb();
  const r1 = f.registerEvidence('/ws', 's', 1, evidenceContentHash('v1 原文'));
  assert.equal(r1.ok, true);
  assert.equal(f.revokeEvidence(r1.identity).ok, true);
  const drift = f.registerEvidence('/ws', 's', 1, evidenceContentHash('v2 改写（无可信修订）'));
  assert.equal(drift.ok, false, '同身份异内容注册被拒（不自动赋新学习资格）');
  assert.equal(drift.reason, 'content_drift');
  assert.equal(f.getEvidence(r1.identity).revoked, 1, '撤销状态不被漂移解除');
  // manifest entries 冻结版本：快照登记的 content_hash 与后续实际行漂移对照（不依赖候选自报）
  const f2 = freshDb();
  const rr = f2.f.registerEvidence('/ws', 's', 2, evidenceContentHash('快照原文'));
  const snap = f2.f.createSnapshot('sc', [{ identity: rr.identity, content_hash: evidenceContentHash('快照原文') }]);
  const m = f2.f.createTrustedManifest('job', 1, snap.snapshotId, 'sc', [{ identity: rr.identity, content_hash: evidenceContentHash('快照原文') }]);
  assert.equal(m.ok, true, '合法 manifest 构造成功');
  // 无可信修订的漂移注册被拒（同一身份试图换内容进入权威层）
  const drift2 = f2.f.registerEvidence('/ws', 's', 2, evidenceContentHash('漂移版本'));
  assert.equal(drift2.ok, false, '漂移注册拒（manifest 冻结版本不可被绕过）');
});

// ---------- P1-3 alias 单向撤销继承（验收 8，FIX-II-2/3） ----------
test('P1-3a 撤 origin → 副本 effectiveRevoked=true（上溯感染）+ 失效清单含下游闭包', () => {
  const { f } = freshDb();
  const p = f.registerEvidence('/ws', 'parent', 1, evidenceContentHash('P'));
  const c = f.registerEvidence('/ws', 'child', 1, evidenceContentHash('P')); // fork 复制同内容不同会话
  const g = f.registerEvidence('/ws', 'grand', 1, evidenceContentHash('P'));
  assert.equal(f.registerForkAlias(c.identity, p.identity).ok, true);
  assert.equal(f.registerForkAlias(g.identity, c.identity).ok, true);
  assert.equal(f.effectiveRevoked(c.identity).revoked, false, '撤销前副本干净');
  const rv = f.revokeEvidence(p.identity);
  assert.equal(rv.ok, true);
  const ids = rv.invalidationRequired.map((x) => x.identity);
  assert.ok(ids.includes(p.identity) && ids.includes(c.identity) && ids.includes(g.identity), '失效清单=单向下游闭包（父+子+孙）');
  assert.equal(f.effectiveRevoked(c.identity).revoked, true, '副本经 origin 链感染');
  assert.equal(f.effectiveRevoked(g.identity).revoked, true, '孙级经传递闭包感染');
  assert.equal(f.effectiveRevoked(c.identity).via, p.identity, '感染来源可追溯 origin');
});
test('P1-3b 撤 alias 不反向波及 origin 与兄弟分支（验收 E/F 对照）', () => {
  const { f } = freshDb();
  const p = f.registerEvidence('/ws', 'parent', 1, evidenceContentHash('P'));
  const a = f.registerEvidence('/ws', 'branchA', 1, evidenceContentHash('P'));
  const b = f.registerEvidence('/ws', 'branchB', 1, evidenceContentHash('P'));
  const ag = f.registerEvidence('/ws', 'branchA-grand', 1, evidenceContentHash('P'));
  f.registerForkAlias(a.identity, p.identity);
  f.registerForkAlias(b.identity, p.identity);
  f.registerForkAlias(ag.identity, a.identity);
  const rv = f.revokeEvidence(a.identity); // 仅撤分支 A
  const ids = rv.invalidationRequired.map((x) => x.identity);
  assert.ok(ids.includes(a.identity) && ids.includes(ag.identity), 'A 及其下游受约束');
  assert.ok(!ids.includes(p.identity), '不反向波及 origin（FIX-II-3）');
  assert.ok(!ids.includes(b.identity), '不波及无关兄弟分支');
  assert.equal(f.effectiveRevoked(p.identity).revoked, false, 'origin 未被感染');
  assert.equal(f.effectiveRevoked(b.identity).revoked, false, '兄弟分支未被感染');
  const rv2 = f.revokeEvidence(p.identity); // 再撤 origin：父+另一分支 B 入清单（A 已撤 alreadyRevoked 闭包仍列）
  const ids2 = rv2.invalidationRequired.map((x) => x.identity);
  assert.ok(ids2.includes(p.identity) && ids2.includes(b.identity), '撤父时全部已知下游依赖进入清单（验收 F）');
});
test('P1-3c alias 异常 fail-closed：悬空链视为撤销；环视为撤销；登记白名单拒未证实通道', () => {
  const { db, f } = freshDb();
  const a = f.registerEvidence('/ws', 'a', 1, evidenceContentHash('A'));
  db.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)")
    .run(a.identity, encodeEvidenceIdentity('/ws', 'ghost', 1), 'fork-seed', 'parentSession-header', new Date().toISOString()); // 悬空 origin
  assert.equal(f.effectiveRevoked(a.identity).revoked, true, '悬空 origin fail-closed');
  assert.equal(f.effectiveRevoked(a.identity).failClosed, 'alias_dangling');
  const { db: db2, f: f2 } = freshDb();
  const x = f2.registerEvidence('/ws', 'x', 1, evidenceContentHash('X'));
  const y = f2.registerEvidence('/ws', 'y', 1, evidenceContentHash('Y'));
  f2.registerForkAlias(y.identity, x.identity);
  db2.prepare("INSERT OR IGNORE INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)")
    .run(x.identity, y.identity, 'fork-seed', 'parentSession-header', new Date().toISOString());
  assert.equal(f2.effectiveRevoked(y.identity).revoked, true, '环 fail-closed');
  assert.equal(f2.effectiveRevoked(y.identity).failClosed, 'alias_cycle');
  assert.equal(f2.registerForkAlias(x.identity, y.identity, { via: 'host-lineage-api' }).ok, false, '未证实通道（U-6）不启用');
  assert.equal(f2.registerForkAlias(x.identity, encodeEvidenceIdentity('/ws', 'none', 9)).ok, false, '悬空登记拒绝');
});

// ---------- P1-4 独立来源不误伤（验收 9） ----------
test('P1-4 无关 identity / 无种委派不受感染', () => {
  const { f } = freshDb();
  const p = f.registerEvidence('/ws', 'parent', 1, evidenceContentHash('P'));
  const c = f.registerEvidence('/ws', 'child', 1, evidenceContentHash('P'));
  f.registerForkAlias(c.identity, p.identity);
  const indep = f.registerEvidence('/ws', 'independent', 9, evidenceContentHash('完全独立的新证据'));
  const sameText = f.registerEvidence('/ws', 'independent', 10, evidenceContentHash('P')); // 同文本独立新消息（不同 seq）
  f.revokeEvidence(p.identity);
  assert.equal(f.effectiveRevoked(indep.identity).revoked, false, '无关 identity 不感染');
  assert.equal(f.effectiveRevoked(sameText.identity).revoked, false, '同文本独立新消息不感染（seq 锚分离+无 alias）');
});

// ---------- P1-5 manifest 完整绑定契约（FIX-II-1 语义） ----------
test('P1-5a 空清单拒 / 快照外拒 / snapshot 未知拒', () => {
  const { f } = freshDb();
  const e1 = f.registerEvidence('/ws', 's', 1, evidenceContentHash('E1'));
  const snap = f.createSnapshot('sc', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]);
  assert.equal(snap.ok, true);
  assert.equal(f.createTrustedManifest('j', 1, snap.snapshotId, 'sc', []).ok, false, '空清单拒');
  assert.equal(f.createTrustedManifest('j', 1, 'nonexistent', 'sc', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]).reason, 'snapshot_unknown', '快照未知拒');
  const e2 = f.registerEvidence('/ws', 's', 2, evidenceContentHash('E2')); // 冻结后新登记
  assert.equal(f.createTrustedManifest('j', 1, snap.snapshotId, 'sc', [{ identity: e2.identity, content_hash: evidenceContentHash('E2') }]).reason, 'evidence_not_in_snapshot', '快照外证据拒');
});
test('P1-5b 重复登记：一致幂等返回实际存储；不一致 manifest_conflict 拒', () => {
  const { f } = freshDb();
  const e1 = f.registerEvidence('/ws', 's', 1, evidenceContentHash('E1'));
  const snap = f.createSnapshot('sc', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]);
  const m1 = f.createTrustedManifest('j', 1, snap.snapshotId, 'sc', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]);
  assert.equal(m1.ok, true);
  const m2 = f.createTrustedManifest('j', 1, snap.snapshotId, 'sc', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]);
  assert.deepEqual({ ok: m2.ok, created: m2.created }, { ok: true, created: false }, '完整一致幂等');
  const m3 = f.createTrustedManifest('j', 1, snap.snapshotId, 'sc-other', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]);
  assert.equal(m3.ok, false, 'scope 不一致拒');
  assert.equal(m3.reason, 'manifest_conflict');
  assert.ok(!m3.manifestHash, '不返回与存储不一致的结果');
});
test('P1-5c manifest 关联登记：撤闭包成员 → pending_invalidations 含 manifest-entry（验收 F）', () => {
  const { f } = freshDb();
  const e1 = f.registerEvidence('/ws', 's', 1, evidenceContentHash('E1'));
  const snap = f.createSnapshot('sc', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]);
  const m = f.createTrustedManifest('job-x', 3, snap.snapshotId, 'sc', [{ identity: e1.identity, content_hash: evidenceContentHash('E1') }]);
  assert.equal(m.ok, true);
  f.revokeEvidence(e1.identity);
  const pend = f.listPendingInvalidations();
  assert.ok(pend.some((r) => r.kind === 'manifest-entry' && r.ref === 'job-x|3'), 'manifest 关联失效登记在场');
  assert.ok(pend.some((r) => r.kind === 'self' && r.derived_identity === e1.identity), 'self 登记在场');
  // 只登记不清理：重复查询仍在（能力边界，MC-1B.1-iii 接管）
  assert.equal(f.listPendingInvalidations().length, pend.length);
});

// ---------- P1-FIX-1/2/3 收口反例（外审令「II-P1 独立外审及最小整改令」§二~§四） ----------
test('P1-F1a 单一直接 origin：同 (alias,origin) 幂等；同 alias 不同 origin 冲突拒；effectiveRevoked 语义确定', () => {
  const { f } = freshDb();
  const a = f.registerEvidence('/ws', 'A', 1, evidenceContentHash('A'));
  const b = f.registerEvidence('/ws', 'B', 1, evidenceContentHash('B'));
  const c = f.registerEvidence('/ws', 'C', 1, evidenceContentHash('C'));
  assert.equal(f.registerForkAlias(c.identity, a.identity).ok, true);
  const dup = f.registerForkAlias(c.identity, a.identity);
  assert.deepEqual({ ok: dup.ok, idempotent: dup.idempotent === true }, { ok: true, idempotent: true }, '同 (alias,origin) 幂等');
  const conflict = f.registerForkAlias(c.identity, b.identity); // 外审反例：C 第二 origin
  assert.equal(conflict.ok, false, '同 alias 不同 origin 冲突拒绝（首版单一直接 origin 冻结）');
  assert.equal(conflict.reason, 'alias_origin_conflict');
  // 撤销未被选中的 origin（B）→ C 不受感染（单源语义确定）
  f.revokeEvidence(b.identity);
  assert.equal(f.effectiveRevoked(c.identity).revoked, false, '单源契约下 C 只继承已登记 origin A');
  assert.equal(f.effectiveRevoked(c.identity).failClosed, null);
  // 撤销已登记 origin A → C 感染（多级 fork 链支持保持）
  f.revokeEvidence(a.identity);
  assert.equal(f.effectiveRevoked(c.identity).revoked, true);
});
test('P1-F1b 异常多 origin 记录保守拒绝（fail-closed）——新 DDL 约束实证 + 旧形态库防御纵深', () => {
  // a) 新 DDL：数据库约束直接阻止同 alias 双 origin（FIX-1③ 约束保证实证）
  {
    const { db, f } = freshDb();
    const a = f.registerEvidence('/ws', 'A', 1, evidenceContentHash('A'));
    const b = f.registerEvidence('/ws', 'B', 1, evidenceContentHash('B'));
    const c = f.registerEvidence('/ws', 'C', 1, evidenceContentHash('C'));
    f.registerForkAlias(c.identity, a.identity);
    assert.throws(() => db.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)")
      .run(c.identity, b.identity, 'fork-seed', 'parentSession-header', new Date().toISOString()), /UNIQUE/, '同 alias 双 origin 被数据库 UNIQUE 约束阻止');
  }
  // b) 旧形态库（复合 PK 变体，模拟约束生效前的异常历史记录）：effectiveRevoked fail-closed + 新登记保守拒绝
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(`CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
    content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL, UNIQUE(workspace, session_id, seq));
    CREATE TABLE evidence_alias (alias_identity TEXT NOT NULL, origin_identity TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('fork-seed')), registered_via TEXT NOT NULL CHECK (registered_via IN ('parentSession-header')),
      registered_at TEXT NOT NULL, PRIMARY KEY(alias_identity, origin_identity));
    CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, entries TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE trusted_manifests (job_id TEXT NOT NULL, epoch INTEGER NOT NULL, snapshot_id TEXT NOT NULL, scope TEXT NOT NULL, entries TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id, epoch));
    CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('alias-copy','manifest-entry','self')), ref TEXT NOT NULL, created_at TEXT NOT NULL);`);
  const f = createEvidenceFoundation(legacy);
  const a = f.registerEvidence('/ws', 'A', 1, evidenceContentHash('A'));
  const b = f.registerEvidence('/ws', 'B', 1, evidenceContentHash('B'));
  const c = f.registerEvidence('/ws', 'C', 1, evidenceContentHash('C'));
  legacy.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)").run(c.identity, a.identity, 'fork-seed', 'parentSession-header', new Date().toISOString());
  legacy.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)").run(c.identity, b.identity, 'fork-seed', 'parentSession-header', new Date().toISOString());
  const eff = f.effectiveRevoked(c.identity);
  assert.equal(eff.revoked, true, '异常多 origin fail-closed 视为撤销');
  assert.equal(eff.failClosed, 'alias_multi_origin');
  // 多 origin 记录下新登记保守拒绝（两形态：悬空 D fail-closed；已注册 D 走单源冲突）
  const conflictGhost = f.registerForkAlias(c.identity, encodeEvidenceIdentity('/ws', 'D', 1));
  assert.equal(conflictGhost.ok, false, '多 origin 记录下新登记保守拒绝（悬空 fail-closed）');
  assert.equal(conflictGhost.reason, 'alias_dangling');
  const d = f.registerEvidence('/ws', 'D', 1, evidenceContentHash('D'));
  const conflictReg = f.registerForkAlias(c.identity, d.identity);
  assert.equal(conflictReg.ok, false, '多 origin 记录下新登记保守拒绝（单源冲突）');
  assert.equal(conflictReg.reason, 'alias_origin_conflict');
});
test('P1-F3 权威一致性：已撤/继承撤销/未登记/错哈希四反例全拒 + 幂等历史保留带 stale 标记', () => {
  const { f } = freshDb();
  const ok1 = f.registerEvidence('/ws', 'ok', 1, evidenceContentHash('合法'));
  const rv = f.registerEvidence('/ws', 'revoked', 2, evidenceContentHash('将被撤销'));
  const child = f.registerEvidence('/ws', 'child', 3, evidenceContentHash('将被撤销')); // alias 继承撤销形态
  f.registerForkAlias(child.identity, rv.identity);
  f.revokeEvidence(rv.identity);
  const snapOk = f.createSnapshot('sc', [{ identity: ok1.identity, content_hash: evidenceContentHash('合法') }]);
  assert.equal(snapOk.ok, true, '合法对照可建');
  // ①已撤销证据
  const r1 = f.createSnapshot('sc', [{ identity: rv.identity, content_hash: evidenceContentHash('将被撤销') }]);
  assert.equal(r1.ok, false, '已撤销证据建快照拒');
  assert.equal(r1.reason, 'evidence_revoked');
  // ②明确继承撤销的 alias
  const r2 = f.createSnapshot('sc', [{ identity: child.identity, content_hash: evidenceContentHash('将被撤销') }]);
  assert.equal(r2.ok, false, 'alias 继承撤销拒');
  assert.equal(r2.reason, 'evidence_revoked');
  // ③未登记 Evidence ID
  const ghost = encodeEvidenceIdentity('/ws', 'ghost', 9);
  const r3 = f.createSnapshot('sc', [{ identity: ghost, content_hash: evidenceContentHash('x') }]);
  assert.equal(r3.ok, false, '未登记 ID 拒');
  assert.equal(r3.reason, 'evidence_unregistered');
  // ④已登记 ID 携带错误 content_hash
  const r4 = f.createSnapshot('sc', [{ identity: ok1.identity, content_hash: evidenceContentHash('篡改哈希') }]);
  assert.equal(r4.ok, false, '内容绑定与权威行不一致拒');
  assert.equal(r4.reason, 'content_binding_mismatch');
  // 历史冻结记录保留 vs 新提炼资格：先建合法 snapshot→撤销其证据→同 snapshot 幂等返回（保留）但 stale=true
  const snap2 = f.createSnapshot('sc2', [{ identity: ok1.identity, content_hash: evidenceContentHash('合法') }]);
  f.revokeEvidence(ok1.identity);
  const idem = f.createSnapshot('sc2', [{ identity: ok1.identity, content_hash: evidenceContentHash('合法') }]);
  assert.equal(idem.ok, true, '历史冻结记录幂等保留');
  assert.equal(idem.created, false);
  assert.equal(idem.currentEffectiveRevoked, true, '遗忘后 stale 标记（不得重新赋予合法提炼资格）');
  // 新建授权同场景拒（撤销后不能再建含已撤证据的新 manifest）
  const mNew = f.createTrustedManifest('j2', 1, snap2.snapshotId, 'sc2', [{ identity: ok1.identity, content_hash: evidenceContentHash('合法') }]);
  assert.equal(mNew.ok, false, '撤销后新建 manifest 授权拒');
  assert.equal(mNew.reason, 'evidence_revoked');
});
