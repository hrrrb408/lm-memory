import { createHash } from 'node:crypto';
import { checkSecret, OPTOUT_RE } from '../../server/guards.mjs';

const confirmation = /^(确认结论|确认修复)：([^\r\n]+)$/u;
const textBlocks = content => (Array.isArray(content) ? content : []).filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text);
export const isOutcomeConfirmation = text => /^(确认结论|确认修复)：/u.test(text);

// Only a complete, literal quote from the last assistant message, confirmed
// in the next real user message. No tool output or unconfirmed assistant text.
export function confirmedOutcomes(session) {
  if (!/^session-[a-f\d-]{36}$/.test(session?.id ?? '')) return [];
  let previous = [];
  const result = [];
  for (const event of session.ownEvents()) {
    if (event.type === 'assistant/message') {
      previous = event.data?.interrupted || event.data?.message?.content?.some?.(block => block.type === 'tool-call')
        ? [] : textBlocks(event.data?.message?.content).flatMap(text => text.split(/\r?\n/u)).map(text => text.trim());
      continue;
    }
    if (event.type !== 'user/message' || event.data?.source?.kind !== 'user') continue;
    const [line, ...others] = textBlocks(event.data.content);
    const match = !others.length && event.data?.content?.length === 1 && confirmation.exec(line ?? '');
    const content = match?.[2]?.trim();
    const stamp = event.time ?? event.timestamp ?? event.ts ?? event.data?.timestamp;
    const when = new Date(stamp ?? NaN);
    if (content && content.length >= 4 && Buffer.byteLength(content) <= 1500 && previous.includes(content) &&
        !OPTOUT_RE.test(line) && !checkSecret(line) && Number.isFinite(when.getTime())) {
      const kind = match[1] === '确认修复' ? 'procedure' : 'fact';
      const capturedAt = when.toISOString();
      const eid = 'confirmed-' + createHash('sha256').update(JSON.stringify([session.id, event.seq ?? capturedAt, kind, content])).digest('hex');
      result.push({ eid, sessionId: session.id, kind, content, capturedAt, eventDate: when.toLocaleDateString('sv'),
        tags: `confirmed-outcome,session:${session.id}`, evidence: [{ message_index: Number.isSafeInteger(event.seq) ? event.seq : null, text: line }] });
    }
    previous = [];
  }
  return result;
}

// M3（Phase 3）：情景记忆候选——宿主事件流经 B2v 分割管线（server/episodic-split）产出 kind=episode 条目。
// 与 confirmedOutcomes 并列（同 session 事件流、同 pending-memories 通道、同一事务性消费端去重）。
// kind=episode 形态（POC-02 G2 GO）：tags=episode,session:<id>,turns:a-b；content=【turn a-b】+各 turn U/A 文本。
import { splitEpisodes } from '../../server/episodic-split.mjs';

export function episodicCandidates(session) {
  if (!/^session-[a-f\d-]{36}$/.test(session?.id ?? '')) return [];
  const events = typeof session.ownEvents === 'function' ? [...session.ownEvents()] : [];
  if (events.length < 2) return [];
  const result = [];
  for (const entry of splitEpisodes(events, { sessionId: session.id })) {
    const start = events.find(e => e.type === 'turn/start' && e.data?.turn === entry.turns[0]);
    const when = new Date(start?.time ?? start?.timestamp ?? start?.ts ?? NaN);
    if (!Number.isFinite(when.getTime())) continue;
    const capturedAt = when.toISOString();
    const eid = 'epi-' + createHash('sha256').update(JSON.stringify([session.id, entry.turns, entry.text])).digest('hex');
    result.push({ eid, sessionId: session.id, kind: 'episode', content: entry.text, capturedAt,
      tags: entry.tags, evidence: [{ message_index: entry.turns[0], text: entry.text.slice(0, 200) }] });
  }
  return result;
}

// M3-G2（RC-CLOSE）：隐私过滤——optout 表达式与疑似凭据内容不进入情景候选（与 confirmedOutcomes 同源 guards）。

export function episodicCandidatesFiltered(session) {
  // Check whole source turns before truncation. A discarded user turn also drops its reply.
  const events = [...session.ownEvents()];
  const blocked = new Set();
  let turn;
  for (const e of events) {
    if (e.type === 'turn/start') turn = e.data?.turn;
    if (e.type === 'turn/end') turn = undefined;
    if (turn == null || !['user/message','assistant/message'].includes(e.type)) continue;
    const text = textBlocks(e.data?.content ?? e.data?.message?.content).join(' ');
    if ((e.type === 'user/message' && e.data?.source?.kind !== 'user') ||
        e.data?.interrupted || OPTOUT_RE.test(text) || checkSecret(text)) blocked.add(turn);
  }
  const safe = events.filter(e => {
    if (e.type === 'turn/start') turn = e.data?.turn;
    const keep = !blocked.has(turn);
    if (e.type === 'turn/end') turn = undefined;
    return keep;
  });
  const raw = episodicCandidates({id:session.id, ownEvents:() => safe});
  return raw.filter((c) => {
    if (OPTOUT_RE.test(c.content)) return false; // 退出记忆内容不进候选
    if (checkSecret(c.content)) return false; // 疑似凭据不进候选（fail-closed）
    return true;
  });
}
