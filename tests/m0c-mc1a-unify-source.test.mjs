// MC-1A 最终收口定向测试（外审令「统一来源权威」最小定向验收五项）——真实生产入口 + 实际 SQLite。
// U1 历史兼容分支误撤反例：source=agent + 标签 + created_at + 账本在场 → 不得登记任务级撤销（A 反例）。
// U2 摘要来源匹配反例：staleSum 改 provenance 权威——provenance=撤销源的真摘要失效、tags 指向撤销源的独立来源摘要不误伤（B 反例）。
// U3 可信 provenance 缺少标签仍能正确撤销。
// U4 合法历史兼容对照：auto-extract + 唯一标签 + 账本在场 → derived 登记不回归。
// U5 scope=all/dormant 实际召回不返回已失效摘要。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const jobKeyB64 = (sid, rev) => Buffer.from(JSON.stringify([String(sid), String(rev)])).toString('base64url');
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');

function makeRpc(child) {
  let nextId = 100;
  const pend = new Map();
  child.stdout.setEncoding('utf8');
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; try { const m = JSON.parse(line); const p = pend.get(m.id); if (p) { pend.delete(m.id); p(m); } } catch {} } });
  child.on('exit', () => { for (const [id, p] of pend) { pend.delete(id); p({ __dead: 'server exited' }); } });
  const request = (method, params, id, tmo) => new Promise((resolve) => { pend.set(id, (m) => resolve(m)); setTimeout(() => { if (pend.has(id)) { pend.delete(id); resolve({ __timeout: method }); } }, tmo); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  return {
    call(name, args = {}, tmo = 30000) { return request('tools/call', { name, arguments: args }, nextId++, tmo); },
    init(tmo = 20000) { return request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc1a-final', version: '1' } }, 1, tmo); },
  };
}
async function spawnServer(t, dir, env = {}) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const rpc = makeRpc(child);
  await rpc.init();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { child, rpc };
}
const rpcText = (m) => m?.result?.content?.[0]?.text ?? (m?.error ? `ERR:${JSON.stringify(m.error).slice(0, 120)}` : JSON.stringify(m ?? {}).slice(0, 120));
const seedTask = (dir, sid, rev, status = 'running') => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?, ?, ?, 1, 'srv-final', 1, ?, 0, 0, ?)")
    .run(sid, rev, status, new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
  d.close();
};
// 行构造：source 可指定；tags 可指定；provenance 可指定（sourceTask 与 tags 的 session 可不同——B 反例形态）
const seedRow = (dir, { sid, rev, content, source = 'auto-extract', tags, provSid = null, provRev = null, status = 'active', kind = 'fact' }) => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  const t = tags ?? `auto,session:${sid}`;
  const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?)").run(kind, content, t, source, status, rev, new Date().toISOString());
  const id = Number(info.lastInsertRowid);
  if (provSid && provRev) d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, ?, ?, ?)").run(id, provSid, provRev, JSON.stringify([{ message_index: 1, text: content }]));
  d.close();
  return id;
};

// U1 · 历史兼容分支误撤反例（外审 A 夹具）：source=agent + 标签 + created_at 匹配 + 账本在场 → 不得登记任务级撤销
test('U1 agent 来源行不得凭标签+created_at+账本在场登记任务级撤销（victim 不被错撤）', async (t) => {
  const dir = temp(t, 'lm-mc1aU1-');
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 'victim', REV); // victim/r3 账本存在且 running
  const id = seedRow(dir, { sid: 'victim', rev: REV, content: 'U1 agent 行（伪标签指向 victim）', source: 'agent', tags: 'auto,session:victim' }); // 无 provenance
  await a.rpc.call('memory_forget', { id, reason: 'U1 遗忘 agent 行' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const revV = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('victim', REV)}`);
  const jobV = d.prepare("SELECT status FROM extract_jobs WHERE session_id='victim' AND revision=?").get(REV);
  const sup = d.prepare("SELECT COUNT(*) n FROM suppression WHERE hash=(SELECT substr('x',1,0))").get(); // 占位不判
  d.close();
  assert.ok(!revV, `U1：victim 来源撤销不得登记（实际 ${JSON.stringify(revV)}）`);
  assert.equal(jobV?.status, 'running', `U1：victim 任务不被错撤（实际 ${JSON.stringify(jobV)}）`);
  // 内容级 suppression 仍生效（边界保留）
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const supCount = d2.prepare('SELECT COUNT(*) n FROM suppression').get().n;
  d2.close();
  assert.ok(supCount >= 1, 'U1：内容级 suppression 保留（边界不虚撤任务级）');
}, { timeout: 60_000 });

// U2 · 摘要来源匹配反例（外审 B 夹具）：撤销 src/r4 —— provenance=src/r4 的真摘要失效，tags 指向 src 的独立来源摘要不误伤
test('U2 摘要来源 provenance 权威：provenance=撤销源的真摘要失效（含 dormant），tags 指向撤销源的独立来源不误伤', async (t) => {
  const dir = temp(t, 'lm-mc1aU2-');
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 'src', REV);   // 撤销源任务 src/r4
  seedTask(dir, 'other', REV); // 独立来源任务 other/r4
  const srcFactId = seedRow(dir, { sid: 'src', rev: REV, content: 'U2 src 任务被遗忘事实' }); // provenance=src/REV
  // 摘要 A：provenance=src/r4（真摘要），tags 指向 other（标签误导），dormant
  const sumA = seedRow(dir, { sid: 'other', rev: REV, content: 'U2 摘要A provenance指向src', source: 'auto-extract', kind: 'episode', tags: 'summary,session:other', provSid: 'src', provRev: REV, status: 'dormant' });
  // 摘要 B：provenance=other/r4（独立来源），tags 指向 src（标签误导），active
  const sumB = seedRow(dir, { sid: 'src', rev: REV, content: 'U2 摘要B provenance指向other', source: 'auto-extract', kind: 'episode', tags: 'summary,session:src', provSid: 'other', provRev: REV, status: 'active' });
  await a.rpc.call('memory_forget', { id: srcFactId, reason: 'U2 撤销 src/r4' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const aRow = d.prepare('SELECT status FROM memories WHERE id=?').get(sumA);
  const bRow = d.prepare('SELECT status FROM memories WHERE id=?').get(sumB);
  d.close();
  assert.equal(aRow?.status, 'deleted', `U2：真摘要（provenance=src/r4）失效——含 dormant（实际 ${JSON.stringify(aRow)}）`);
  assert.equal(bRow?.status, 'active', `U2：独立来源摘要（provenance=other/r4）不误伤（实际 ${JSON.stringify(bRow)}）`);
}, { timeout: 60_000 });

// U3 · 可信 provenance 缺少标签仍能正确撤销
test('U3 可信 provenance 缺少标签：撤销正确登记 + 账本终态', async (t) => {
  const dir = temp(t, 'lm-mc1aU3-');
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 'src', REV);
  const id = seedRow(dir, { sid: 'src', rev: REV, content: 'U3 无标签但有可信provenance的行', source: 'auto-extract', tags: 'auto', provSid: 'src', provRev: REV }); // tags 无 session 标签
  await a.rpc.call('memory_forget', { id, reason: 'U3 遗忘' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const revS = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('src', REV)}`);
  const job = d.prepare("SELECT status FROM extract_jobs WHERE session_id='src' AND revision=?").get(REV);
  d.close();
  assert.ok(revS, 'U3：可信 provenance 缺标签仍正确登记撤销');
  assert.equal(job?.status, 'failed', `U3：来源任务正确终态（实际 ${JSON.stringify(job)}）`);
}, { timeout: 60_000 });

// U4 · 合法历史兼容对照：auto-extract + 唯一标签 + 账本在场（无 provenance）→ derived 登记不回归
test('U4 合法历史兼容对照：auto-extract 行唯一标签+账本在场 → 任务级撤销登记（不回归）', async (t) => {
  const dir = temp(t, 'lm-mc1aU4-');
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 's-hist', REV);
  const id = seedRow(dir, { sid: 's-hist', rev: REV, content: 'U4 历史自动提炼行（无 provenance）', source: 'auto-extract', tags: 'auto,session:s-hist' }); // 无 provenance
  await a.rpc.call('memory_forget', { id, reason: 'U4 遗忘历史行' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const revH = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('s-hist', REV)}`);
  const job = d.prepare("SELECT status FROM extract_jobs WHERE session_id='s-hist' AND revision=?").get(REV);
  d.close();
  assert.ok(revH, 'U4：历史兼容（auto-extract+唯一标签+账本在场）正确登记');
  assert.equal(job?.status, 'failed', `U4：来源任务终态处置（实际 ${JSON.stringify(job)}）`);
  const conf = JSON.parse(revH.value).confidence;
  assert.equal(conf, 'derived', `U4：登记置信=derived（实际 ${conf}）`);
}, { timeout: 60_000 });

// U5 · scope=all 及 dormant 实际召回不返回已失效摘要
test('U5 scope=all 与 dormant 召回不返回已失效摘要（真实 memory_list/recall 入口）', async (t) => {
  const dir = temp(t, 'lm-mc1aU5-');
  const a = await spawnServer(t, dir);
  const REV = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 's-u5', REV);
  const factId = seedRow(dir, { sid: 's-u5', rev: REV, content: 'U5 被遗忘源事实' });
  const sumId = seedRow(dir, { sid: 's-u5', rev: REV, content: 'U5 同任务休眠摘要（将失效）', kind: 'episode', tags: 'summary,session:s-u5', status: 'dormant' });
  await a.rpc.call('memory_forget', { id: factId, reason: 'U5 遗忘' });
  // 失效后实际召回：memory_list scope=all（active+dormant 全量）不得含失效摘要
  const listText = rpcText(await a.rpc.call('memory_list', { scope: 'all', limit: 50 }));
  assert.ok(!listText.includes('U5 同任务休眠摘要'), `U5：scope=all 召回不含已失效摘要`);
  const recallText = rpcText(await a.rpc.call('memory_recall', { query: 'U5 同任务休眠摘要' }));
  assert.ok(!recallText.includes('U5 同任务休眠摘要'), `U5：recall 不返回已失效摘要（${recallText.slice(0, 60)}）`);
  // dormant 馆（scope=dormant）同样不含
  const dormText = rpcText(await a.rpc.call('memory_list', { scope: 'dormant', limit: 50 }));
  assert.ok(!dormText.includes('U5 同任务休眠摘要'), 'U5：dormant 馆不含已失效摘要');
}, { timeout: 60_000 });
