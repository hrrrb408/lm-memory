// POC-04 Pilot：多证据聚合层（实验组 A）——edges 一跳传播+多源聚合排序。
// 预算硬约束：候选数 K/展开深度=1/单来源权重上限=1——与基线 B 完全一致，唯一变量=聚合层。
// 五类防线：①关联解释性（每条聚合结果携带关联路径证据）；②superseded 权威（读侧 CTE 前置）；③内容指纹去重；
// ④单 evidence_identity 权重上限；⑤blocked 集前置（调用方传入——读侧权威契约）。
export function aggregateRank(baseHits, { edges, memoriesById, K = 5, maxDegree = 8 } = {}) {
  // baseHits: [{ id, score, evidenceIdentity }]——基线词法命中（已按分数排序）
  const base = baseHits.slice(0, K); // 同预算：Top-K 与基线完全一致
  const baseIds = new Set(base.map((h) => h.id));
  // 一跳传播：base 命中的邻接（weight 阈值 ≥0.5；度上限防爆炸；排除已在 base 的）
  const agg = [];
  const pathBy = new Map();
  for (const h of base) {
    const es = (edges ?? []).filter((e) => (e.src === h.id || e.dst === h.id) && (e.weight ?? 1) >= 0.5).slice(0, maxDegree);
    for (const e of es) {
      const other = e.src === h.id ? e.dst : e.src;
      if (baseIds.has(other) || agg.some((a) => a.id === other)) continue;
      const m = memoriesById?.get?.(other) ?? memoriesById?.[other];
      if (!m || m.status !== 'active' || m.invalidated === 1) continue; // 防线⑤：失效/撤销态不参与联想
      if (m.superseded) continue; // 防线②：superseded 权威（旧不盖新）
      const hopScore = (h.score * (e.weight ?? 1)) * 0.5; // 一跳衰减 0.5（聚合层唯一变量）
      agg.push({ id: other, score: hopScore, via: h.id, rel: e.rel ?? 'related', path: `${h.id} -[${e.rel ?? 'related'}]-> ${other}` }); // 防线①：关联路径证据
    }
  }
  agg.sort((a, b) => b.score - a.score);
  const topAgg = agg.slice(0, Math.max(0, K - base.length)); // 同预算：聚合填充不超 K 总量
  // 防线④：单 evidence_identity 权重上限（聚合组每 identity 只计一次）
  const seenIdentity = new Set(base.map((h) => h.evidenceIdentity).filter(Boolean));
  const finalAgg = [];
  for (const a of topAgg) {
    const eid = memoriesById?.get?.(a.id)?.evidenceIdentity ?? memoriesById?.[a.id]?.evidenceIdentity ?? `m:${a.id}`;
    if (seenIdentity.has(eid)) continue;
    seenIdentity.add(eid);
    finalAgg.push(a);
  }
  // 聚合组排在 base 之后（base 是词法直接命中——保序）
  return { hits: [...base, ...finalAgg], aggCount: finalAgg.length };
}
