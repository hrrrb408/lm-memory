// MC-2（Phase 1.5）：派生索引一致性核查与修复器——memories 权威表 vs 派生索引
//（memories_fts / passage_vectors / edges / memories.emb）的孤儿、缺失、悬空检测与收敛。
// 权威分离：memories 行是唯一权威；派生索引全部可由权威重建（rebuildEdges / FTS rebuild / 重嵌入）。
// 只读检测（check）与修复（repair）分离；修复动作全部幂等（重建/删除孤儿），不触碰 memories 行内容。
// 失效记忆（invalidated=1）的残迹清理归 III-C 消费器——本模块只报「孤儿」（权威行已不存在的索引残留），
// 不重复清失效记忆残迹（边界：III-C 消费器覆盖失效清理，MC-2 覆盖结构一致性）。
export function checkIndexConsistency(db) {
  const issues = { ftsOrphan: 0, passageOrphan: 0, edgesOrphan: 0, embRowsNull: 0 };
  // ① FTS 孤儿/缺失检测：fts5vocab 虚表（'row' 形态列出真实有索引内容的 rowid——
  // ② FTS 一致性：孤儿检测（非 MATCH 查询扫 fts 自身结构——索引有行而权威无行的残留可精确识别）。
  // 索引缺失（权威有行而索引无）在 external content 形态下无法用查询检测（MATCH/SELECT 全部代理
  // content 表）——修复段以无条件 rebuild 收敛（幂等廉价，每轮维护执行）。
  const ftsOrphanRows = db.prepare(`SELECT f.rowid AS id FROM memories_fts f
    WHERE f.rowid NOT IN (SELECT id FROM memories) LIMIT 5`).all();
  issues.ftsOrphan = ftsOrphanRows.length;
  // ③ passage 孤儿：passage_vectors 的 memory_id 在 memories 已不存在
  issues.passageOrphan = db.prepare(`SELECT count(*) n FROM passage_vectors p
    LEFT JOIN memories m ON m.id = p.memory_id WHERE m.id IS NULL`).get().n;
  // ④ edges 孤儿：src/dst 任一端在 memories 已不存在
  issues.edgesOrphan = db.prepare(`SELECT count(*) n FROM edges e
    LEFT JOIN memories ms ON ms.id = e.src LEFT JOIN memories md ON md.id = e.dst
    WHERE ms.id IS NULL OR md.id IS NULL`).get().n;
  // ⑤ emb 缺失计数（active 且 emb 为空——重嵌入 backfill 的既有职责，只报数）
  issues.embRowsNull = db.prepare(`SELECT count(*) n FROM memories WHERE status='active' AND emb IS NULL`).get().n;
  return issues;
}

export function repairIndexConsistency(db, issues) {
  const actions = [];
  // FTS 修复：无条件 rebuild 全量重建（external content 形态下唯一可靠的索引收敛手段——
  // 幂等、本地库行数有限成本可控；孤儿/缺失/漂移全部一次收敛。每轮维护执行）。
  try {
    db.prepare(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`).run();
    if (issues.ftsOrphan > 0 || issues.ftsMissing > 0) actions.push(`fts rebuild（孤儿 ${issues.ftsOrphan} 收敛）`);
    else actions.push('fts rebuild（周期维护）');
  } catch (e) { actions.push(`fts rebuild 失败: ${e.message}`); }
  // ③ passage 孤儿修复：删除权威行不存在的向量
  if (issues.passageOrphan > 0) {
    db.prepare(`DELETE FROM passage_vectors WHERE memory_id IN (SELECT p.memory_id FROM passage_vectors p
      LEFT JOIN memories m ON m.id = p.memory_id WHERE m.id IS NULL)`).run();
    actions.push(`passage 孤儿清理 ${issues.passageOrphan}`);
  }
  // ④ edges 孤儿修复：删除任一端悬空的边（全量重建兜底在 rebuildEdgesSafe——此处只删孤儿最小干预）
  if (issues.edgesOrphan > 0) {
    db.prepare(`DELETE FROM edges WHERE src IN (SELECT e.src FROM edges e
      LEFT JOIN memories m ON m.id = e.src WHERE m.id IS NULL)
      OR dst IN (SELECT e.dst FROM edges e
      LEFT JOIN memories m ON m.id = e.dst WHERE m.id IS NULL)`).run();
    actions.push(`edges 孤儿清理 ${issues.edgesOrphan}`);
  }
  return actions;
}

export function checkAndRepairIndexConsistency(db) {
  const before = checkIndexConsistency(db);
  const actions = repairIndexConsistency(db, before);
  const after = checkIndexConsistency(db);
  return { before, actions, after };
}
