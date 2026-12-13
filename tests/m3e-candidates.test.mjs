// M3 收尾：episodicCandidates 候选卡验收——B2v 分割管线接入采集链（同通道同消费端去重）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmedOutcomes, episodicCandidates } from '../plugin/lib/confirmed-outcomes.mjs';

/** 合成 session（Durable Event 形态——time 顶层毫秒，ownEvents 返回事件流） */
function synthSession({ turns = 6, gapAfterTurn = 3 }) {
  const events = [];
  let t = Date.now() - turns * 60_000;
  for (let i = 1; i <= turns; i++) {
    events.push({ seq: events.length, type: 'turn/start', time: t, data: { turn: i } });
    events.push({ seq: events.length, type: 'user/message', time: t + 100, data: { turn: i, source: { kind: 'user' }, content: [{ type: 'text', text: `M3e 用户第 ${i} 轮问题` }] } });
    events.push({ seq: events.length, type: 'assistant/message', time: t + 200, data: { turn: i, message: { content: [{ type: 'text', text: `M3e 助手第 ${i} 轮回答，事实 F${i}。` }] } } });
    t += 10_000;
    events.push({ seq: events.length, type: 'turn/end', time: t, data: { turn: i, status: 'completed' } });
    if (i === gapAfterTurn) t += 150_000; // gap 在上一 turn end 与下一 turn start 之间
    t += 1_000;
  }
  return { id: 'session-12345678-1234-1234-1234-123456789abc', ownEvents: () => events };
}

test('M3e episodicCandidates：R5 边界切分 episode 候选卡（kind=episode/tags/turns 头）', () => {
  const session = synthSession({ turns: 6, gapAfterTurn: 3 });
  const cands = episodicCandidates(session);
  assert.ok(cands.length >= 2, `R5 边界切出 ≥2 候选卡（实际 ${cands.length}）`);
  for (const c of cands) {
    assert.equal(c.kind, 'episode', 'kind=episode');
    assert.match(c.eid ?? '', /^epi-[0-9a-f]{64}$/, 'eid 形态（epi-sha256）');
    assert.match(c.tags ?? '', /episode,session:session-1234.*turns:\d+-\d+/, `tags 形态（${c.tags}）`);
    assert.ok(c.evidence?.[0]?.text, 'evidence 锚在场');
    assert.ok(c.capturedAt, 'capturedAt 在场');
  }
  const allTurns = cands.flatMap((c) => (c.tags.match(/turns:(\d+)-(\d+)/) ?? []).slice(1).map(Number)).sort((a, b) => a - b);
  // 区间端点序列：R5 段边界在 turn 3/4 间 → [1-3][4-6] 两卡端点=[1,3,4,6]
  assert.deepEqual(allTurns, [1, 3, 4, 6], '区间端点（每 turn 唯一归属——段边界在 R5 空档处）');
  assert.equal(allTurns[0] === 1 && allTurns[allTurns.length - 1] === 6, true, '全覆盖 1-6 无遗漏');
});

test('M3e 幂等与空形态：重复调用同 eid（消费端去重兼容）/非 session id 拒绝', () => {
  const session = synthSession({ turns: 4, gapAfterTurn: 99 });
  const c1 = episodicCandidates(session);
  const c2 = episodicCandidates(session);
  assert.deepEqual(c1.map((c) => c.eid), c2.map((c) => c.eid), '重复调用同 eid（幂等）');
  assert.equal(episodicCandidates({ id: 'not-a-session' }).length, 0, '非 session id 拒绝');
  assert.equal(confirmedOutcomes({ id: 'not-a-session' }).length, 0, 'confirmedOutcomes 同样拒绝（并列形态）');
});
