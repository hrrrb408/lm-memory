#!/usr/bin/env node
// Offline fixture generator; no question/answer text, model calls, or scores.
// Supply --dataset and --archive; add --check to verify the frozen fixture.
// This public-dataset gate sample excludes documented inspection/tuning families
// only. Earlier full-dataset runs may have seen these qids; not a fresh external
// benchmark, untouched holdout, or estimate of full LongMemEval-S accuracy.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const SEED = 'longmemeval-binding-validation-v1';
const DATASET_SHA256 = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const DEV_FIXTURE = new URL('../../tests/fixtures/longmemeval-equal-byte-dev.json', import.meta.url);
const FROZEN = new URL('../../tests/fixtures/longmemeval-binding-validation.json', import.meta.url);
const TARGET_ANSWERABLE = 40;
const TARGET_ABSTAIN = 16;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const isAbstain = qid => qid.endsWith('_abs');
const baseQid = qid => qid.replace(/_abs$/u, '');

function readJson(filename, expectedHash) {
  const bytes = fs.readFileSync(filename);
  const hash = sha256(bytes);
  if (expectedHash) assert.equal(hash, expectedHash, 'expected exact LongMemEval-S cleaned dataset bytes');
  return { data: JSON.parse(bytes.toString('utf8')), sha256: hash };
}

function loadExclusions(archive) {
  const audit = readJson(path.join(archive, 'evidence-audit/manifest.json'));
  const expansion = readJson(path.join(archive, 'source-expansion-eval/manifest.json'));
  const equalByte = readJson(DEV_FIXTURE);
  assert.equal(audit.data.dataset_sha256, DATASET_SHA256);
  assert.equal(expansion.data.dataset_sha256, DATASET_SHA256);
  const sources = [
    ['evidence-audit/manifest.json#packets', audit.sha256, audit.data.packets.map(row => row.qid)],
    ['source-expansion-eval/manifest.json#validation', expansion.sha256, expansion.data.validation],
    ['tests/fixtures/longmemeval-equal-byte-dev.json#cases', equalByte.sha256, equalByte.data.cases.map(row => row.qid)],
  ];
  assert.equal(sources[0][2].length, 40);
  assert.equal(sources[1][2].length, 20);
  assert.deepEqual([...sources[0][2]].sort(cmp), [...expansion.data.development].sort(cmp), 'source-expansion development must already be represented by the audit');
  for (const [source, , qids] of sources) {
    assert.ok(qids.length && qids.every(qid => typeof qid === 'string' && qid.length) && new Set(qids).size === qids.length, `invalid qids in ${source}`);
  }
  return sources;
}

function findFamilies(rows) {
  const parents = new Map(rows.map(row => [row.qid, row.qid]));
  const byBase = new Map();
  const byAnswerSession = new Map();
  function root(qid) {
    const parent = parents.get(qid);
    if (parent === qid) return qid;
    const family = root(parent);
    parents.set(qid, family);
    return family;
  }
  function link(qid, key, map) {
    if (!map.has(key)) {
      map.set(key, qid);
      return;
    }
    const a = root(qid);
    const b = root(map.get(key));
    if (a !== b) parents.set(cmp(a, b) < 0 ? b : a, cmp(a, b) < 0 ? a : b);
  }
  for (const { qid, answerSids } of rows) {
    link(qid, baseQid(qid), byBase);
    // Do not connect haystack sessions: they are largely shared distractors.
    for (const sid of answerSids) link(qid, sid, byAnswerSession);
  }
  return root;
}

function loadMetadata(filename) {
  const { data } = readJson(filename, DATASET_SHA256);
  const rows = data.map(({ question_id: qid, question_type: type, answer_session_ids: sids = [] }) => ({
    qid, type, answerSids: [...new Set(sids.filter(sid => typeof sid === 'string' && sid.trim() !== ''))],
  }));
  assert.equal(rows.length, 500);
  assert.ok(rows.every(({ qid, type }) => typeof qid === 'string' && qid && typeof type === 'string' && type));
  assert.equal(new Set(rows.map(row => row.qid)).size, rows.length, 'duplicate dataset qid');
  return rows;
}

function generate(dataset, archive) {
  const rows = loadMetadata(dataset);
  const sources = loadExclusions(archive);
  const datasetQids = new Set(rows.map(row => row.qid));
  const excludedQids = new Set(sources.flatMap(([, , qids]) => qids));
  const familyOf = findFamilies(rows);
  const excludedFamilies = new Set([...excludedQids].map(qid => {
    assert.ok(datasetQids.has(qid), `exclusion qid missing from dataset: ${qid}`);
    return familyOf(qid);
  }));
  const eligible = rows.filter(row => !excludedFamilies.has(familyOf(row.qid)));
  const ranked = eligible.map(row => ({ ...row, rank: sha256(`${SEED}\0${row.qid}`) }))
    .sort((a, b) => cmp(a.rank, b.rank) || cmp(a.qid, b.qid));
  const crossSession = row => row.type === 'multi-session';
  const abstainPool = ranked.filter(row => isAbstain(row.qid));
  const crossSessionAbstainPool = abstainPool.filter(crossSession);
  const answerablePool = ranked.filter(row => !isAbstain(row.qid) && crossSession(row) && row.answerSids.length >= 2);

  const usedFamilies = new Set();
  function pick(pool, limit) {
    const picked = [];
    for (const row of pool) {
      if (picked.length >= limit) break;
      const family = familyOf(row.qid);
      if (usedFamilies.has(family)) continue;
      usedFamilies.add(family);
      picked.push(row);
    }
    return picked;
  }
  // `_abs` defines abstention even when the dataset lists answer_session_ids.
  // Reserve as many multi-session abstains as possible, then fill with others.
  const crossSessionAbstain = pick(crossSessionAbstainPool, TARGET_ABSTAIN);
  const abstain = [...crossSessionAbstain,
    ...pick(abstainPool.filter(row => !crossSession(row)), TARGET_ABSTAIN - crossSessionAbstain.length)];
  const answerable = pick(answerablePool, TARGET_ANSWERABLE);
  assert.equal(answerable.length, TARGET_ANSWERABLE, 'too few distinct eligible multi-session answerable families');

  return {
    schema: 1,
    seed: SEED,
    datasetSHA256: DATASET_SHA256,
    exclusions: {
      rule: 'Connected by base qid (without trailing _abs) or shared nonempty answer_session_ids; never by haystack distractors.',
      sources: sources.map(([source, sha256, qids]) => ({ source, sha256, qids: qids.length })),
      directQids: excludedQids.size,
      excludedQids: rows.length - eligible.length,
      excludedFamilies: excludedFamilies.size,
    },
    counts: {
      dataset: rows.length,
      eligibleAnswerable: answerablePool.length,
      eligibleAbstain: abstainPool.length,
      eligibleCrossSessionAbstain: crossSessionAbstainPool.length,
      answerable: answerable.length,
      abstain: abstain.length,
      crossSessionAbstain: crossSessionAbstain.length,
    },
    cases: [
      ...answerable.map(({ qid }) => ({ qid, group: 'answerable' })),
      ...abstain.map(({ qid }) => ({ qid, group: 'abstain' })),
    ],
  };
}

const { values } = parseArgs({ options: {
  dataset: { type: 'string' },
  archive: { type: 'string' },
  check: { type: 'boolean', default: false },
} });
if (!values.dataset || !values.archive) throw Error('Usage: longmemeval-binding-sample.mjs --dataset DATA --archive ARCHIVE [--check]');
const result = `${JSON.stringify(generate(values.dataset, values.archive), null, 2)}\n`;
if (values.check) {
  assert.ok(fs.readFileSync(FROZEN).equals(Buffer.from(result)), 'frozen binding-validation fixture differs from deterministic regeneration');
  process.stdout.write('Frozen binding-validation fixture matches deterministic regeneration.\n');
} else {
  process.stdout.write(result);
}
