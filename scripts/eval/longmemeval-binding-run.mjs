#!/usr/bin/env node
// Runs only the public LongMemEval-S pair defined by a frozen fixture. No memory or host I/O.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildCorpus, readerPrompt } from './longmemeval-source.mjs';
import { makeArms } from './longmemeval-equal-byte.mjs';
import { applyVerifier, isCanonicalAbstention, verifierMessages, GATE_VERSION } from './longmemeval-binding-gate.mjs';
import { glm, judgePrompt, usage } from './model-lib.mjs';
import { checkSecret } from '../../server/guards.mjs';

const DATA_SHA = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const BASE_SHA = '0b4b9cf701dc9641a6e430acd8c574006bd76f7038cf1cb17cbbd27a68cafc58';
const MODEL = 'glm-5.3-flash';
const DEV_MUST_KEEP = new Set(['a96c20ee_abs', 'b3c15d39', '6cb6f249', '078150f1']);
const DEV_MUST_REJECT = 'f685340e_abs';
const SHA = data => createHash('sha256').update(data).digest('hex');
const shaOf = file => SHA(fs.readFileSync(file));
const json = file => JSON.parse(fs.readFileSync(file));
const modulePath = name => fileURLToPath(new URL(name, import.meta.url));
const fingerprints = Object.fromEntries(['./longmemeval-binding-gate.mjs','./longmemeval-binding-run.mjs','./longmemeval-source.mjs',
  './longmemeval-equal-byte.mjs','./model-lib.mjs','../../server/sparse-rank.mjs','../../server/guards.mjs'].map(name => [name, shaOf(modulePath(name))]));

export function counts(rows, cases) {
  const groups = {};
  for (const group of ['answerable', 'abstain']) {
    const c = cases.filter(r => r.group === group), r = rows.filter(r => r.group === group);
    groups[group] = { expected: c.length, paired: r.length, S: r.filter(x => x.source.correct).length,
      G: r.filter(x => x.guarded.correct).length, gains: r.filter(x => !x.source.correct && x.guarded.correct).length,
      losses: r.filter(x => x.source.correct && !x.guarded.correct).length, rejected: r.filter(x => x.gate.status === 'rejected').length };
  }
  return groups;
}
function gateProposal(groups) {
  const a = groups.answerable, b = groups.abstain;
  const falseRejectionRate = a.S ? a.losses / a.S : null;
  return { enoughMissedAbstentions: b.expected - b.S >= 2, abstainNet: b.gains - b.losses,
    falseRejections: a.losses, falseRejectionRate,
    passesNumericCriteria: b.paired === b.expected && a.paired === a.expected && b.gains - b.losses >= 2 &&
      a.losses <= 1 && falseRejectionRate !== null && falseRejectionRate <= 0.05 };
}
function pack(q, historical) {
  const { locations, privacyFiltered } = buildCorpus(q);
  const arms = makeArms(q, historical.retrieved_ids, locations);
  const prompt = readerPrompt(q, arms.S.text), records = arms.S.rows.map(r => r.text);
  assert.equal(Buffer.byteLength(prompt), Buffer.byteLength(readerPrompt(q, arms.B.text)));
  assert.ok(Buffer.byteLength(prompt) <= 17_408 && !checkSecret(prompt) && !checkSecret(String(q.answer)));
  return { prompt, records, privacyFiltered, replacementBytes: arms.replacementBytes };
}
function abstentionControl(row) {
  return row.gate.status === 'rejected' && row.guarded.correct && !row.source.correct;
}

async function run() {
  const [mode, dataset, baseline, fixture, output, aux1, aux2] = process.argv.slice(2);
  assert.ok(['development','validation'].includes(mode) && dataset && baseline && fixture && output && aux1,
    'Usage: node scripts/eval/longmemeval-binding-run.mjs development|validation DATA BASELINE FIXTURE OUT DEV_QA|PASSED_DEV [DEV_EVIDENCE]');
  assert.equal(process.env.BENCH_LLM, MODEL);
  assert.equal(process.env.BENCH_BASE_URL, 'https://open.bigmodel.cn/api/coding/paas/v4');
  assert.ok(process.env.BENCH_API_KEY && process.env.BENCH_CACHE_DIR && !fs.existsSync(process.env.BENCH_CACHE_DIR), 'Explicit key and fresh stage cache required');
  assert.ok(!fs.existsSync(output), 'Select a new output path');
  const data = fs.readFileSync(dataset), history = fs.readFileSync(baseline);
  assert.equal(SHA(data), DATA_SHA);
  assert.equal(SHA(history), BASE_SHA);
  const protocol = JSON.parse(history);
  assert.ok(protocol.complete && protocol.results.length === 500 && protocol.protocol.model === MODEL);
  const f = json(fixture);
  assert.equal(f.schema, 1);
  const dev = mode === 'development';
  if (!dev) {
    const saved = json(aux1);
    assert.ok(saved.complete && saved.mode === 'development' && saved.developmentGate?.passed);
    assert.deepEqual(saved.fingerprints, fingerprints, 'Gate/runner changed after development; do not score validation');
    assert.equal(f.datasetSHA256, DATA_SHA);
  }
  const cases = f.cases.flatMap(c => c.group === 'disputed' ? [] : [{ qid: c.qid, group: c.group === 'abstain' ? 'abstain' : 'answerable' }]);
  const keys = new Set(cases.map(c => c.qid));
  assert.equal(keys.size, cases.length);
  assert.equal(cases.length, dev ? 16 : 56);
  if (!dev) assert.deepEqual([cases.filter(c => c.group === 'answerable').length, cases.filter(c => c.group === 'abstain').length], [40,16]);
  const questions = new Map(JSON.parse(data).filter(q => keys.has(q.question_id)).map(q => [q.question_id, q]));
  const historic = new Map(protocol.results.map(r => [r.qid, r]));
  const pastQa = dev ? json(aux1) : null, pastEvidence = dev ? json(aux2) : null;
  if (dev) assert.ok(pastQa.complete && pastQa.sourceEvidenceSha256 === shaOf(aux2) && pastEvidence.labelsSHA256 === shaOf(fixture));
  const input = cases.map(c => {
    const q = questions.get(c.qid);
    const base = historic.get(c.qid);
    assert.ok(q && base && q.question === base.question && q.question_id.endsWith('_abs') === (c.group === 'abstain'));
    if (c.group === 'answerable') assert.equal(q.question_type, 'multi-session');
    const p = pack(q, base);
    const archived = pastQa?.rows.find(r => r.qid === c.qid)?.arms.S;
    if (dev) {
      assert.equal(SHA(p.prompt), pastEvidence.rows.find(r => r.qid === c.qid).arms.S.promptSHA256);
      assert.ok(typeof archived.hypothesis === 'string' && typeof archived.correct === 'boolean' && !checkSecret(archived.hypothesis));
    }
    return { ...c, q, p, archived };
  });
  const rows = [], failures = [];
  const requests = { reader: 0, verifier: 0, judge: 0 };
  function result() {
    const groups = counts(rows,cases);
    const complete = rows.length === cases.length && failures.length === 0;
    const control = rows.find(r => r.qid === DEV_MUST_REJECT);
    const preserved = [...DEV_MUST_KEEP].every(id => rows.some(r => r.qid === id && r.source.correct && r.guarded.correct && r.gate.status !== 'rejected'));
    return { protocol: GATE_VERSION, mode, complete, model: MODEL, judgeModel: MODEL, modelUsage: { ...usage }, logicalRequests: { ...requests },
      datasetSHA256: DATA_SHA, baselineSHA256: BASE_SHA, fixtureSHA256: shaOf(fixture), fingerprints,
      inputsSHA256: Object.fromEntries(input.map(r => [r.qid, SHA(r.p.prompt)])),
      ...(dev ? { developmentGate: { passed: complete && Boolean(control && abstentionControl(control)) && preserved, preserved } }
        : { numericGate: gateProposal(groups), devArtifactSHA256: shaOf(aux1) }),
      groups, statuses: Object.fromEntries(['rejected','keep','already_abstained','invalid','transport_error'].map(s => [s, rows.filter(r => r.gate.status === s).length])),
      failures, rows: [...rows].sort((a,b) => cases.findIndex(r => r.qid === a.qid) - cases.findIndex(r => r.qid === b.qid)) };
  }
  function save(report) {
    const tmp = output + `.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, output);
  }
  async function judge(q, answer, group) {
    requests.judge++;
    const verdict = await glm([{ role: 'user', content: judgePrompt(q.question_type,q.question,String(q.answer),answer,group === 'abstain') }], { maxTokens: 64 });
    assert.ok(/^(yes|no)[.!]?$/i.test(verdict.trim()), 'non-binary judge');
    return { answer, verdict, correct: /^yes/i.test(verdict.trim()) };
  }
  let cursor = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (cursor < input.length) {
      const { qid, group, q, p, archived } = input[cursor++];
      try {
        if (!archived) requests.reader++;
        const draft = archived?.hypothesis ?? await glm([{ role: 'user', content: p.prompt }], { maxTokens: 1024 });
        if (checkSecret(draft)) throw Error('credential-pattern output');
        const source = archived ? { answer: draft, verdict: archived.verdict, correct: archived.correct } : await judge(q,draft,group);
        const start = performance.now();
        let checked;
        if (isCanonicalAbstention(draft)) {
          checked = applyVerifier(null, { question: q.question, draft, records: p.records });
        } else {
          requests.verifier++;
          const messages = verifierMessages(q.question,draft,p.records);
          assert.ok(!messages.some(m => checkSecret(m.content)));
          try {
            const raw = await glm(messages, { maxTokens: 384 });
            checked = applyVerifier(raw, { question: q.question, draft, records: p.records });
            if (checked.status === 'invalid') checked.invalidReplySHA256 = SHA(raw);
          } catch { checked = { status: 'transport_error', answer: draft }; }
        }
        const verifierMs = Math.round(performance.now() - start);
        const { answer, ...gate } = checked;
        const guarded = answer === draft ? source : await judge(q,answer,group);
        rows.push({ qid, group, replacementBytes: p.replacementBytes, privacyFiltered: p.privacyFiltered,
          readerBytes: Buffer.byteLength(p.prompt), source, guarded, gate: { ...gate, verifierMs } });
        console.log(qid, group, gate.status, Number(source.correct), Number(guarded.correct));
      } catch (error) {
        const safe = String(error?.message ?? '').match(/^(?:Model HTTP \d+|non-binary judge|credential-pattern output|fetch failed)$/)?.[0] ?? 'unscored';
        failures.push({ qid, group, error: safe });
        console.error(qid, safe);
      }
      save(result());
    }
  }));
  const final = result();
  console.log(JSON.stringify({ complete: final.complete, developmentGate: final.developmentGate, numericGate: final.numericGate, groups: final.groups,
    statuses: final.statuses, usage: final.modelUsage, requests }, null, 2));
  if (!final.complete || (dev && !final.developmentGate.passed)) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await run();
}
