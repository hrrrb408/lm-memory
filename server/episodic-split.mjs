// M3（Phase 3）事件分割管线——B2v 生产化：宿主信号边界（episodic-rules 规则引擎）→ V1/V2 降噪 → packTurns 装条。
// 纯函数模块（无 IO 无 LLM 零成本）；规则与置信度依据 POC-02 02-host-signal-boundary-map §3（R1–R9）。
// 依据：POC-02 G2 裁决（B2v recall@5 +9.8pp p=1.2e-4 GO；B1 任意切分 @10 显著差于 B0——切法比切重要）。
// 红线：不将「整段聊天交 LLM 总结」宣称为情景记忆；episode 条目形态 kind=episode + tags sessionId,turns:a-b。
import { detectBoundaries, applyVariants } from "./episodic-rules.mjs";

export const ENTRY_CAP = 2000; // 单条 episode 上限（POC-02 形态）

/** 把 turn 文本按顺序装进 ≤ENTRY_CAP 的条目；每 turn 归属唯一条目（POC-02 packTurns 同款） */
export function packTurns(numberedTexts) {
  const entries = [];
  let buf = [], bufLen = 0;
  const header = (turns) => `【turn ${turns[0]}-${turns[turns.length - 1]}】`;
  for (const { turn, text } of numberedTexts) {
    const line = text + '\n';
    const h = header(buf.length ? [...buf.map((b) => b.turn), turn] : [turn]).length;
    if (buf.length && bufLen + line.length + h > ENTRY_CAP) {
      const turns = buf.map((b) => b.turn);
      entries.push({ turns, text: header(turns) + buf.map((b) => b.text).join('\n') });
      buf = []; bufLen = 0;
    }
    buf.push({ turn, text: line.trimEnd() });
    bufLen += line.length;
  }
  if (buf.length) {
    const turns = buf.map((b) => b.turn);
    entries.push({ turns, text: header(turns) + buf.map((b) => b.text).join('\n') });
  }
  return entries.map((e) => ({ ...e, text: e.text.slice(0, ENTRY_CAP) }));
}

/** turn → 文本抽取（宿主事件流形态：user/assistant 的 text 块拼接，单 turn ≤ PER_TURN_CAP） */
export function turnTexts(events, perTurnCap = 800) {
  const m = new Map();
  let cur = null;
  for (const e of events) {
    if (e.type === 'turn/start') cur = e.data?.turn ?? null;
    else if (e.type === 'turn/end') cur = null;
    if (cur == null) continue;
    const txt = (e.type === 'user/message' || e.type === 'assistant/message')
      ? (e.data?.content ?? e.data?.message?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join(' ')
      : null;
    if (txt) m.set(cur, ((m.get(cur) ?? '') + ' ' + txt).slice(0, perTurnCap));
  }
  return m;
}

/**
 * B2v 主入口：宿主事件流 → episode 条目数组。
 * @param events 宿主持久化事件流（Durable Event 形态：turn/start|turn/end|user/message|assistant/message|compaction 等）
 * @param opts.sessionId 会话 id（tags 用）
 * @returns [{ turns:[a,b], text, tags }]——每条 tags 含 sessionId 与 turns 区间（POC-02 形态）
 */
export function splitEpisodes(events, { sessionId, variant = 'v1+v2', perTurnCap = 800 } = {}) {
  if (!sessionId) throw new Error('sessionId required (episode tags anchor)');
  const detected = detectBoundaries(events);
  const boundaries = applyVariants(detected.boundaries ?? [], events, variant).filter((b) => !b.suppressed && !b.standalone);
  const tt = turnTexts(events, perTurnCap);
  // 边界锚定 turn 排序 → 相邻边界间为一个 episode 段
  const bTurns = boundaries.map((b) => b.turn).filter((x) => Number.isInteger(x)).sort((a, b) => a - b);
  const allTurns = [...tt.keys()].sort((a, b) => a - b);
  const segments = [];
  let seg = [];
  for (const turn of allTurns) {
    if (bTurns.includes(turn) && seg.length) { segments.push(seg); seg = []; }
    seg.push({ turn, text: tt.get(turn) ?? '' });
  }
  if (seg.length) segments.push(seg);
  return segments.map((segTurns) => {
    const packed = packTurns(segTurns.map((s) => ({ turn: s.turn, text: s.text })));
    return packed.map((e) => ({ turns: e.turns, text: e.text, tags: `episode,session:${sessionId},turns:${e.turns[0]}-${e.turns[e.turns.length - 1]}` }));
  }).flat();
}
