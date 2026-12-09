// II-P3 真实生产链路验收（外审启动令 §三 P3-G5 十二点 + TD-P2-01/02 前置门禁）——
// 形态同 iip2-realchain：真实 Server/Helper + 本地 mock 模型替身 + 真实 SQLite，保留实际权威数据库与事务结果断言。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encodeEvidenceIdentity, evidenceContentHash } from '../server/evidence-foundation.mjs';
import { encodeJobKey } from '../server/recall-utils.mjs';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const HELPER = fileURLToPath(new URL('../plugin/lib/extract-helper.mjs', import.meta.url));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); if (process.env.RC_KEEP !== '1') t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS = '/tmp/iip3-rc-ws';
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// mock LLM（形态同 realchain：按 tag 归属 + 可控响应 + 挂起窗口）
const hitsByTag = [];
let mockRespond = () => JSON.stringify({ choices: [{ message: { content: JSON.stringify([{ kind: 'fact', content: `替身结果 ${Date.now()}`, evidence_quote: '' }]) } }], usage: {} });
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    hitsByTag.push({ tag: currentTag, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: mockRespond() } }], usage: {} }));
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
mock.unref();
let mockPort = mock.address().port;
let currentTag = 'init';

async function spawnServer(dir) {
  writeConfigSource(dir, { allowRemote: true });
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rc3', version: '1' } } }) + '\n');
  await sleep(3000);
  return child;
}

async function dispatchTask(t, dir, { sid = 'session-iip3', rev, seqBase = 200, texts, tag, legacy = false } = {}) {
  currentTag = tag ?? `rc3-${rev}`;
  const items = (texts ?? ['II-P3 输入甲']).map((raw, i) => {
    const inputText = legacy ? raw : `[message_date=2026-12-10] ${raw}`;
    return { identity: encodeEvidenceIdentity(WS, sid, seqBase + i), seq: seqBase + i, rawHash: evidenceContentHash(raw), inputHash: evidenceContentHash(inputText), workspace: WS, inputText };
  });
  const job = legacy ? {
    sessionId: sid, rev: rev ?? new Date().toISOString(), date: '2026-12-10', cwd: WS,
    texts: items.map((i) => i.inputText),
    llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' },
  } : {
    protocol: 'ii-p2', sessionId: sid, rev: rev ?? new Date().toISOString(), date: '2026-12-10', cwd: WS,
    texts: items.map((i) => i.inputText),
    evidenceInputs: items.map(({ identity, seq, rawHash, inputHash, inputText, workspace }) => ({ identity, seq, rawHash, inputHash, inputText, workspace })),
    llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' },
  };
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobFile = path.join(jobsDir, `${job.sessionId}-${job.rev.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: job.sessionId, rev: job.rev, jobFile: path.basename(jobFile) }) + '\n');
  const deadline = Date.now() + 25000;
  let log = '';
  while (Date.now() < deadline) {
    log = auditLog(dir);
    if (log.includes(`"revision":"${job.rev}"`) && (log.includes('job_dispatched') || log.includes('evidence_gate_task_rejected'))) break;
    await sleep(400);
  }
  return { job, jobFile, rev: job.rev, items, log };
}

const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');
const dbq = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).all(...args); d.close(); return r; };
const db1 = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).get(...args); d.close(); return r; };

// ---------- TD-P2-01：协议登记查询异常 = unknown，不得获得旧协议自动放行资格 ----------
test('P3-TD-01 协议登记三态收口：权威表查询异常 → unknown 拒绝（外审 §二 TD-P2-01）', async (t) => {
  const dir = temp(t, 'iip3-td1-');
  // 无库文件的 MEM_DIR（权威表不存在——外审实验第三形态：查询异常后旧实现继续放行）
  const job = {
    sessionId: 'session-td1', rev: new Date().toISOString(), date: '2026-12-10', cwd: WS,
    texts: ['TD-01 旧协议形态输入'], // 无 protocol/inputSnapshot = 表面历史旧协议
    llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' },
  };
  const snap = path.join(dir, 'td1-job.json');
  fs.writeFileSync(snap, JSON.stringify(job), { mode: 0o600 });
  currentTag = 'TD-01';
  const code = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [HELPER, snap], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test' }, stdio: 'ignore' });
    ch.on('exit', (c) => resolve(c));
  });
  assert.equal(code, 3, '权威状态无法确认（unknown）→ helper 拒绝（exit 3），不获得旧协议自动放行');
  const rej = auditLog(dir).split('\n').filter((l) => l.includes('protocol_authority_unknown')).pop();
  assert.ok(rej, 'unknown 态拒绝审计在场（protocol_authority_unknown）');
  assert.equal(hitsByTag.filter((h) => h.tag === 'TD-01').length, 0, 'unknown 态零模型请求');
}, { timeout: 60_000 });

// ---------- TD-P2-01 对照：confirmed legacy 保留（表存在且无登记 → 正常放行） ----------
test('P3-TD-01b confirmed legacy 兼容保留：真实合法历史旧任务 Server 全链正常提炼（外审 §二 TD-P2-01 兼容性）', async (t) => {
  const dir = temp(t, 'iip3-td1b-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  currentTag = 'TD-01b';
  await dispatchTask(t, dir, { sid: 'session-td1b', texts: ['旧协议兼容输入：用户偏好简洁回复'], legacy: true, tag: 'TD-01b' });
  const d = Date.now() + 40000;
  let hit = null, doneRow = null;
  while (Date.now() < d) {
    hit = hitsByTag.filter((h) => h.tag === 'TD-01b').pop() ?? null;
    doneRow = db1(dir, "SELECT status FROM extract_jobs WHERE session_id='session-td1b'");
    if (hit && doneRow?.status === 'done') break;
    await sleep(500);
  }
  assert.ok(hit, '旧协议兼容任务正常外发提炼（confirmed legacy 放行）');
  assert.equal(doneRow?.status, 'done', '旧协议任务账本正常结算（兼容链路完整）');
  assert.ok(!auditLog(dir).includes('protocol_authority_unknown'), '无 unknown 拒绝（兼容形态不受 TD-01 影响）');
}, { timeout: 120_000 });

// ---------- TD-P2-02：ii-p2 必须具备完整可信执行身份（无 owner 不得跳过检查） ----------
test('P3-TD-02 ii-p2 执行身份完整性：无 owner 的 standalone 例外不适用于新协议（外审 §二 TD-P2-02）', async (t) => {
  const dir = temp(t, 'iip3-td2-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 先跑一个真实 ii-p2 任务（权威 manifest/快照/账本行真实在场），取其代次快照
  const { rev } = await dispatchTask(t, dir, { sid: 'session-td2', texts: ['身份完整性基线输入'], tag: 'TD-02-base' });
  const dW = Date.now() + 40000;
  let row = null;
  while (Date.now() < dW) {
    row = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', 'session-td2', rev);
    if (row?.status === 'done' || row?.status === 'failed') break;
    await sleep(500);
  }
  assert.ok(row, '基线任务终态（快照/manifest/账本行真实在场）');
  const workDir = path.join(dir, 'extraction-jobs', 'work');
  const snapFiles = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name === 'input.json') snapFiles.push(p); } })(workDir);
  assert.ok(snapFiles.length >= 1, '代次快照在场');
  const before = hitsByTag.length;
  // 无 LM_JOB_OWNER（standalone 形态）直接 spawn ii-p2 快照——assertLease 无 owner 直接 return 的历史例外不得适用于新协议
  const code = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [HELPER, snapFiles[0]], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test', LM_JOB_OWNER: '', LM_JOB_EPOCH: String(row ? 1 : 1) }, stdio: 'ignore' });
    ch.on('exit', (c) => resolve(c));
  });
  assert.equal(code, 3, 'ii-p2 无完整执行身份（owner 缺失）→ helper 拒绝（exit 3）');
  const rej = auditLog(dir).split('\n').filter((l) => l.includes('ii_p2_execution_identity_missing')).pop();
  assert.ok(rej, '执行身份缺失拒绝审计在场');
  await sleep(2000);
  assert.equal(hitsByTag.length, before, '身份缺失任务零新增模型请求');
}, { timeout: 120_000 });
