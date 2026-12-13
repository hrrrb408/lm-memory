import fs from 'node:fs';
let s = fs.readFileSync('plugin/lib/index.js', 'utf8');
// blockedInjectionIds：无法确认语义显式化（ok=false = 查询异常，不可作为「无失效」放行依据）
s = s.replace(`function blockedInjectionIds(dir) {
  try {
    const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const ids = db.prepare(\`SELECT id AS v FROM memories WHERE invalidated = 1
      UNION
      SELECT id FROM memories WHERE id IN (\${BLOCKED_MEMORY_IDS_SQL})\`).all().map((r) => Number(r.v));
    db.close();
    return new Set(ids);
  } catch (e) {
    if (!/ENOENT|unable to open/.test(String(e.message))) { try { console.error(\`[lm-capture] refresh auth check failed: \${e.message}\`); } catch {} }
    return new Set();
  }
}`,
`function blockedInjectionIds(dir) {
  // G3（RC-CLOSE）：返回 { ids, ok }——ok=false 表示权威查询失败（无法确认失效状态）；
  // 调用方必须对 ok=false 全阻断（不注入任何变更），不得当作「无失效」放行。
  try {
    const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    const ids = db.prepare(\`SELECT id AS v FROM memories WHERE invalidated = 1
      UNION
      SELECT id FROM memories WHERE id IN (\${BLOCKED_MEMORY_IDS_SQL})\`).all().map((r) => Number(r.v));
    db.close();
    return { ids: new Set(ids), ok: true };
  } catch (e) {
    if (!/ENOENT|unable to open/.test(String(e.message))) { try { console.error(\`[lm-capture] refresh auth check failed: \${e.message}\`); } catch {} }
    return { ids: null, ok: false };
  }
}`);
// refreshHook：无法确认 → 全阻断
s = s.replace(`      const blocked = blockedInjectionIds(dir);
      const safe = blocked.size
        ? fresh.filter((c) => c.content == null || !(blocked.has(Number(c.old_id)) || blocked.has(Number(c.new_id ?? c.id))))
        : fresh;`,
`      const auth = blockedInjectionIds(dir);
      // G3：无法确认（ok=false）→ 全阻断安全降级（区分「确认无失效」与「无法确认」——不降级放行失效内容）
      if (!auth.ok) {
        log(`refresh blocked: auth check unavailable for ${String(sid).slice(0, 8)}… — injecting nothing (fail-closed)`);
        return decision;
      }
      const blocked = auth.ids;
      const safe = blocked.size
        ? fresh.filter((c) => c.content == null || !(blocked.has(Number(c.old_id)) || blocked.has(Number(c.new_id ?? c.id))))
        : fresh;`);
fs.writeFileSync('plugin/lib/index.js', s);
console.log('G3 无法确认全阻断完成');
