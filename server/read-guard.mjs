// III-B 外审最小收口令 FIX-3：统一读侧权威阻断 SQL——Server（memory-server）/ Viewer（viewer）/ Dream（dream）
// 共用的单一事实源。语义与 evidence-foundation.effectiveRevoked（JS 单一判定源）同向：
//   阻断记忆 = deps 悬空 ∪ deps identity ∈ {已撤销 | alias 上溯闭包命中撤销 | 闭包悬空 | 环 | 上溯入环 |
//              multi-origin | 自环}——fail-closed：无法确认来源安全即阻断。
// REACH_CTE：alias 上溯闭包（start 可达 node）；depth<32 硬上界保证环夹具下递归终止。
// 使用形态：
//   逐条判定（server）：SELECT 1 FROM (SELECT ? AS mid) t WHERE t.mid IN (${REACH_CTE} ${BLOCKED_MEMORY_IDS_SQL})
//   集合过滤（viewer/dream）：... AND <alias>.id NOT IN (${REACH_CTE} ${BLOCKED_MEMORY_IDS_SQL})
export const REACH_CTE = `WITH RECURSIVE reach(start, node, depth) AS (
  SELECT alias_identity, origin_identity, 1 FROM evidence_alias
  UNION ALL
  SELECT r.start, ea.origin_identity, r.depth + 1 FROM reach r JOIN evidence_alias ea ON ea.alias_identity = r.node
  WHERE r.depth < 32
)`;

export const BLOCKED_MEMORY_IDS_SQL = `
  SELECT d.memory_id AS id FROM memory_evidence_deps d
    LEFT JOIN evidence de ON de.identity = d.evidence_identity
    WHERE de.identity IS NULL
  UNION
  SELECT d2.memory_id AS id FROM memory_evidence_deps d2
  WHERE d2.evidence_identity IN (
    SELECT identity FROM evidence WHERE revoked = 1
    UNION SELECT r.start FROM reach r JOIN evidence re ON re.identity = r.node WHERE re.revoked = 1
    UNION SELECT r2.start FROM reach r2 LEFT JOIN evidence re2 ON re2.identity = r2.node WHERE re2.identity IS NULL
    UNION SELECT r3.start FROM reach r3 WHERE r3.start = r3.node
    UNION SELECT r4.start FROM reach r4 WHERE r4.node IN (SELECT r5.start FROM reach r5 WHERE r5.start = r5.node)
    UNION SELECT ea.alias_identity FROM evidence_alias ea GROUP BY ea.alias_identity HAVING COUNT(*) > 1
    UNION SELECT ea2.alias_identity FROM evidence_alias ea2 WHERE ea2.alias_identity = ea2.origin_identity
  )`;
