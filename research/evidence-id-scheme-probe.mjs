// MC-1B.1 隔离研究夹具：稳定 Evidence ID 方案性质验证（A-F 六项）——纯设计验证，不修改生产实现。
// 模拟「MC-1B.1 改造后协议」的数据流：插件采集端携带消息身份（seq+原文哈希）→ 全链传递 → Evidence ID。
// Evidence ID = sha256(sessionId ‖ event.seq ‖ 原文内容哈希)——不依赖任务 revision。
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const evidenceIdOf = (sessionId, ev) => sha(`${sessionId}\u0000${ev.seq}\u0000${sha(ev.content)}`); // E-1：身份三锚（会话/事件序/原文哈希）

// 模拟宿主事件流（append-only，seq 单调）
const HOST_EVENTS = [
  { seq: 1, content: '我在Windows上装好了新显卡驱动' },
  { seq: 2, content: '项目K的截止日期改到下周五' },
  { seq: 3, content: '我喜欢用深色主题写代码' },
  { seq: 4, content: '我在Windows上装好了新显卡驱动' }, // 独立新消息，文本与 seq1 相同（C 验证目标）
  { seq: 5, content: '旧显卡驱动的事就别再提了' }, // 用户表达遗忘诉求的会话内容（模拟）
];

// 模拟「插件改造后」提取：全量消息携带身份（agent-5 缺口①③修复形态——截断前算哈希）
const extractWithIdentity = (sessionEvents) => sessionEvents.map((ev) => ({ seq: ev.seq, content: ev.content, contentHash: sha(ev.content) }));

// 模拟提炼任务：r1 = 消息 1-3（旧 revision），r2 = 消息 1-5（新 revision 完整累积快照）
const jobR1 = { rev: 'r1', texts: extractWithIdentity(HOST_EVENTS.slice(0, 3)) };
const jobR2 = { rev: 'r2', texts: extractWithIdentity(HOST_EVENTS.slice(0, 5)) };

// helper 改造后：候选 evidence 引用 Evidence ID（而非 message_index 位置引用）
const candidateFrom = (job, kind, content, usedSeqs) => ({
  eid: sha(`${job.rev}|${kind}|${content}`), // Candidate eid（现状形态——消费幂等键）
  evidenceRefs: usedSeqs.map((seq) => { const t = job.texts.find((x) => x.seq === seq); return { evidenceId: evidenceIdOf('sess-A', t), contentHash: t.contentHash }; }),
});

// A：同一原始消息跨 revision 重新提炼，Evidence ID 不变
{
  const ev1 = jobR1.texts.find((t) => t.seq === 2);
  const ev2 = jobR2.texts.find((t) => t.seq === 2);
  const id1 = evidenceIdOf('sess-A', ev1), id2 = evidenceIdOf('sess-A', ev2);
  assert.equal(id1, id2, 'A：跨 revision Evidence ID 漂移');
  console.log(`A ✓ 同消息跨 revision Evidence ID 不变（${id1.slice(0, 12)}）`);
}
// B：同一来源不同文本转述，仍继承原始来源（转述产物的 evidenceRefs 指向原始消息 Evidence ID）
{
  const c1 = candidateFrom(jobR1, 'fact', '显卡驱动装好了（转述变体甲）', [1]);
  const c2 = candidateFrom(jobR2, 'fact', '驱动安装完成（转述变体乙）', [1]); // r2 转述引用同原始消息
  assert.equal(c1.evidenceRefs[0].evidenceId, c2.evidenceRefs[0].evidenceId, 'B：转述变体 Evidence 引用漂移');
  console.log(`B ✓ 同来源不同文本转述继承原始来源 Evidence（${c2.evidenceRefs[0].evidenceId.slice(0, 12)}）`);
}
// C：独立新消息即使文本相同，也不混淆来源身份
{
  const idSeq1 = evidenceIdOf('sess-A', jobR2.texts.find((t) => t.seq === 1));
  const idSeq4 = evidenceIdOf('sess-A', jobR2.texts.find((t) => t.seq === 4)); // 文本相同，seq 不同
  assert.notEqual(idSeq1, idSeq4, 'C：文本相同的不同消息 Evidence ID 碰撞');
  console.log(`C ✓ 独立新消息（同文本不同 seq）Evidence ID 不同（${idSeq1.slice(0, 8)} ≠ ${idSeq4.slice(0, 8)}）`);
}
// D：混合旧撤销证据与新合法证据的任务——旧证据撤销后，引用它的候选不复活旧实质（Evidence 级撤销传播）
{
  // r2 任务（混合）：候选甲引用 seq1（后被撤销），候选乙引用 seq3（合法）
  const revokedEvidence = evidenceIdOf('sess-A', jobR2.texts.find((t) => t.seq === 1));
  const revocations = new Set([revokedEvidence]); // 用户 forget 后按 Evidence 引用撤销（MC-1B.1 语义）
  const candA = candidateFrom(jobR2, 'fact', '候选甲：引用已撤证据', [1]);
  const candB = candidateFrom(jobR2, 'fact', '候选乙：引用合法证据', [3]);
  const publishable = (cand) => !cand.evidenceRefs.some((r) => revocations.has(r.evidenceId));
  assert.equal(publishable(candA), false, 'D：引用已撤 Evidence 的候选仍可发布（旧实质复活）');
  assert.equal(publishable(candB), true, 'D：合法证据候选被误拒');
  console.log('D ✓ 混合任务按 Evidence 引用精确分解：已撤候选拒、合法候选过');
}
// E：迟到提交事务内复检 Evidence 撤销状态（IB-8 同构——提交边界双检查）
{
  // 候选在撤销登记前已进入提交管道：事务内复检 evidence 撤销集合 → 命中即拒
  const revokedEvidence = evidenceIdOf('sess-A', jobR2.texts.find((t) => t.seq === 1));
  const lateCommit = (cand, revokedSet) => cand.evidenceRefs.some((r) => revokedSet.has(r.evidenceId)) ? { ok: false, reason: 'evidence_revoked' } : { ok: true };
  const r = lateCommit(candidateFrom(jobR2, 'fact', '迟到候选', [1]), new Set([revokedEvidence]));
  assert.equal(r.ok, false, 'E：迟到提交未复检 Evidence 撤销');
  console.log('E ✓ 迟到提交事务内 Evidence 级复检拒绝（IB-8 同构）');
}
// F：来源无法确认（无 seq/无身份的 legacy 行）——明确边界，不虚构可信身份
{
  const legacyRow = { content: '存量无身份行', noIdentity: true };
  const tryEvidenceId = (row) => row.noIdentity ? null : evidenceIdOf('sess-A', row);
  assert.equal(tryEvidenceId(legacyRow), null, 'F：无身份行被虚构 Evidence ID');
  console.log('F ✓ 来源无法确认 → Evidence ID=null（能力边界：存量 provenance 不可迁移，agent-5 缺口⑤）');
}
console.log('=== A-F 六项全部通过：E-1 方案性质成立 ===');
