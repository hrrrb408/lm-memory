import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitPrefix, makeArms, surfaceMatch } from '../scripts/eval/longmemeval-equal-byte.mjs';
import { buildCorpus, readerPrompt } from '../scripts/eval/longmemeval-source.mjs';

const makeRecord = (sid, body) => ({ sid, header: '[sid] ', text: '[sid] ' + body, segments: [[0, body.length]] });

test('exact bytes at UTF-8 clipping boundaries without splitting a character', () => {
  const row = makeRecord('a', '鹿🙂z');
  const n = Buffer.byteLength(row.header + '鹿') + 3;
  const clipped = fitPrefix([row], n);
  assert.equal(clipped.text, row.header + '鹿   ');
  assert.equal(clipped.padding, 3);
  assert.equal(clipped.rows[0].clipped, true);
  assert.equal(Buffer.byteLength(clipped.text), n);
  const full = fitPrefix([row, row], Buffer.byteLength(row.text) + 1);
  assert.equal(full.text, row.text + '\n');
});

test('evidence must be visible inside one record from the right source, not in the header or stitched across rows', () => {
  const rows = [makeRecord('a','Italian feast'), makeRecord('b', "Sarah’s place"), makeRecord('a', 'new event')];
  assert.equal(surfaceMatch(rows, { sid: 'a', all: ['Italian feast', 'new event'] }), false);
  assert.equal(surfaceMatch(rows, { sid: 'b', all: ["Sarah's place"] }), true);
  assert.equal(surfaceMatch(rows, { sid: 'a', all: ["Sarah's place"] }), false);
  assert.equal(surfaceMatch(rows, { sid: 'a', all: ['sid'] }), false);
  const differentTurnsInOneChunk = { ...makeRecord('a', 'Italian feast\nnew event'), segments: [[0, 13], [14, 23]] };
  assert.equal(surfaceMatch([differentTurnsInOneChunk], { sid: 'a', all: ['Italian feast', 'new event'] }), false);
});

test('all prompts have identical actual bytes; ordinary replacement comes from the same hit session and never uses labels', () => {
  const q = { question: 'How many cherries did Leona bring to the orchard?', question_date: '2026-02-01',
    haystack_session_ids: ['A','B','hidden'], haystack_dates: ['2026-01-08','2026-01-03','2026-01-09'],
    haystack_sessions: [
      [{ role: 'assistant', content: 'Ordinary introductory words. '.repeat(42) },
       { role: 'user', content: 'Leona brought seventeen cherries to the orchard.' },
       { role: 'assistant', content: 'Unrelated ordinary closing. '.repeat(36) }],
      [{ role: 'assistant', content: 'Other memories without a name. '.repeat(100) }],
      [{ role: 'user', content: 'Leona brought ninety cherries to the orchard.' }],
    ] };
  const { locations } = buildCorpus(q);
  const ids = [...locations].filter(([id, row]) => row.sid === 'B' || (row.sid === 'A' && row.start === 0)).map(([id]) => id).slice(0, 5);
  const arms = makeArms(q, ids, locations);
  assert.ok(arms.replacementBytes > 0);
  assert.ok(arms.replacementBytes <= 1024 && arms.replacementBytes <= Buffer.byteLength(arms.B.text) / 3);
  assert.equal(arms.B.text, ids.map(id => locations.get(id).content).join('\n'));
  assert.equal(Buffer.byteLength(readerPrompt(q, arms.S.text)), Buffer.byteLength(readerPrompt(q, arms.B.text)));
  assert.equal(Buffer.byteLength(readerPrompt(q, arms.N.text)), Buffer.byteLength(readerPrompt(q, arms.B.text)));
  assert.ok(arms.S.text.includes('seventeen cherries'));
  assert.doesNotMatch(arms.S.text + arms.N.text, /ninety/);
  for (const { source, control } of arms.slots) {
    assert.ok(control.rows.every(row => row.sid === source.sid && !ids.includes(row.id)));
    assert.equal(Buffer.byteLength(control.text), Buffer.byteLength(source.text));
  }
  const altered = { ...q, answer: 'never used', answer_session_ids: ['hidden'] };
  assert.equal(makeArms(altered, ids, locations).S.text, arms.S.text);
});

test('zero feasible replacements reuse the baseline exactly', () => {
  const q = { question: 'Where did I put the teapot?', haystack_session_ids: ['A'], haystack_dates: ['2026-01-01'],
    haystack_sessions: [[{ role: 'user', content: 'The teapot sits on the shelf.' }]] };
  const a = makeArms(q, [1], buildCorpus(q).locations);
  assert.equal(a.replacementBytes, 0);
  assert.equal(a.B.text, a.S.text);
  assert.equal(a.B.text, a.N.text);
});
