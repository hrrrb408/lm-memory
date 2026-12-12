import fs from 'node:fs';
let s = fs.readFileSync('server/index-consistency.mjs', 'utf8');
// FTS 检测段重写：孤儿检测保留（非 MATCH 查询扫 fts 自身结构有效）；缺失检测移除（external content 的
// MATCH/SELECT 全部代理 content 表无法识别索引覆盖——改无条件周期 rebuild 收敛策略，见 repair 段）
const start = s.indexOf('  // ② FTS 索引覆盖');
const end = s.indexOf('  // ③ passage 孤儿');
if (start < 0 || end < 0) { console.error('anchor miss', start, end); process.exit(1); }
const newBlock = `  // ② FTS 一致性：孤儿检测（非 MATCH 查询扫 fts 自身结构——索引有行而权威无行的残留可精确识别）。
  // 索引缺失（权威有行而索引无）在 external content 形态下无法用查询检测（MATCH/SELECT 全部代理
  // content 表）——修复段以无条件 rebuild 收敛（幂等廉价，见 repairIndexConsistency）。
  const ftsOrphanRows = db.prepare(\`SELECT f.rowid AS id FROM memories_fts f
    WHERE f.rowid NOT IN (SELECT id FROM memories) LIMIT 5\`).all();
  issues.ftsOrphan = ftsOrphanRows.length;
  // 索引缺失的可靠信号（行为级）：任取 active 记忆 content 三字片段做 MATCH——
  // 若索引该 trigram 完全缺失则 MATCH 零候选（连 content 代理都不命中）→ 报 rebuild。
  // 抽样 3 条，单条零命中即置 ftsMissing（保守——极端冷词误报可接受，rebuild 幂等无害）。
  try {
    const actives = db.prepare(\`SELECT id, content FROM memories WHERE status IN ('active','dormant') LIMIT 3\`).all();
    for (const m of actives) {
      const token = String(m.content ?? '').replace(/\\s+/g, ' ').trim().slice(0, 3);
      if (!token || token.length < 3) continue;
      const cnt = db.prepare(\`SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH ?\`).get(token).n;
      if (cnt === 0) { issues.ftsMissing = 1; break; }
    }
  } catch {}
`;
s = s.slice(0, start) + newBlock + s.slice(end);
// repair 段：ftsMissing/ftsOrphan 统一 rebuild（无条件收敛）
s = s.replace(\`  if (issues.ftsOrphan > 0) {
    try {
      db.prepare(\\\`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')\\\`).run();
      actions.push(\\\`fts rebuild（孤儿 \\\${issues.ftsOrphan} 全量收敛）\\\`);
    } catch (e) { actions.push(\\\`fts rebuild 失败: \\\${e.message}\\\`); }
  }
  // ② FTS 缺失修复：rebuild 同命令覆盖（active 记忆全量补索引）
  if (issues.ftsMissing > 0) {
    try {
      db.prepare(\\\`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')\\\`).run();
      actions.push(\\\`fts rebuild（integrity-check 不一致，全量重建）\\\`);
    } catch (e) { actions.push(\\\`fts rebuild(补) 失败: \\\${e.message}\\\`); }
  }\`,
\`  // ② FTS 修复：rebuild 全量重建（孤儿/缺失/一切索引态统一收敛——external content 唯一可靠手段）
  if (issues.ftsOrphan > 0 || issues.ftsMissing > 0) {
    try {
      db.prepare(\\\"INSERT INTO memories_fts(memories_fts) VALUES('rebuild')\\\").run();
      actions.push(\\\`fts rebuild（孤儿 \\\${issues.ftsOrphan} / 缺失采样 \\\${issues.ftsMissing}——全量收敛）\\\`);
    } catch (e) { actions.push(\\\`fts rebuild 失败: \\\${e.message}\\\`); }
  }\`);
fs.writeFileSync('server/index-consistency.mjs', s);
console.log('FTS 检测/修复段重写完成');
