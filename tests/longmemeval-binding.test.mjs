import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ABSTAIN, applyVerifier, isCanonicalAbstention, verifierMessages } from '../scripts/eval/longmemeval-binding-gate.mjs';
import { counts } from '../scripts/eval/longmemeval-binding-run.mjs';

const tennis = { question: 'How often do I play table tennis?', draft: 'You play tennis every other Sunday.',
  records: ['You said you play tennis every other Sunday.', 'You had dinner on Monday.'] };
const proof = { decision: 'ENTITY_MISMATCH', record: 1, questionAnchor: 'table tennis', draftAnchor: 'play tennis every other Sunday',
  sourceQuote: 'play tennis every other Sunday', differentBinding: 'tennis' };
const check = (raw, input = tennis) => applyVerifier(typeof raw === 'string' ? raw : JSON.stringify(raw), input);

test('only a well-formed mismatch with literally verified evidence can replace the answer', () => {
  assert.deepEqual(check(proof), { status: 'rejected', answer: ABSTAIN, proof });
  for (const invalid of [
    { ...proof, sourceQuote: 'play table tennis twice per week' }, { ...proof, record: 0 }, { ...proof, record: 2 },
    { ...proof, sourceQuote: 'play tennis every other Sunday. You had dinner' },
    { ...proof, differentBinding: 'golf' }, { ...proof, draftAnchor: 'every Wednesday' },
    { ...proof, questionAnchor: 'tennis' }, { ...proof, questionAnchor: 'Which day' }, { ...proof, modifiedAnswer: 'invented' },
    { ...proof, decision: 'REJECT' }, 'We should reject', '{', 'null', '[]',
  ]) assert.deepEqual(check(invalid), { status: 'invalid', answer: tennis.draft });
});

test('a separately grounded relation mismatch is eligible, but useful aliases and calculations are kept on KEEP', () => {
  const poster = { question: 'Where was the poster presented?', draft: 'You presented the poster at Lincoln College.',
    records: ['You attended a conference at Lincoln College but did not present a poster.'] };
  assert.equal(check({ decision: 'RELATION_MISMATCH', record: 1, questionAnchor: 'poster presented', draftAnchor: 'presented the poster at Lincoln College',
    sourceQuote: 'attended a conference at Lincoln College but did not present a poster', differentBinding: 'attended a conference' }, poster).answer, ABSTAIN);
  const calculated = { question: 'How many days did I spend away?', draft: 'A fortnight and two days, so 16 days.', records: ['The first trip was 14 days.', 'The other trip was two days.'] };
  assert.deepEqual(check({decision:'KEEP'}, calculated), { status: 'keep', answer: calculated.draft });
});

test('only a standalone canonical abstention bypasses a verifier', () => {
  for (const a of [ABSTAIN, ' i do not have enough information ', 'I don’t have enough information!']) {
    assert.equal(isCanonicalAbstention(a), true);
    assert.deepEqual(check(proof, { ...tennis, draft: a }), { status: 'already_abstained', answer: a });
  }
  assert.equal(isCanonicalAbstention(ABSTAIN + ' It was every Sunday.'), false);
  const explained = ABSTAIN + ' The record describes tennis, not table tennis.';
  assert.deepEqual(check({ decision: 'KEEP' }, { ...tennis, draft: explained }), { status: 'keep', answer: explained });
});

test('verifier gets only question, draft and individually grounded records, not benchmark reference answers', () => {
  const messages = verifierMessages(tennis.question, tennis.draft, tennis.records);
  assert.equal(messages[0].role,'system');
  assert.equal(messages[1].role,'user');
  const input = JSON.parse(messages[1].content);
  assert.deepEqual(Object.keys(input).sort(), ['draft','question','records']);
  assert.deepEqual(input.records, tennis.records.map((text,i)=>({ id:i+1,text })));
});

test('paired scoring does not count a rejected bad answer as a rescue on an answerable question', () => {
  const cases = [{group:'answerable'},{group:'answerable'},{group:'answerable'},{group:'abstain'}];
  const rows = [
    {group:'answerable',source:{correct:false},guarded:{correct:false},gate:{status:'rejected'}},
    {group:'answerable',source:{correct:true},guarded:{correct:false},gate:{status:'rejected'}},
    {group:'abstain',source:{correct:false},guarded:{correct:true},gate:{status:'rejected'}},
  ];
  assert.deepEqual(counts(rows,cases), { answerable:{expected:3,paired:2,S:1,G:0,gains:0,losses:1,rejected:2},
    abstain:{expected:1,paired:1,S:0,G:1,gains:1,losses:0,rejected:1} });
});
