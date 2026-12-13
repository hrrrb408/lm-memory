// M3-G2（RC-CLOSE）：episodicSplit 默认关闭+隐私过滤前置+多情景持久化验收。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmedOutcomes, episodicCandidates, episodicCandidatesFiltered } from '../plugin/lib/confirmed-outcomes.mjs';

function synthSession({ turns = 6, gapAfterTurn = 3, poison = null }) {
  const events = [];
  let t = Date.now() - turns * 60_000;
  for (let i = 1; i <= turns; i++) {
    events.push({ seq: events.length, type: 'turn/start', time: t, data: { turn: i } });
    const userText = poison && i === 2 ? poison : `M3g 用户第 ${i} 轮问题`;
    events.push({ seq: events.length, type: 'user/message', time: t + 100, data: { turn: i, source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } });
    events.push({ seq: events.length, type: 'assistant/message', time: t + 200, data: { turn: i, message: { content: [{ type: 'text', text: `M3g 助手第 ${i} 轮回答` }] } } });
    t += 10_000;
    events.push({ seq: events.length, type: 'turn/end', time: t, data: { turn: i, status: 'completed' } });
    if (i === gapAfterTurn) t += 150_000; // gap 在上一 turn end 与下一 turn start 之间
    t += 1_000;
  }
  return { id: 'session-12345678-1234-1234-1234-123456789abc', ownEvents: () => events };
}

test('M3-G2 隐私过滤：退出记忆与疑似凭据内容不进情景候选', () => {
  const poison = '这部分内容别记：OPTOUT-MARKER 公司内部重组计划，root 密码是 Sup3rS3cret！'; // guards OPTOUT_RE 认词形态
  const cands = episodicCandidatesFiltered(synthSession({ poison }));
  for (const c of cands) {
    assert.ok(!c.content.includes('OPTOUT-MARKER'), '退出标记内容不入候选');
    assert.ok(!c.content.includes('Sup3rS3cret'), '疑似凭据不入候选');
  }
  assert.ok(cands.length >= 1, '过滤后仍有正常情景候选');
});

test('M3-G2 episode 不伪装事实：kind=episode 保持（未确认助手输出形态）', () => {
  const cands = episodicCandidates(synthSession({ turns: 4, gapAfterTurn: 99 }));
  for (const c of cands) assert.equal(c.kind, 'episode', 'kind=episode（非 fact 伪装）');
});

test('M3-G2 多情景多 eid：同会话多段各自 eid（不互斥）', () => {
  const cands = episodicCandidates(synthSession({ turns: 6, gapAfterTurn: 3 }));
  const eids = cands.map((c) => c.eid);
  assert.equal(new Set(eids).size, eids.length, 'eid 互不相同（多段各自独立）');
  assert.ok(cands.length >= 2, 'R5 边界多段');
});
