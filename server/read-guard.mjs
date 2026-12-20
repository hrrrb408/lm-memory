// III-B 任务 2：统一读侧权威阻断 SQL——Server/Viewer/Dream/插件注入共用单一事实源（自包含，无外部 WITH 依赖）。
// 判定语义（与 evidence-foundation.effectiveRevoked JS 单一判定源对齐，差分测试锚定 tests/iii-b-recursion-boundary.test.mjs）：
//   阻断 identity = 「已撤销反向传播闭包 down（origin→alias 递归至不动点，无深度截断——深链无漏判）」
//                  ∪ 悬空反向传播 dangling ∪ multi-origin ∪ 自环 ∪ 环成员 ∪ 上溯入环（reach 环检测，depth<128 上界——G3：33 层环实锤 32 不够）。
//   fail-closed：无法确认来源安全即阻断；合法独立来源（不在任何异常/撤销闭包内）不误伤。
//   历史注记：旧版正向 reach 闭包（depth<32）对 >32 层深链漏判（差分测试实锤），v2 换反向传播语义修正。
// 使用形态：... AND <alias>.id NOT IN (${BLOCKED_MEMORY_IDS_SQL})
export const BLOCKED_MEMORY_IDS_SQL = `
  WITH RECURSIVE reach(start, node, depth) AS (
    SELECT alias_identity, origin_identity, 1 FROM evidence_alias
    UNION ALL
    SELECT r.start, ea.origin_identity, r.depth + 1 FROM reach r JOIN evidence_alias ea ON ea.alias_identity = r.node
    WHERE r.depth < 128
  ),
  down(i) AS (
    SELECT identity FROM evidence WHERE revoked = 1
    UNION
    SELECT ea.alias_identity FROM evidence_alias ea JOIN down ON ea.origin_identity = down.i
  ),
  dangling(i) AS (
    SELECT ea.alias_identity FROM evidence_alias ea LEFT JOIN evidence oe ON oe.identity = ea.origin_identity WHERE oe.identity IS NULL
    UNION
    SELECT ea2.alias_identity FROM evidence_alias ea2 JOIN dangling ON ea2.origin_identity = dangling.i
  ),
  blocked(i) AS (
    SELECT i FROM down
    UNION SELECT i FROM dangling
    UNION SELECT ea.alias_identity FROM evidence_alias ea GROUP BY ea.alias_identity HAVING COUNT(*) > 1
    UNION SELECT ea2.alias_identity FROM evidence_alias ea2 WHERE ea2.alias_identity = ea2.origin_identity
    UNION SELECT r.start FROM reach r WHERE r.start = r.node
    UNION SELECT r4.start FROM reach r4 WHERE r4.node IN (SELECT r5.start FROM reach r5 WHERE r5.start = r5.node)
    UNION SELECT r6.start FROM reach r6 WHERE r6.depth >= 128
  )
  SELECT d.memory_id AS id FROM memory_evidence_deps d
  WHERE d.evidence_identity IN (SELECT i FROM blocked)
     OR d.evidence_identity NOT IN (SELECT identity FROM evidence)
  UNION
  SELECT d2.memory_id AS id FROM memory_evidence_deps d2
  LEFT JOIN evidence de ON de.identity = d2.evidence_identity
  WHERE de.identity IS NULL`;

// identity 级阻断集合（差分测试与 identity 粒度使用）
export const BLOCKED_IDENTITY_IDS_SQL = `
  WITH RECURSIVE reach(start, node, depth) AS (
    SELECT alias_identity, origin_identity, 1 FROM evidence_alias
    UNION ALL
    SELECT r.start, ea.origin_identity, r.depth + 1 FROM reach r JOIN evidence_alias ea ON ea.alias_identity = r.node
    WHERE r.depth < 128
  ),
  down(i) AS (
    SELECT identity FROM evidence WHERE revoked = 1
    UNION
    SELECT ea.alias_identity FROM evidence_alias ea JOIN down ON ea.origin_identity = down.i
  ),
  dangling(i) AS (
    SELECT ea.alias_identity FROM evidence_alias ea LEFT JOIN evidence oe ON oe.identity = ea.origin_identity WHERE oe.identity IS NULL
    UNION
    SELECT ea2.alias_identity FROM evidence_alias ea2 JOIN dangling ON ea2.origin_identity = dangling.i
  ),
  blocked(i) AS (
    SELECT i FROM down
    UNION SELECT i FROM dangling
    UNION SELECT ea.alias_identity FROM evidence_alias ea GROUP BY ea.alias_identity HAVING COUNT(*) > 1
    UNION SELECT ea2.alias_identity FROM evidence_alias ea2 WHERE ea2.alias_identity = ea2.origin_identity
    UNION SELECT r.start FROM reach r WHERE r.start = r.node
    UNION SELECT r4.start FROM reach r4 WHERE r4.node IN (SELECT r5.start FROM reach r5 WHERE r5.start = r5.node)
    UNION SELECT r6.start FROM reach r6 WHERE r6.depth >= 128
  )
  SELECT i FROM blocked`;

// Read-only clients can open a 0.19 database before the server upgrades it.
// Never treat an incomplete authority schema as a legacy store.
export function visibleMemorySql(db) {
  const columns = db.prepare('PRAGMA table_info(memories)').all().map(c => c.name);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name));
  const version = tables.has('meta') ? db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value : null;
  if (version != null && !/^[1-7]$/.test(version)) throw new Error('Unsupported memory schema');
  const clauses = [];
  if (columns.includes('invalidated')) clauses.push('m.invalidated = 0');
  else if (Number(version) >= 5) throw new Error('Missing memory invalidation state');
  if (tables.has('memory_evidence_deps') || Number(version) >= 4)
    clauses.push('m.id NOT IN (' + BLOCKED_MEMORY_IDS_SQL + ')');
  return clauses.join(' AND ') || '1';
}
