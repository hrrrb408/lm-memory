#!/usr/bin/env node
// Offline development replay. This script cannot make model or memory-server requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildCorpus, expandSourceMessages, readerPrompt } from './longmemeval-source.mjs';
import { judgePrompt } from './model-lib.mjs';
import { checkSecret } from '../../server/guards.mjs';

const BYTES = Buffer.byteLength;
const SHA = text => createHash('sha256').update(text).digest('hex');
const DATA_SHA = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442';
const BASE_SHA = '0b4b9cf701dc9641a6e430acd8c574006bd76f7038cf1cb17cbbd27a68cafc58';
const DEFAULT_BASE = 'https://open.bigmodel.cn/api/coding/paas/v4'; // only for cache-key reconstruction
const MODEL = 'glm-5.3-flash';
const ARMS = ['B', 'S', 'N'];
const GROUPS = ['prior_wrong', 'prior_correct', 'abstain', 'disputed'];
const json = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const sourceURL = new URL('./longmemeval-source.mjs', import.meta.url);
const guardURL = new URL('../../server/guards.mjs', import.meta.url);
const rankURL = new URL('../../server/sparse-rank.mjs', import.meta.url);

function join(rows) { return rows.map(r => r.text).join('\n'); }
function chunk(id, loc) {
  const header = `[${loc.date} sid:${loc.sid}] `;
  assert.ok(loc.content.startsWith(header));
  const segments = loc.withheld ? [] : loc.messages.flatMap(m => {
    const a = Math.max(loc.start, m.start) - loc.start;
    const z = Math.min(loc.end, m.end) - loc.start;
    return z > a ? [[a, z]] : [];
  });
  return { text: loc.content, header, segments, sid: loc.sid, kind: 'chunk', id, start: loc.start, end: loc.end };
}
function turn(ref, loc) {
  const message = loc.messages[ref.turn];
  assert.ok(message && !message.withheld && message.role === 'user' && !checkSecret(message.text));
  const header = `[${loc.date} sid:${loc.sid} turn:${ref.turn}] `;
  return { text: header + message.text, header, segments: [[0, message.text.length]], kind: 'turn', sid: loc.sid, turn: ref.turn, hitId: ref.hit_id, start: message.start, end: message.end };
}

// Keep the visible prefix on a UTF-8 code-point boundary. Return the actual
// rows for evidence matching, plus up to 3 ASCII spaces for exact byte parity.
export function fitPrefix(rows, budget) {
  assert.ok(Number.isInteger(budget) && budget >= 0);
  const rowsOut = [];
  let remaining = budget;
  for (const row of rows) {
    if (rowsOut.length) {
      if (!remaining) break;
      remaining--;
    }
    let prefix = '';
    if (BYTES(row.text) <= remaining) {
      prefix = row.text;
      remaining -= BYTES(prefix);
      rowsOut.push({ ...row });
      continue;
    }
    for (const cp of row.text) {
      const n = BYTES(cp);
      if (n > remaining) break;
      prefix += cp;
      remaining -= n;
    }
    rowsOut.push({ ...row, text: prefix, clipped: true });
    break;
  }
  assert.ok(remaining <= 3, 'insufficient ordinary evidence for slot');
  const text = join(rowsOut) + ' '.repeat(remaining);
  assert.equal(BYTES(text), budget);
  return { rows: rowsOut, text, padding: remaining };
}

export function makeArms(question, retrievedIds, locations) {
  assert.ok(new Set(retrievedIds).size === retrievedIds.length);
  const B = retrievedIds.map(id => {
    const row = locations.get(id);
    assert.ok(row, `unmapped baseline rank ${id}`);
    return chunk(id, row);
  });
  const base = join(B);
  const baseBytes = BYTES(base);
  const budget = Math.min(1024, Math.floor(baseBytes / 3));
  const seen = new Set(retrievedIds);
  const occupied = new Set();
  const slots = [];
  let slotBytes = 0;
  const expanded = expandSourceMessages(B.map(b => ({ id: b.id, content: b.text })), locations, baseBytes + budget, question.question);
  for (const ref of expanded.refs) {
    // The historic helper also appends overlapping assistant turns; this arm
    // isolates complete user turns selected on the same frozen candidate path.
    if (ref.method !== 'session-user-rank' || occupied.has(ref.session)) continue;
    const loc = locations.get(ref.hit_id);
    const source = turn(ref, loc);
    const size = BYTES(source.text);
    if (slotBytes + size + 1 > budget) continue;
    const ordinary = [];
    for (const [id, row] of locations) {
      if (row.session !== loc.session || row.withheld || seen.has(id) || checkSecret(row.content)) continue;
      const record = chunk(id, row);
      ordinary.push({ record, distance: Math.abs(row.start - loc.start) });
    }
    ordinary.sort((a, b) => a.distance - b.distance || a.record.id - b.record.id);
    const pool = ordinary.map(r => r.record);
    if (BYTES(join(pool)) < size) continue;
    const control = fitPrefix(pool, size);
    slots.push({ source, control });
    slotBytes += size + 1;
    occupied.add(ref.session);
    if (slots.length === 2) break;
  }
  const hold = fitPrefix(B, baseBytes - slotBytes);
  const S = { rows: [...hold.rows, ...slots.map(s => s.source)], text: [hold.text, ...slots.map(s => s.source.text)].join('\n'), padding: hold.padding };
  const N = { rows: [...hold.rows, ...slots.flatMap(s => s.control.rows)], text: [hold.text, ...slots.map(s => s.control.text)].join('\n'), padding: hold.padding + slots.reduce((n, s) => n + s.control.padding, 0) };
  assert.equal(BYTES(S.text), baseBytes);
  assert.equal(BYTES(N.text), baseBytes);
  return { B: { rows: B, text: base, padding: 0 }, S, N, slots, commonBytes: baseBytes - slotBytes, replacementBytes: slotBytes };
}

const normalize = s => s.normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/gu, ' ').trim();
export function surfaceMatch(rows, pattern) {
  return rows.some(row => {
    if (row.sid !== pattern.sid || !row.text.startsWith(row.header)) return false;
    const body = row.text.slice(row.header.length);
    return row.segments.some(([start, end]) => {
      const visible = normalize(body.slice(start, end));
      return pattern.all.every(fragment => visible.includes(normalize(fragment)));
    });
  });
}

function trace(record) {
  const { text, header, segments, ...ref } = record;
  return { ...ref, bytes: BYTES(text), sha256: SHA(text) };
}

function cachedText(dir, content, maxTokens) {
  if (!dir) return null;
  for (const max_tokens of maxTokens) {
    const body = { model: MODEL, messages: [{ role: 'user', content }], max_tokens, temperature: 0, thinking: { type: 'disabled' } };
    const f = path.join(dir, SHA(JSON.stringify([DEFAULT_BASE, body])) + '.json');
    if (fs.existsSync(f)) {
      const response = json(f);
      if (typeof response.content === 'string') return response;
    }
  }
  return null;
}

function scoreCached(dir, q, prompt, historical = null) {
  const found = cachedText(dir, prompt, [1024, 2048]);
  if (historical && dir) assert.equal(found?.content, historical.hypothesis, `baseline prompt cache mismatch: ${q.question_id}`);
  const cached = found;
  if (!cached) return { status: historical ? 'archived-baseline-unverified' : 'no-exact-reader-cache' };
  const judge = historical?.judge ?? cachedText(dir,
    judgePrompt(q.question_type, q.question, String(q.answer), cached.content, q.question_id.endsWith('_abs')), [64])?.content;
  return { status: 'exact-reader-cache',
    correct: /^(yes|no)[.!]?$/i.test(judge?.trim() ?? '') ? /^yes/i.test(judge.trim()) : null,
    promptTokens: cached.usage?.prompt_tokens ?? null };
}

function validatePattern(q, { sid, all }, positive) {
  const sess = q.haystack_session_ids.indexOf(sid);
  assert.ok(sess >= 0 && (!positive || q.answer_session_ids?.includes(sid)), `bad source session ${q.question_id}/${sid}`);
  assert.ok(Array.isArray(all) && all.length && all.every(s => typeof s === 'string' && normalize(s)), `empty span ${q.question_id}`);
  const turns = q.haystack_sessions[sess].map(t => normalize(String(t.content)));
  assert.ok(turns.some(turn => all.every(part => turn.includes(normalize(part)))), `bad same-turn span ${q.question_id}/${sid}/${all.join('|')}`);
}

function tally(rows) {
  const out = {};
  for (const group of [...GROUPS, 'answerable']) {
    const subset = rows.filter(r => group === 'answerable' ? ['prior_wrong','prior_correct'].includes(r.group) : r.group === group);
    out[group] = { n: subset.length, replaced: subset.filter(r => r.replacementBytes > 0).length };
    for (const arm of ARMS) {
      const measurements = subset.map(r => r.arms[arm]);
      out[group][arm] = {
        evidenceComplete: measurements.filter(x => x.complete !== null).length ? measurements.filter(x => x.complete).length : null,
        evidenceUnits: measurements.filter(x => x.complete !== null).length ? measurements.reduce((n,x) => n + x.labels.length, 0) : null,
        distractorQuestions: group === 'abstain' ? measurements.filter(x => x.distractorIndexes.length).length : null,
        modelScored: measurements.filter(x => x.model.correct === true || x.model.correct === false).length,
        modelCorrect: measurements.some(x => typeof x.model.correct === 'boolean') ? measurements.filter(x => x.model.correct).length : null,
      };
    }
  }
  const target = out.answerable;
  const preservedControls = rows.filter(r => r.group === 'prior_correct').every(r => !r.arms.B.complete || r.arms.S.complete);
  out.evidenceGate = { minimumNetVsEachControl: 2, preservedControls,
    passed: target.n > 0 && target.S.evidenceComplete - target.B.evidenceComplete >= 2 &&
      target.S.evidenceComplete - target.N.evidenceComplete >= 2 && preservedControls };
  return out;
}

function run() {
  const [dataFile, baselineFile, labelsFile, output, cacheDir, packetsPath] = process.argv.slice(2);
  if (!dataFile || !baselineFile || !labelsFile || !output) throw Error('Usage: node scripts/eval/longmemeval-equal-byte.mjs DATA BASELINE LABELS OUTPUT [EXISTING_CACHE|-] [PRIVATE_PACKETS]');
  const data = fs.readFileSync(dataFile), baseline = fs.readFileSync(baselineFile), labels = fs.readFileSync(labelsFile);
  assert.equal(SHA(data), DATA_SHA);
  assert.equal(SHA(baseline), BASE_SHA);
  const b = JSON.parse(baseline), f = JSON.parse(labels);
  assert.ok(b.complete && b.results.length === 500 && b.protocol.model === MODEL && b.protocol.dataset === DATA_SHA);
  assert.equal(f.schema, 1);
  assert.ok(Array.isArray(f.cases) && f.cases.length && new Set(f.cases.map(x => x.qid)).size === f.cases.length);
  const ids = new Set(f.cases.map(x => x.qid));
  const questions = new Map(JSON.parse(data).filter(q => ids.has(q.question_id)).map(q => [q.question_id,q]));
  const cache = cacheDir === '-' ? undefined : cacheDir;
  const rows = [];
  const packets = [];
  for (const fixture of f.cases) {
    const q = questions.get(fixture.qid), historic = b.results.find(r => r.qid === fixture.qid);
    assert.ok(q && historic && q.question === historic.question);
    assert.ok(GROUPS.includes(fixture.group));
    assert.equal(q.question_id.endsWith('_abs'), fixture.group === 'abstain');
    if (fixture.group.startsWith('prior_')) {
      assert.equal(q.question_type, 'multi-session');
      assert.equal(historic.ok, fixture.group === 'prior_correct');
      assert.ok(fixture.units.length);
    }
    if (fixture.group === 'abstain') assert.equal(fixture.units.length, 0);
    for (const u of fixture.units) {
      assert.ok(typeof u.label === 'string' && u.alternatives?.length);
      for (const a of u.alternatives) validatePattern(q, a, true);
    }
    for (const a of fixture.forbiddenAssociations ?? []) validatePattern(q, a, false);
    const { locations, privacyFiltered } = buildCorpus(q);
    const a = makeArms(q, historic.retrieved_ids, locations);
    const prompts = Object.fromEntries(ARMS.map(name => [name, readerPrompt(q, a[name].text)]));
    assert.ok(ARMS.every(name => BYTES(prompts[name]) === BYTES(prompts.B) && !checkSecret(prompts[name])));
    if (packetsPath) packets.push({ qid: q.question_id, prompts });
    rows.push({ qid: q.question_id, group: fixture.group, historicOk: historic.ok, privacyFiltered,
      bytes: BYTES(a.B.text), promptBytes: BYTES(prompts.B), commonBytes: a.commonBytes, replacementBytes: a.replacementBytes,
      replaced: a.slots.map(s => ({ source: trace(s.source), control: s.control.rows.map(trace) })),
      arms: Object.fromEntries(ARMS.map(name => {
        const arm = a[name];
        const labels = fixture.units.filter(u => u.alternatives.some(p => surfaceMatch(arm.rows, p))).map(u => u.label);
        const distractorIndexes = (fixture.forbiddenAssociations ?? []).flatMap((p, i) => surfaceMatch(arm.rows, p) ? [i] : []);
        return [name, { complete: fixture.units.length ? labels.length === fixture.units.length : null, labels, distractorIndexes,
          padding: arm.padding, records: arm.rows.length, promptSHA256: SHA(prompts[name]),
          model: scoreCached(cache, q, prompts[name], name === 'B' ? historic : null) }];
      })),
    });
  }
  const report = { protocol: 'lme-equal-byte-v1', datasetSHA256: DATA_SHA, baselineSHA256: BASE_SHA,
    labelsSHA256: SHA(labels), implementationSHA256: SHA(fs.readFileSync(import.meta.filename)),
    dependenciesSHA256: Object.fromEntries([sourceURL, guardURL, rankURL, new URL('./model-lib.mjs',import.meta.url)].map(u => [path.basename(u.pathname),SHA(fs.readFileSync(u))])),
    modelNetworkRequests: 0, baselineCacheVerified: Boolean(cache), summary: tally(rows), rows };
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (packetsPath) fs.writeFileSync(packetsPath, JSON.stringify({ protocol: report.protocol, questions: packets }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(report.summary, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run();
