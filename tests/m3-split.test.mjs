// M3：B2v 事件分割管线——宿主信号边界→降噪→装条（episode 条目形态）行为级验收。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitEpisodes, packTurns } from '../server/episodic-split.mjs';
import { detectBoundaries } from '../server/episodic-rules.mjs';

/** 合成宿主事件流：n 个 turn，第 k turn 后注入 R5 时间空档信号（边界锚） */
function synthEvents({ turns = 6, gapAfterTurn = 3 }) {
  const events = [];
  let seq = 0;
  const mk = (type, data, time) => events.push({ seq: seq++, type, time, data }); // Durable Event 形态：time 在顶层
  let t = Date.now() - turns * 60_000;
  for (let i = 1; i <= turns; i++) {
    mk('turn/start', { turn: i }, t);
    mk('user/message', { turn: i, source: { kind: 'user' }, content: [{ type: 'text', text: `用户第 ${i} 轮问题（测试分割）` }] });
    mk('assistant/message', { turn: i, message: { content: [{ type: 'text', text: `助手第 ${i} 轮回答，包含事实 F${i}。` }] } });
    t += 10_000;
    mk('turn/end', { turn: i, status: 'completed' }, t);
    if (i === gapAfterTurn) t += 150_000; // R5 高置信时间空档（≥120s）——注入于上一 turn end 与下一 turn start 之间
  }
  return events;
}

test('M3-1 B2v 主入口：R5 边界切分 episode 段+条目形态（tags sessionId,turns）', () => {
  const entries = splitEpisodes(synthEvents({ turns: 6, gapAfterTurn: 3 }), { sessionId: 'sess-m3' });
  assert.ok(entries.length >= 2, `R5 空档边界切出 ≥2 段（实际 ${entries.length}）`);
  for (const e of entries) {
    assert.ok(e.text.startsWith('【turn '), `条目含 turns 头（${e.text.slice(0, 16)}）`);
    assert.match(e.tags, /session:sess-m3,turns:\d+-\d+/, `tags 形态（${e.tags}）`);
    assert.ok(e.text.length <= 2000, '条目 ≤2000 字符');
  }
  const allTurns = entries.flatMap((e) => e.turns).sort((a, b) => a - b);
  assert.deepEqual(allTurns, [1, 2, 3, 4, 5, 6], '每 turn 归属唯一条目（全覆盖不重不漏）');
  assert.ok(entries.some((e) => e.text.includes('F1')), '第一段含早期事实');
  assert.ok(entries.some((e) => e.text.includes('F6')), '末段含后期事实');
});

test('M3-2 无信号形态：无边界提案时整会话单段（不虚构边界）', () => {
  const events = synthEvents({ turns: 4, gapAfterTurn: 99 }); // 不注入任何边界信号
  const entries = splitEpisodes(events, { sessionId: 'sess-m3b' });
  assert.equal(entries.length, 1, `无信号 → 单段（不虚构边界，实际 ${entries.length}）`);
  assert.deepEqual(entries[0].turns, [1, 2, 3, 4], '单段全覆盖');
});

test('M3-3 sessionId 强制：缺 sessionId 抛错（tags 锚必填）', () => {
  assert.throws(() => splitEpisodes(synthEvents({ turns: 2 }), {}), /sessionId required/, '缺 sessionId 抛错');
});
