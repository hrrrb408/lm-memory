// III-C：pending_invalidations 消费器——四形态锚消费 + 残迹物化清理 + 幂等/崩溃恢复/双实例竞争防护。
// 权威分离（冻结契约）：读侧权威 = invalidated 位 + read-guard 实时 CTE（同步即时）；
// 本消费器 = 异步清理（嵌入/向量/图谱/FTS 残迹物化）——**非即时安全权威**，清理完成不影响读侧判定。
// 幂等：残迹清理全部 IF EXISTS/置空形态，重复消费零副作用。
// 崩溃恢复：处理+删除锚在同一 IMMEDIATE 事务——中断即回滚，锚保留，下轮重消费。
// 双实例竞争：BEGIN IMMEDIATE 抢写锁，抢到才消费；未抢到本轮跳过（节拍下轮再试）。
import { BLOCKED_MEMORY_IDS_SQL } from "./read-guard.mjs";

// 四形态锚 → 目标记忆 id 集合
// ① self（ref='-'，derived_identity=被撤 evidence 自身）
// ② alias-copy（ref='-'，derived_identity=闭包 alias 成员）
// ③ manifest-entry + ref='memory:<id>'（server 撤销触发器登记——直接 deps 记忆）
// ④ manifest-entry + ref='<job_id>|<epoch>'（foundation manifest 关联登记——清单内闭包成员）
function resolveTargets(db, row) {
  const targets = new Set();
  if (row.kind === "manifest-entry" && row.ref.startsWith("memory:")) {
    const id = Number(row.ref.slice("memory:".length));
    if (Number.isInteger(id) && id > 0) targets.add(id);
    return targets;
  }
  if (row.kind === "manifest-entry" && row.ref.includes("|")) {
    const [jobId, epochStr] = row.ref.split("|");
    const epoch = Number(epochStr);
    const manifest = db.prepare("SELECT entries FROM trusted_manifests WHERE job_id=? AND epoch=?").get(jobId, epoch);
    let entries = [];
    try { entries = JSON.parse(manifest?.entries ?? "[]"); } catch {}
    const identities = entries.map((e) => e.identity).filter(Boolean);
    if (identities.length) {
      const params = identities.map(() => "?").join(",");
      for (const r of db.prepare(`SELECT DISTINCT memory_id AS id FROM memory_evidence_deps WHERE evidence_identity IN (${params})`).all(...identities)) targets.add(r.id);
    }
    return targets;
  }
  // self / alias-copy：derived_identity = 闭包成员 evidence 身份 → deps 反查派生记忆
  for (const r of db.prepare("SELECT DISTINCT memory_id AS id FROM memory_evidence_deps WHERE evidence_identity=?").all(row.derived_identity)) targets.add(r.id);
  return targets;
}

// 残迹物化清理（幂等）：嵌入向量置空、passage 向量删除、图谱边删除、FTS 索引行删除。
// 内容行保留（tombstone 供审计/追溯）——物理抹除归 MC-5 限定 Purge，不在 III-C。
// 读侧权威位（invalidated）保留不动——异步清理非即时安全权威（冻结契约）。
function materializeCleanup(db, memoryId) {
  const row = db.prepare("SELECT content FROM memories WHERE id=?").get(memoryId);
  if (!row) return; // 记忆行已被 hard 清理——无残迹可清（幂等）
  db.prepare("UPDATE memories SET invalidated=1 WHERE id=? AND invalidated=0").run(memoryId); // III-C 生命周期物化（幂等）：消费锚即完成「失效已物化→清理已完成」态迁移
  db.prepare("UPDATE memories SET emb=NULL, emb_en=NULL WHERE id=?").run(memoryId);
  try { db.prepare("DELETE FROM passage_vectors WHERE memory_id=?").run(memoryId); } catch {}
  try { db.prepare("DELETE FROM edges WHERE src=? OR dst=?").run(memoryId, memoryId); } catch {}
  try { // FTS5 external-content 行删除（需原始 content 值——从 memories 读）
    db.prepare("INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES ('delete', ?, ?, ?)").run(memoryId, row.content, "");
  } catch {}
}

export function consumeInvalidations(db, { audit, fault } = {}) {
  const stats = { processed: 0, anchors: 0, skipped: false };
  let begin = null;
  try { begin = db.prepare("BEGIN IMMEDIATE").run(); } catch { stats.skipped = true; return stats; } // 双实例竞争：抢不到写锁本轮跳过
  try {
    if (fault === "before-consume") throw new Error("injected fault before consume"); // 崩溃恢复测试注入点：锁已持有、未处理
    const rows = db.prepare("SELECT * FROM pending_invalidations ORDER BY id").all();
    for (const row of rows) {
      const targets = resolveTargets(db, row);
      if (fault === 'mid-cleanup' && targets.size && stats.anchors === 0) throw new Error('injected fault mid-cleanup'); // 崩溃恢复矩阵：物化中断注入点
      for (const mid of targets) materializeCleanup(db, mid);
      db.prepare("DELETE FROM pending_invalidations WHERE id=?").run(row.id);
      stats.anchors++;
    }
    if (fault === "before-commit") throw new Error("injected fault before commit"); // 崩溃恢复测试注入点：已处理、未提交
    if (stats.anchors) audit?.("invalidations_consumed", { anchors: stats.anchors });
    db.prepare("COMMIT").run();
    stats.processed = stats.anchors;
  } catch (e) {
    try { db.prepare("ROLLBACK").run(); } catch {}
    if (fault) throw e; // 注入故障向上抛（测试断言恢复语义）；真实运行静默留锚下轮重试
  } finally {
    try { db.prepare("COMMIT").run(); } catch {} // 无活动事务时容忍
  }
  return stats;
}
