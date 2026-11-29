#!/usr/bin/env node
// Explicit remote QA stage, only for the frozen public benchmark and verified equal-byte prompts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { glm, judgePrompt, usage } from './model-lib.mjs';
import { checkSecret } from '../../server/guards.mjs';

const [reportFile, packetFile, datasetFile, outputFile] = process.argv.slice(2);
if (!reportFile || !packetFile || !datasetFile || !outputFile) throw Error('Usage: node scripts/eval/longmemeval-equal-byte-qa.mjs REPORT PRIVATE_PACKETS DATA PRIVATE_OUTPUT');
const digest = data => createHash('sha256').update(data).digest('hex');
const benchmarkDigest = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
assert.equal(process.env.BENCH_LLM, 'glm-5.3-flash');
assert.equal(process.env.BENCH_BASE_URL, 'https://open.bigmodel.cn/api/coding/paas/v4');
assert.ok(process.env.BENCH_API_KEY, 'Set the approved benchmark key explicitly');
assert.ok(process.env.BENCH_CACHE_DIR && !fs.existsSync(process.env.BENCH_CACHE_DIR), 'Use a new run-specific cache directory, never the archival cache');
const parse = file => JSON.parse(fs.readFileSync(file));
const offline = parse(reportFile), packet = parse(packetFile), raw = fs.readFileSync(datasetFile);
assert.equal(offline.protocol, 'lme-equal-byte-v1');
assert.equal(packet.protocol, offline.protocol);
assert.equal(digest(raw), benchmarkDigest);
assert.equal(offline.datasetSHA256, benchmarkDigest);
assert.equal(offline.baselineCacheVerified, true);
assert.equal(offline.summary.evidenceGate.passed, true);
const expected = ['B','S','N'];
const nonDisputed = offline.rows.filter(r => r.group !== 'disputed');
assert.equal(nonDisputed.length, 16);
const ids = new Set(nonDisputed.map(r => r.qid));
assert.equal(ids.size, 16);
const questions = new Map(JSON.parse(raw).filter(q => ids.has(q.question_id)).map(q => [q.question_id,q]));
const promptsById = new Map(packet.questions.map(p => [p.qid, p.prompts]));
for (const row of nonDisputed) {
  const prompts = promptsById.get(row.qid), q = questions.get(row.qid);
  assert.ok(q && prompts && row.promptBytes <= 17_408);
  for (const arm of expected) {
    const p = prompts[arm];
    assert.equal(typeof p, 'string');
    assert.equal(digest(p), row.arms[arm].promptSHA256, `packet digest ${row.qid}/${arm}`);
    assert.equal(Buffer.byteLength(p), row.promptBytes);
    assert.ok(!checkSecret(p) && !checkSecret(String(q.answer)), 'Potential credential in benchmark input');
  }
}
const rows = [], errors = [];
const sourceEvidenceSha256 = digest(fs.readFileSync(reportFile));
const publicOrder = (id, arm) => digest(`lme-equal-byte-v1-order:${id}:${arm}`);
if (fs.existsSync(outputFile)) throw Error('Choose a new output path for each run');
function write(value) {
  const tempFile = `${outputFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tempFile, outputFile);
}
function result() {
  const groups = {};
  for (const name of ['prior_wrong','prior_correct','abstain','answerable','all']) {
    const items = rows.filter(r => name === 'all' || (name === 'answerable' ? r.group !== 'abstain' : r.group === name));
    groups[name] = { questions: items.length };
    for (const arm of expected) groups[name][arm] = items.filter(r => r.arms[arm].correct).length;
    groups[name].S_vs_B = { gains: items.filter(r => r.arms.S.correct && !r.arms.B.correct).length,
      losses: items.filter(r => !r.arms.S.correct && r.arms.B.correct).length };
    groups[name].S_vs_N = { gains: items.filter(r => r.arms.S.correct && !r.arms.N.correct).length,
      losses: items.filter(r => !r.arms.S.correct && r.arms.N.correct).length };
  }
  return { protocol: 'lme-equal-byte-v1-qa', model: process.env.BENCH_LLM, judgeModel: process.env.BENCH_LLM,
    freshBaseline: true, sourceEvidenceSha256, runOrder: 'per-question sha256; sequential arms, 3 question workers',
    groups, changedBaselineLabels: rows.filter(r => r.arms.B.correct !== r.historicOk).map(r => r.qid),
    complete: rows.length === nonDisputed.length && errors.length === 0, usage: { ...usage }, errors,
    rows: [...rows].sort((a,b) => nonDisputed.findIndex(r => r.qid === a.qid) - nonDisputed.findIndex(r => r.qid === b.qid)) };
}
let cursor = 0;
await Promise.all(Array.from({ length: 3 }, async () => {
  while (cursor < nonDisputed.length) {
    const row = nonDisputed[cursor++], q = questions.get(row.qid), prompts = promptsById.get(row.qid);
    const order = [...expected].sort((a,b) => publicOrder(row.qid, a).localeCompare(publicOrder(row.qid,b)));
    const arms = {};
    try {
      for (const arm of order) {
        const hypothesis = await glm([{ role: 'user', content: prompts[arm] }], { maxTokens: 1024 });
        if (checkSecret(hypothesis)) throw Error('Potential credential in generated answer; withheld');
        const verdict = await glm([{ role: 'user', content: judgePrompt(q.question_type, q.question, String(q.answer), hypothesis, row.group === 'abstain') }], { maxTokens: 64 });
        if (!/^(yes|no)[.!]?$/i.test(verdict.trim())) throw Error('Non-binary judge output');
        arms[arm] = { hypothesis, verdict, correct: /^yes/i.test(verdict.trim()) };
      }
      rows.push({ qid: row.qid, group: row.group, historicOk: row.historicOk, order, arms });
      console.log('completed', row.qid, 'B/S/N', ...expected.map(a => Number(arms[a].correct)));
    } catch (err) {
      // Do not echo prompt data or response payloads to logs.
      const error = err?.name === 'TimeoutError' ? 'timeout' : String(err?.message ?? '').match(/^(?:Model HTTP \d+|Non-binary judge output|Potential credential in generated answer; withheld|Model output truncated at maximum budget|Invalid model response|fetch failed)$/)?.[0] ?? 'request failed';
      errors.push({ qid: row.qid, error });
      console.error('incomplete', row.qid, error);
    }
    write(result());
  }
}));
const final = result();
console.log(JSON.stringify({ complete: final.complete, usage: final.usage, groups: final.groups, changedBaselineLabels: final.changedBaselineLabels }, null, 2));
if (!final.complete) process.exitCode = 1;
