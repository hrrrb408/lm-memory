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
let mockRespond = () => JSON.stringify([{ kind: 'fact', content: `替身结果 ${Date.now()}`, evidence_quote: '' }]); // LLM content 真实形态=纯 JSON 数组文本（mock handler 仅包响应壳——双层包装曾致 items 解析不稳定）
let holdRequests = false;
let holdFromN = 1;
const tagReqCount = {};
const heldResponses = [];
const releaseHeld = () => { for (const res of heldResponses.splice(0)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: mockRespond() } }], usage: {} })); } };
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const n = (tagReqCount[currentTag] = (tagReqCount[currentTag] ?? 0) + 1);
    hitsByTag.push({ tag: currentTag, body, seq: n });
    if (holdRequests && n >= holdFromN) { heldResponses.push(res); return; }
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
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3000);
  return child;
}
// MCP RPC（G5-11 手工写入路径——Agent remember 工具真实调用）
const rpc = (child, method, params) => new Promise((resolve) => {
  const id = Math.floor(Math.random() * 1e6);
  const on = (d) => { const s = String(d); for (const line of s.split('\n').filter(Boolean)) { try { const j = JSON.parse(line); if (j.id === id) { child.stdout.off('data', on); resolve(j); } } catch {} } };
  child.stdout.on('data', on);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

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

// ==================== P3-G5 真实生产链路验收十二点（外审启动令 §三） ====================

// G5-1/2/5/12：合法新协议任务成功提交 + 依赖完整持久化 + 来源关系供 III + 回执账本正常结算
test('P3-G5-1/2/5/12 合法新协议提交：有效记忆+权威依赖全集原子持久化+字段完整+账本 done 回执清理', async (t) => {
  const dir = temp(t, 'iip3-g1-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iip3-legal';
  const { rev, items } = await dispatchTask(t, dir, { sid, texts: ['合法提交输入甲', '合法提交输入乙'], tag: 'G5-1' });
  // 等待提交与结算（真实生产链：helper 候选 → ingest → 复检 → 提交+deps → settle done）
  const d = Date.now() + 45000;
  let doneRow = null, mems = [], deps = [], man = null;
  while (Date.now() < d) {
    doneRow = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    mems = dbq(dir, "SELECT id, kind, content, status FROM memories WHERE source='auto-extract' AND status='active'");
    man = db1(dir, 'SELECT epoch, manifest_hash, entries FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
    deps = man ? dbq(dir, 'SELECT memory_id, evidence_identity, job_id, epoch, manifest_hash FROM memory_evidence_deps WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev)) : [];
    if (doneRow?.status === 'done' && mems.length >= 1 && deps.length >= 1) break;
    await sleep(500);
  }
  assert.equal(doneRow?.status, 'done', 'G5-12 账本正常结算 done');
  assert.ok(mems.length >= 1, 'G5-1 合法新协议任务提交有效记忆（隔离门禁解除——不再一律隔离）');
  assert.ok(man, '权威 manifest 在场');
  const manIds = JSON.parse(man.entries).map((e) => e.identity).sort();
  assert.equal(manIds.length, 2, 'manifest 全集 2 条');
  // G5-2/G5-3：每条有效记忆的依赖=manifest 全集（不是候选自报 evidence 子集）
  for (const m of mems) {
    const md = deps.filter((r) => r.memory_id === m.id).map((r) => r.evidence_identity).sort();
    assert.deepEqual(md, manIds, `G5-2 记忆 ${m.id} 依赖边=manifest 全集（权威依赖不因自报缩小）`);
  }
  // G5-5：依赖边字段完整（供 III 派生失效接管：job_id/epoch/manifest_hash 均在场且正确）
  for (const r of deps) {
    assert.equal(r.job_id, encodeJobKey(sid, rev), 'G5-5 deps job_id 绑定任务');
    assert.equal(r.epoch, 1, 'G5-5 deps epoch 绑定代次');
    assert.equal(r.manifest_hash, man.manifest_hash, 'G5-5 deps manifest_hash 绑定清单');
  }
  // G5-12：回执清理（结算后删回执）
  const receiptsDir = path.join(dir, 'extraction-jobs', 'receipts');
  const rcLeft = fs.existsSync(receiptsDir) ? fs.readdirSync(receiptsDir).filter((x) => x.endsWith('.json')) : [];
  assert.equal(rcLeft.length, 0, 'G5-12 结算后回执清理');
}, { timeout: 120_000 });

// G5-3：空自报引用不能减少权威依赖（候选 evidence 追溯列≠依赖判定）
test('P3-G5-3 空自报引用不减少权威依赖：单候选（无 evidence 字段贡献）deps 仍=manifest 全集', async (t) => {
  const dir = temp(t, 'iip3-g3-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const prevRespond = mockRespond;
  mockRespond = () => JSON.stringify([{ kind: 'fact', content: '单候选无引用贡献' }]); // 候选无 evidence_quote（纯数组文本形态）
  try {
    const sid = 'session-iip3-emptyref';
    const { rev } = await dispatchTask(t, dir, { sid, texts: ['空自报输入甲', '空自报输入乙'], tag: 'G5-3' });
    const d = Date.now() + 45000;
    let deps = [], man = null, mems = [];
    while (Date.now() < d) {
      man = db1(dir, 'SELECT entries FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
      mems = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'");
      deps = man ? dbq(dir, 'SELECT memory_id, evidence_identity FROM memory_evidence_deps WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev)) : [];
      if (mems.length >= 1 && deps.length >= 1) break;
      await sleep(500);
    }
    assert.ok(mems.length >= 1, '单候选提交');
    const manIds = JSON.parse(man.entries).map((e) => e.identity).sort();
    for (const m of mems) {
      const md = deps.filter((r) => r.memory_id === m.id).map((r) => r.evidence_identity).sort();
      assert.deepEqual(md, manIds, '空自报引用下 deps 仍=manifest 全集（2 条——不因自报缩小）');
    }
  } finally { mockRespond = prevRespond; }
}, { timeout: 120_000 });

// G5-4：遗忘先成功提交 → 迟到候选拒绝（两条路径：done 后 fencing 拒 + running 期事务内复检拒绝）+ 已合法完成的提交不取消
test('P3-G5-4 遗忘先提交后迟到候选拒绝（evidence_revoked 终态）+ 已提交记忆不回滚', async (t) => {
  const dir = temp(t, 'iip3-g4-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iip3-forget';
  // 阶段1：任务 A 完成合法提交（先取得事务权威——done 结算）
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['先提交后遗忘输入'], tag: 'G5-4a' });
  const d = Date.now() + 45000;
  let mems = [];
  while (Date.now() < d) {
    mems = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'");
    const st = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (mems.length >= 1 && st?.status === 'done') break;
    await sleep(500);
  }
  assert.ok(mems.length >= 1, '先取得事务权威的合法提交在场');
  const before = mems.length;
  // 阶段2：遗忘（来源撤销权威——evidence 表权威）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=?').run(new Date().toISOString(), sid);
  fdb.close();
  // 阶段3：done 后迟到候选注入（队列残留形态）——fencing（done 非合法执行身份）或复检拒绝，任一路径均零有效
  const doneRow = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-late-forget-done', sessionId: sid, date: '2026-12-10', kind: 'fact', content: '迟到候选（done 后）不得成为有效记忆', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: doneRow.owner, epoch: doneRow.lease_epoch }) + '\n');
  const dL = Date.now() + 30000;
  let lateRejected = false;
  while (Date.now() < dL) {
    const lg = auditLog(dir);
    if (lg.includes('candidate_fenced') || lg.includes('candidate_evidence_revoked_rejected')) { lateRejected = true; break; }
    await sleep(500);
  }
  assert.ok(lateRejected, 'done 后迟到候选被拒（fencing 或复检——零有效语义达成）');
  assert.ok(!dbq(dir, "SELECT id FROM memories WHERE content LIKE '%迟到候选（done 后）%'").length, 'done 后迟到候选未入库');
  // 阶段4（核心·mc0-19 底线 2）：任务 running 期间（候选已发布、消费前）撤销 → 事务内复检拒绝（evidence_revoked）
  holdRequests = true; holdFromN = 2; // facts 放行（候选发布）、summary 挂起——制造「候选已发布未消费+任务 running」窗口
  const rev2 = new Date(Date.now() + 2000).toISOString();
  currentTag = 'G5-4b';
  await dispatchTask(t, dir, { sid, rev: rev2, texts: ['先提交后遗忘输入'], tag: 'G5-4b', seqBase: 300 }); // 同来源新任务（证据登记幂等，manifest 重建）
  const dH = Date.now() + 30000;
  while (Date.now() < dH && hitsByTag.filter((h) => h.tag === 'G5-4b').length < 2) await sleep(300);
  assert.ok(hitsByTag.filter((h) => h.tag === 'G5-4b').length >= 2, 'facts 已放行（候选已发布）、summary 已挂起（撤销窗口就绪）');
  // 撤销本任务（G5-4b）的 manifest 依赖——窗口内执行（候选已发布未消费、任务 running）
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=? AND seq>=300').run(new Date().toISOString(), sid);
  fdb2.close();
  holdRequests = false;
  releaseHeld(); // helper 完成后候选被 ingest 消费时复检命中撤销
  const d2 = Date.now() + 45000;
  let rej = null;
  while (Date.now() < d2) {
    rej = auditLog(dir).split('\n').filter((l) => l.includes('candidate_evidence_revoked_rejected')).pop() ?? null;
    if (rej) break;
    await sleep(500);
  }
  assert.ok(rej, '事务内复检拒绝审计在场（candidate_evidence_revoked_rejected——撤销权威独立于行态）');
  await sleep(3000);
  const lateMems = dbq(dir, "SELECT id, content FROM memories WHERE source='auto-extract' AND status='active'");
  assert.equal(lateMems.length, before, '撤销后零有效记忆新增（阶段4 候选全部拒绝——数量=阶段1 基线）');
  // 已合法完成的提交不取消（事务序——不强制回滚先权威提交）
  const stillActive = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'");
  assert.equal(stillActive.length, before, '先取得事务权威的合法提交保持有效（不强制取消）');
  holdFromN = 1; delete tagReqCount['G5-4b'];
}, { timeout: 150_000 });

// G5-6：直接来源及 alias 继承撤销
test('P3-G5-6 直接来源及 alias 继承撤销 → 提交前复检拒绝（零有效记忆）', async (t) => {
  const dir = temp(t, 'iip3-g6-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iip3-revoke';
  const { rev, items } = await dispatchTask(t, dir, { sid, texts: ['将被直接撤销的输入', '将被继承撤销的输入'], tag: 'G5-6a' });
  const d = Date.now() + 45000;
  let man = null;
  while (Date.now() < d) {
    man = db1(dir, 'SELECT manifest_hash FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
    if (man) break;
    await sleep(500);
  }
  assert.ok(man, 'manifest 在场（证据登记完成）');
  const before = hitsByTag.length;
  // 直接撤销 seq 200 + alias 继承撤销 seq 201（fork-seed 夹具形态——同 realchain F3-5 口径）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE seq=? AND session_id=?').run(new Date().toISOString(), 200, sid);
  const aliasTarget = fdb.prepare('SELECT identity FROM evidence WHERE seq=201 AND session_id=?').get(sid).identity;
  const origin = encodeEvidenceIdentity(WS, 'session-origin-g6', 1);
  const ts = new Date().toISOString();
  fdb.prepare('INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, revoked_at, registered_at) VALUES (?,?,?,?,?,1,?,?)').run(origin, WS, 'session-origin-g6', 1, evidenceContentHash('origin'), ts, ts);
  fdb.prepare('INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)').run(aliasTarget, origin, 'fork-seed', 'parentSession-header', ts);
  fdb.close();
  // 重放同任务候选（同一 manifest——复检发现直接撤销+继承撤销）
  const jobRow = db1(dir, 'SELECT owner, lease_epoch, status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
  const cand = { eid: 'h-g6-replay', sessionId: sid, date: '2026-12-10', kind: 'fact', content: '撤销后重放候选', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: jobRow.owner, epoch: jobRow.lease_epoch };
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify(cand) + '\n');
  const d2 = Date.now() + 30000;
  let rej = null;
  while (Date.now() < d2) {
    rej = auditLog(dir).split('\n').filter((l) => l.includes('candidate_evidence_revoked_rejected')).pop() ?? null;
    if (rej) break;
    await sleep(500);
  }
  assert.ok(rej, '撤销（直接+继承）→ 事务内拒绝审计在场');
  await sleep(3000);
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, 0, '撤销后零有效记忆新增');
}, { timeout: 120_000 });

// G5-7：缺失/不一致 manifest 拒绝
test('P3-G5-7 manifest 不一致（篡改 content binding）与缺失（权威破坏）→ 拒绝终态零记忆', async (t) => {
  const dir = temp(t, 'iip3-g7-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iip3-broken';
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['权威破坏场景输入'], tag: 'G5-7a' });
  const d = Date.now() + 45000;
  let man = null;
  while (Date.now() < d) {
    man = db1(dir, 'SELECT manifest_hash FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
    if (man) break;
    await sleep(500);
  }
  assert.ok(man, '基线 manifest 在场');
  const before = hitsByTag.length;
  // 场景1：不一致——篡改 evidence content binding
  let fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("UPDATE evidence SET content_hash='tampered-binding' WHERE session_id=?").run(sid);
  fdb.close();
  const jobRow = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
  const mkCand = (eid) => JSON.stringify({ eid, sessionId: sid, date: '2026-12-10', kind: 'fact', content: `权威破坏候选 ${eid}`, tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: jobRow.owner, epoch: jobRow.lease_epoch });
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), mkCand('h-g7-mismatch') + '\n');
  const d2 = Date.now() + 30000;
  let failed = null;
  while (Date.now() < d2) {
    failed = auditLog(dir).split('\n').filter((l) => l.includes('candidate_evidence_authority_failed')).pop() ?? null;
    if (failed) break;
    await sleep(500);
  }
  assert.ok(failed, '不一致 manifest → 拒绝审计在场（candidate_evidence_authority_failed）');
  // 场景2：缺失——删 manifest 行（外部权威破坏），同 session 证据登记仍在 → 不得降级旧协议
  fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('DELETE FROM trusted_manifests WHERE job_id=?').run(encodeJobKey(sid, rev));
  fdb.close();
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), mkCand('h-g7-missing') + '\n');
  const d3 = Date.now() + 30000;
  let missing = null;
  while (Date.now() < d3) {
    missing = auditLog(dir).split('\n').filter((l) => l.includes('candidate_evidence_authority_missing')).pop() ?? null;
    if (missing) break;
    await sleep(500);
  }
  assert.ok(missing, 'manifest 缺失（证据登记在场）→ 拒绝审计在场（candidate_evidence_authority_missing——不降级旧协议）');
  await sleep(3000);
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, 0, '权威破坏全程零有效记忆');
}, { timeout: 150_000 });

// G5-8：错误 owner/epoch/租约 → 拒绝且零全局持久化副作用（M0-B fencing 继承——复检之前）
test('P3-G5-8 错误 owner/epoch/无效租约候选 → fencing 拒绝零全局副作用', async (t) => {
  const dir = temp(t, 'iip3-g8-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iip3-badid';
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['身份错误场景输入'], tag: 'G5-8a' });
  const d = Date.now() + 45000;
  let row = null;
  while (Date.now() < d) {
    row = db1(dir, 'SELECT owner, lease_epoch, status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (row) break;
    await sleep(500);
  }
  assert.ok(row, '账本行在场');
  // 基线：等待基线任务合法候选提交完成（gate 解除后合法候选正常入库——采样作为伪造注入前的对照基线）
  let baselineMemN = 0;
  const dB = Date.now() + 40000;
  while (Date.now() < dB) {
    baselineMemN = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length;
    const st = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (st?.status === 'done' && baselineMemN >= 1) break;
    await sleep(500);
  }
  const mk = (eid, owner, epoch) => JSON.stringify({ eid, sessionId: sid, date: '2026-12-10', kind: 'fact', content: `身份错误候选 ${eid}`, tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner, epoch });
  const pend = path.join(dir, 'pending-memories.jsonl');
  fs.appendFileSync(pend, mk('h-g8-wrongowner', 'srv-wrong-owner', row.lease_epoch) + '\n');
  fs.appendFileSync(pend, mk('h-g8-staleepoch', row.owner, 99) + '\n');
  const d2 = Date.now() + 30000;
  let fenced = 0;
  while (Date.now() < d2) {
    fenced = auditLog(dir).split('\n').filter((l) => l.includes('candidate_fenced')).length;
    if (fenced >= 2) break;
    await sleep(500);
  }
  assert.ok(fenced >= 2, '错误 owner + 旧代次候选均被 fencing 拒绝（candidate_fenced×2）');
  await sleep(3000);
  const memsNow = dbq(dir, "SELECT id, content FROM memories WHERE source='auto-extract' AND status='active'");
  assert.equal(memsNow.length, baselineMemN, '伪造身份候选零有效记忆新增（基线合法提交数不变）');
  assert.ok(memsNow.every((m) => !String(m.content).includes('身份错误候选')), '伪造候选内容未入库');
  assert.equal(dbq(dir, "SELECT key FROM meta WHERE key LIKE 'cand:h-g8-%'").length, 0, '错误身份候选零 cand 处置标记（fenced 拒绝零持久化——M0-B 语义）');
  assert.ok(auditLog(dir).includes('candidate_fenced'), 'fenced 审计在场');
}, { timeout: 120_000 });

// G5-9：记忆与依赖写入之间故障 → 原子回滚零残留 → 故障解除后重放成功
test('P3-G5-9 deps 写入故障 → 事务原子回滚（记忆零残留）→ 故障解除重放成功', async (t) => {
  const dir = temp(t, 'iip3-g9-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iip3-fault';
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['原子回滚场景输入'], tag: 'G5-9a' });
  const d = Date.now() + 45000;
  let row = null, man = null;
  while (Date.now() < d) {
    row = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    man = db1(dir, 'SELECT manifest_hash, entries FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
    if (row && man) break;
    await sleep(500);
  }
  assert.ok(row && man, '基线在场（候选尚未消费——回执在等 settling）');
  // 故障注入：deps 表阻断触发器（真实 SQLite 层故障——deps INSERT 抛错 → 事务 ROLLBACK）
  let fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.exec("CREATE TRIGGER memory_evidence_deps_fault BEFORE INSERT ON memory_evidence_deps BEGIN SELECT RAISE(ABORT, 'fault-injection-deps'); END;");
  fdb.close();
  const cand = JSON.stringify({ eid: 'h-g9-fault', sessionId: sid, date: '2026-12-10', kind: 'fact', content: '原子回滚验证候选', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: row.owner, epoch: row.lease_epoch });
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), cand + '\n');
  const d2 = Date.now() + 30000;
  let rolled = 0;
  while (Date.now() < d2) {
    rolled = dbq(dir, "SELECT id FROM memories WHERE content LIKE '%原子回滚验证候选%'").length;
    if (Date.now() > d2 - 1000 || rolled > 0) break;
    await sleep(800);
  }
  await sleep(2000);
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE content LIKE '%原子回滚验证候选%'").length, 0, 'deps 故障 → 事务回滚 → 记忆零残留（不允许记忆有效但来源未登记）');
  assert.equal(dbq(dir, 'SELECT memory_id FROM memory_evidence_deps').length, 0, 'deps 零残留');
  // 故障解除 → 重放成功（原子持久化达成）
  fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.exec('DROP TRIGGER memory_evidence_deps_fault');
  fdb.close();
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), cand + '\n');
  const d3 = Date.now() + 30000;
  let ok = false;
  while (Date.now() < d3) {
    ok = dbq(dir, "SELECT id FROM memories WHERE content LIKE '%原子回滚验证候选%' AND status='active'").length >= 1;
    if (ok) break;
    await sleep(500);
  }
  assert.ok(ok, '故障解除后重放提交成功');
  const m = db1(dir, "SELECT id FROM memories WHERE content LIKE '%原子回滚验证候选%'");
  const depN = dbq(dir, 'SELECT evidence_identity FROM memory_evidence_deps WHERE memory_id=?', m.id).length;
  assert.equal(depN, JSON.parse(man.entries).length, '重放提交 deps=manifest 全集（原子持久化达成）');
}, { timeout: 150_000 });

// G5-10：重启恢复及幂等重放
test('P3-G5-10 重启恢复：已提交记忆/依赖读回一致 + 同候选重放幂等（零重复）', async (t) => {
  const dir = temp(t, 'iip3-g10-');
  let child = await spawnServer(dir);
  const sid = 'session-iip3-restart';
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['重启恢复输入'], tag: 'G5-10a' });
  const d = Date.now() + 45000;
  let mems = [], deps = [], doneRow = null;
  while (Date.now() < d) {
    doneRow = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    mems = dbq(dir, "SELECT id, content FROM memories WHERE source='auto-extract' AND status='active'");
    deps = dbq(dir, 'SELECT memory_id, evidence_identity FROM memory_evidence_deps');
    if (doneRow?.status === 'done' && mems.length >= 1 && deps.length >= 1) break;
    await sleep(500);
  }
  assert.ok(mems.length >= 1 && deps.length >= 1, '重启前提交在场');
  const beforeM = mems.length, beforeD = deps.length;
  child.kill('SIGKILL');
  await sleep(1500);
  child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(4000);
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, beforeM, '重启后记忆读回一致');
  assert.equal(dbq(dir, 'SELECT memory_id, evidence_identity FROM memory_evidence_deps').length, beforeD, '重启后依赖读回一致');
  // 幂等重放（同 eid 候选二次提交——cand:eid 契约）
  const jobRow = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
  const orig = db1(dir, 'SELECT key FROM meta WHERE key LIKE ?', 'cand:%');
  const replayEid = orig ? orig.key.slice(5) : 'h-unknown';
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: replayEid, sessionId: sid, date: '2026-12-10', kind: 'fact', content: '重放候选', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: jobRow.owner, epoch: jobRow.lease_epoch }) + '\n');
  await sleep(12000);
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, beforeM, '幂等重放零重复记忆（cand:eid 契约）');
  assert.equal(dbq(dir, 'SELECT memory_id, evidence_identity FROM memory_evidence_deps').length, beforeD, '幂等重放零重复依赖');
}, { timeout: 150_000 });

// G5-11：正常旧协议及手工写入无回归
test('P3-G5-11 旧协议全链无回归 + Agent 手工写入（MCP remember）无回归', async (t) => {
  const dir = temp(t, 'iip3-g11-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 旧协议全链（confirmed legacy——无 manifest 无 evidence 登记 → 既有提交路径）
  await dispatchTask(t, dir, { sid: 'session-iip3-legacy', texts: ['旧协议无回归输入：用户偏好深色主题'], legacy: true, tag: 'G5-11a' });
  const d = Date.now() + 45000;
  let legacyMems = [];
  while (Date.now() < d) {
    legacyMems = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND tags LIKE '%session:session-iip3-legacy%' AND status='active'");
    if (legacyMems.length >= 1) break;
    await sleep(500);
  }
  assert.ok(legacyMems.length >= 1, '旧协议候选直通为有效记忆（无回归）');
  assert.equal(dbq(dir, 'SELECT memory_id FROM memory_evidence_deps').length, 0, '旧协议提交不产生依赖边（历史兼容形态——deps 仅 II-P3 复检通过件）');
  // 手工写入（Agent remember——无 jobFence 路径）
  const r = await rpc(child, 'tools/call', { name: 'memory_remember', arguments: { kind: 'preference', content: '手工写入无回归验证：回复保持简洁' } });
  const ok = String(r?.result?.content?.[0]?.text ?? '').includes('已') || String(r?.result?.content?.[0]?.text ?? '').includes('记');
  assert.ok(ok || r?.result, '手工 remember 工具调用成功');
  const d2 = Date.now() + 10000;
  let hand = 0;
  while (Date.now() < d2) {
    hand = dbq(dir, "SELECT id FROM memories WHERE source='agent' AND status='active' AND content LIKE '%手工写入无回归验证%'").length;
    if (hand >= 1) break;
    await sleep(500);
  }
  assert.equal(hand, 1, '手工写入落库（无 jobFence 路径不受 II-P3 复检影响）');
}, { timeout: 120_000 });

// ==================== P3-FIX-1/2 独立外审最小收口（先红灯后实现） ====================
import { manifestHashOf, snapshotIdOf } from '../server/evidence-foundation.mjs';

// 构造完全自洽的指定代次 manifest 行（快照+清单按规范公式生成——绿灯后须过 FIX-2 完整验证）
function craftManifestRow(fdb, { jobId, epoch, entries, scope = 'extract' }) {
  const snapshotId = snapshotIdOf(scope, entries);
  const manifestHash = manifestHashOf({ jobId, epoch, snapshotId, scope, entries });
  fdb.prepare("INSERT OR REPLACE INTO evidence_snapshots (snapshot_id, scope, entries, snapshot_hash, created_at) VALUES (?,?,?,?,?)")
    .run(snapshotId, scope, JSON.stringify(entries), snapshotId, new Date().toISOString());
  fdb.prepare("INSERT OR REPLACE INTO trusted_manifests (job_id, epoch, snapshot_id, scope, entries, manifest_hash, created_at) VALUES (?,?,?,?,?,?,?)")
    .run(jobId, epoch, snapshotId, scope, JSON.stringify(entries), manifestHash, new Date().toISOString());
  return { snapshotId, manifestHash };
}

// FIX-1 验收 A：同 Job 两个合法执行代次并存 → 当前代次正确提交且 deps 仅来自当前权威清单
test('P3-FIX-1A 双代次并存：当前代次（epoch2）候选正确提交且 deps 仅来自当前权威清单（外审 §五 A）', async (t) => {
  const dir = temp(t, 'iip3-fix1a-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-fix1a';
  // 基线：epoch1 派发（manifest epoch1 建立；候选提交与否不影响——两种历史形态都成立）
  const { rev } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['FIX1-A 输入甲', 'FIX1-A 输入乙'], tag: 'F1A-a' });
  const dW = Date.now() + 45000;
  let row = null, man1 = null;
  while (Date.now() < dW) {
    row = db1(dir, 'SELECT owner, lease_epoch, status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    man1 = db1(dir, 'SELECT entries FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
    if (row && man1) break;
    await sleep(500);
  }
  assert.ok(row && man1, 'epoch1 权威在场');
  // 接管完成行态（加速等价，同 G5-4/G5-13 认可口径）：当前代次 epoch2 + 有效租约
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("UPDATE extract_jobs SET status='running', lease_epoch=2, lease_until='2027-01-01T00:00:00.000Z' WHERE session_id=? AND revision=?").run(sid, rev);
  craftManifestRow(fdb, { jobId: encodeJobKey(sid, rev), epoch: 2, entries: JSON.parse(man1.entries) }); // 当前代次清单（全集自洽）
  fdb.close();
  // 当前代次候选注入（epoch=2 匹配）
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-fix1a-cur', sessionId: sid, date: '2026-12-10', kind: 'fact', content: '当前代次候选（deps 须来自 epoch2 清单）', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: row.owner, epoch: 2 }) + '\n');
  const d = Date.now() + 40000;
  let mem = null, deps = [];
  while (Date.now() < d) {
    mem = db1(dir, "SELECT id FROM memories WHERE content LIKE '%当前代次候选%' AND status='active'");
    deps = mem ? dbq(dir, 'SELECT epoch, evidence_identity FROM memory_evidence_deps WHERE memory_id=?', mem.id) : [];
    if (mem && deps.length >= 1) break;
    await sleep(500);
  }
  assert.ok(mem, '当前代次候选正确提交（旧实现取任意 epoch → 误隔离）');
  assert.equal(deps.length, 2, 'deps 来自当前权威清单（epoch2 全集 2 条）');
  assert.ok(deps.every((r) => r.epoch === 2), 'deps epoch 绑定当前代次（不借用历史 epoch1）');
}, { timeout: 120_000 });

// FIX-1 验收 B：历史清单中独立撤销的来源不误伤当前合法清单
test('P3-FIX-1B 历史清单独立撤销来源不误伤当前清单：epoch1 含 srcA（已撤）+ 当前 epoch2 仅含干净 srcB → 提交', async (t) => {
  const dir = temp(t, 'iip3-fix1b-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-fix1b';
  const { rev, items } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['历史清单来源甲', '当前清单来源乙'], tag: 'F1B-a' });
  const dW = Date.now() + 45000;
  let row = null, man1 = null;
  while (Date.now() < dW) {
    row = db1(dir, 'SELECT owner, lease_epoch, status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    man1 = db1(dir, 'SELECT entries FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
    if (row && man1) break;
    await sleep(500);
  }
  assert.ok(row && man1, 'epoch1 权威在场');
  // 当前代次清单=干净子集（仅 srcB——srcA 已被证据门剔除的历史形态）
  const cleanEntry = JSON.parse(man1.entries).filter((e) => e.identity === items[1].identity);
  assert.equal(cleanEntry.length, 1, '干净子集构造');
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("UPDATE extract_jobs SET status='running', lease_epoch=2, lease_until='2027-01-01T00:00:00.000Z' WHERE session_id=? AND revision=?").run(sid, rev);
  craftManifestRow(fdb, { jobId: encodeJobKey(sid, rev), epoch: 2, entries: cleanEntry });
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE identity=?').run(new Date().toISOString(), items[0].identity); // 独立撤销 srcA（仅历史清单含它）
  fdb.close();
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-fix1b-cur', sessionId: sid, date: '2026-12-10', kind: 'fact', content: '当前清单候选（历史清单撤销不误伤）', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: row.owner, epoch: 2 }) + '\n');
  const d = Date.now() + 40000;
  let mem = null, revokedRej = null;
  while (Date.now() < d) {
    mem = db1(dir, "SELECT id FROM memories WHERE content LIKE '%当前清单候选%' AND status='active'");
    revokedRej = auditLog(dir).split('\n').filter((l) => l.includes('candidate_evidence_revoked_rejected')).pop() ?? null;
    if (mem) break;
    await sleep(500);
  }
  assert.ok(mem, '当前合法清单候选正确提交（旧实现取历史 epoch1 → 误判 evidence_revoked）');
  assert.ok(!revokedRej || !auditLog(dir).split('\n').filter((l) => l.includes(revokedRej.slice(0, 30))).length, '无历史清单撤销误拒');
  const deps = dbq(dir, 'SELECT evidence_identity, epoch FROM memory_evidence_deps WHERE memory_id=?', mem.id);
  assert.equal(deps.length, 1, 'deps=当前清单（仅干净 srcB）');
  assert.equal(deps[0].epoch, 2, 'deps epoch=当前代次');
}, { timeout: 120_000 });

// FIX-2 验收 C-1：空权威依赖清单 → 拒绝零有效记忆（不允许新协议产生有效记忆但依赖为空）
test('P3-FIX-2C1 空权威依赖清单拒绝：entries=[] 提交必须拒绝（外审实验 ok=true/memories=1/deps=0 反例闭合）', async (t) => {
  const dir = temp(t, 'iip3-fix2c1-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-fix2c1';
  const { rev } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['空清单场景输入'], tag: 'F2C1-a' });
  const dW = Date.now() + 45000;
  let row = null;
  while (Date.now() < dW) {
    row = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (row) break;
    await sleep(500);
  }
  assert.ok(row, '账本行在场');
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  const jobKey = encodeJobKey(sid, rev);
  fdb.prepare('DELETE FROM trusted_manifests WHERE job_id=?').run(jobKey);
  craftManifestRow(fdb, { jobId: jobKey, epoch: 1, entries: [] }); // 空权威清单（自洽公式——旧实现完整性验证缺失即放行）
  fdb.close();
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-fix2c1', sessionId: sid, date: '2026-12-10', kind: 'fact', content: '空清单候选不得成为有效记忆', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: row.owner, epoch: row.lease_epoch }) + '\n');
  const d = Date.now() + 40000;
  let mem = 0;
  while (Date.now() < d) {
    mem = dbq(dir, "SELECT id FROM memories WHERE content LIKE '%空清单候选%'").length;
    if (mem > 0) break;
    await sleep(500);
  }
  assert.equal(mem, 0, '空权威依赖清单 → 拒绝（零有效记忆——不允许记忆有效但依赖为空）');
  assert.equal(dbq(dir, 'SELECT memory_id FROM memory_evidence_deps').length, 0, '零空依赖边');
}, { timeout: 120_000 });

// FIX-2 验收 C-2：manifest scope/hash 异常 → 拒绝（外审实验 ok=true/memories=1/deps=1 反例闭合）
test('P3-FIX-2C2 manifest scope 与 hash 异常拒绝：重算不匹配即拒（自洽 entries 不豁免）', async (t) => {
  const dir = temp(t, 'iip3-fix2c2-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-fix2c2';
  const { rev } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['hash 异常场景输入'], tag: 'F2C2-a' });
  const dW = Date.now() + 45000;
  let row = null;
  while (Date.now() < dW) {
    row = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (row) break;
    await sleep(500);
  }
  assert.ok(row, '账本行在场');
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  const jobKey = encodeJobKey(sid, rev);
  const man1 = fdb.prepare('SELECT entries FROM trusted_manifests WHERE job_id=? AND epoch=1').get(jobKey);
  // scope 改写 + manifest_hash 伪造（entries 自洽——旧实现仅比 entries 字节 → 放行）
  fdb.prepare("UPDATE trusted_manifests SET scope='wrong-scope', manifest_hash=? WHERE job_id=? AND epoch=1").run('f'.repeat(64), jobKey);
  const snapId = snapshotIdOf('extract', JSON.parse(man1.entries));
  fdb.close();
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-fix2c2', sessionId: sid, date: '2026-12-10', kind: 'fact', content: 'hash 异常候选不得成为有效记忆', tags: `auto,session:${sid}`, capturedAt: rev, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: row.owner, epoch: row.lease_epoch }) + '\n');
  const d = Date.now() + 40000;
  let mem = 0, rejected = false;
  while (Date.now() < d) {
    mem = dbq(dir, "SELECT id FROM memories WHERE content LIKE '%hash 异常候选%'").length;
    rejected = auditLog(dir).includes('candidate_evidence_authority_failed') || auditLog(dir).includes('candidate_evidence_revoked_rejected');
    if (mem > 0 || rejected) break;
    await sleep(500);
  }
  assert.equal(mem, 0, 'scope/hash 异常 → 零有效记忆（重算验证不匹配即拒）');
  assert.ok(rejected, '异常权威状态明确拒绝（不降级旧协议）');
}, { timeout: 120_000 });

// FIX-2 补项：Helper 与 Server 对 extract_jobs.protocol 的权威判断统一
test('P3-FIX-2H Helper 协议权威统一：账本登记 ii-p2 但 manifest 缺失 → Helper 不得按旧协议放行（外审 §三 源码审查项）', async (t) => {
  const dir = temp(t, 'iip3-fix2h-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 手工账本行：protocol='ii-p2' 登记在场 + manifest 无行（权威缺失形态）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, legacy_fenced, protocol, updated_at) VALUES ('session-fix2h', '2026-12-10T00:00:00.000Z', 'running', 1, 'srv-fix2h', 1, '2027-01-01T00:00:00.000Z', 0, 'ii-p2', ?)").run(new Date().toISOString());
  fdb.close();
  const job = {
    sessionId: 'session-fix2h', rev: '2026-12-10T00:00:00.000Z', date: '2026-12-10', cwd: WS,
    texts: ['Helper protocol 统一场景输入'], // 表面旧协议形态（无 protocol/inputSnapshot）
    llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' },
  };
  fs.mkdirSync(path.join(dir, 'extraction-jobs'), { recursive: true });
  const snap = path.join(dir, 'fix2h-job.json');
  fs.writeFileSync(snap, JSON.stringify(job), { mode: 0o600 });
  currentTag = 'FIX2H';
  const code = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [HELPER, snap], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test', LM_JOB_OWNER: 'srv-fix2h', LM_JOB_EPOCH: '1' }, stdio: 'ignore' });
    ch.on('exit', (c) => resolve(c));
  });
  assert.equal(code, 3, '账本 protocol=ii-p2 但 manifest 缺失 → Helper 拒绝（与 Server 判定统一）');
  const rej = auditLog(dir).split('\n').filter((l) => l.includes('protocol_authority_ii_p2_missing_manifest') || l.includes('protocol_downgrade_rejected')).pop();
  assert.ok(rej, 'Helper 拒绝审计在场（协议权威统一）');
  assert.equal(hitsByTag.filter((h) => h.tag === 'FIX2H').length, 0, '零模型外发');
}, { timeout: 60_000 });

// FIX-2 补项：v4 重启验证覆盖新增 protocol 必要字段（源码审查项——最小目标行为断言）
test('P3-FIX-2V v4 重启验证覆盖 protocol 必要字段：v4 快路径含 protocol 列断言（源码+行为双验证）', async (t) => {
  const fs2 = await import('node:fs');
  const src = fs2.readFileSync(SERVER, 'utf8');
  // v5 快路径必须验证 protocol 列（外审 §三：重启验证应覆盖新增 protocol 必要字段——III-B v5 重排后断言随链式演进更新）
  assert.ok(/schemaVersion === "5" \|\| schemaVersion === "6"[\s\S]{0,400}protocol/.test(src) && /installDepAnchorTriggerV5\(\)/.test(src), 'v5/v6 快路径验证含 protocol 列断言+触发器安装（源码形态——M1 v6 并入快路径）');
  // 行为验证：v5 库正常重启通过（迁移段行为已在 iip1-migration 覆盖——此处验证 v5 快路径不因新断言误伤）
  const dir = temp(t, 'iip3-fix2v-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const ver = db1(dir, "SELECT value FROM meta WHERE key='schema_version'").value;
  assert.equal(ver, '6', 'v5 库启动经 M1 v6 迁移（快路径+身份迁移——版本终态 6）');
  const protoOk = db1(dir, "SELECT count(*) n FROM pragma_table_info('extract_jobs') WHERE name='protocol'").n;
  assert.equal(protoOk, 1, 'protocol 列在场');
}, { timeout: 60_000 });

// ==================== III-A：派生来源语义及依赖继承（启动令 §四/§五，先红灯后实现） ====================

// III-A-T1（继承）：correct 接棒必须继承原记忆的权威依赖边——原来源撤销后派生结果不再具备自动提供资格
test('III-A-T1 correct 接棒继承依赖边：原来源撤销后派生（纠正版）被登记失效锚（外审 §五：内容变化不得解除原来源撤销约束）', async (t) => {
  const dir = temp(t, 'iip3-3a1-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iii-a1';
  const { rev, items } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['III-A 继承场景输入甲', 'III-A 继承场景输入乙'], tag: '3A1-a' });
  const dW = Date.now() + 45000;
  let mem = null, doneRow = null;
  while (Date.now() < dW) {
    doneRow = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    mem = db1(dir, "SELECT id, version FROM memories WHERE source='auto-extract' AND kind='fact' AND status='active' AND content LIKE '%替身结果%'");
    if (doneRow?.status === 'done' && mem) break;
    await sleep(500);
  }
  assert.ok(mem, '基线提交在场（deps=manifest 全集）');
  const depsBefore = dbq(dir, 'SELECT evidence_identity, epoch FROM memory_evidence_deps WHERE memory_id=?', mem.id);
  assert.ok(depsBefore.length >= 1, '基线依赖边在场');
  // correct 接棒（Agent 修正——派生记忆）
  const r = await rpc(child, 'tools/call', { name: 'memory_correct', arguments: { id: mem.id, expected_version: mem.version, content: 'III-A 纠正版：修正后的表述', reason: 'III-A 继承验证' } });
  assert.ok(r?.result, 'correct 工具调用成功');
  const dC = Date.now() + 10000;
  let newMem = null;
  while (Date.now() < dC) {
    newMem = db1(dir, "SELECT id, version FROM memories WHERE content LIKE '%III-A 纠正版%' AND status='active'");
    if (newMem) break;
    await sleep(300);
  }
  assert.ok(newMem, '纠正版新行入库');
  const depsNew = dbq(dir, 'SELECT evidence_identity, epoch, job_id FROM memory_evidence_deps WHERE memory_id=?', newMem.id);
  assert.deepEqual(depsNew.map((d) => d.evidence_identity).sort(), depsBefore.map((d) => d.evidence_identity).sort(), 'T1 红灯形态：correct 接棒必须继承原记忆权威依赖边（旧实现新行零 deps）');
  // 原来源撤销 → 派生（纠正版）被登记失效锚
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE identity=?').run(new Date().toISOString(), items[0].identity);
  fdb.close();
  const dR = Date.now() + 15000;
  let anchorNewExact = null, anchorOldExact = null;
  while (Date.now() < dR && !(anchorNewExact && anchorOldExact)) {
    anchorNewExact = db1(dir, 'SELECT ref FROM pending_invalidations WHERE kind=? AND ref=?', 'manifest-entry', `memory:${newMem.id}`);
    anchorOldExact = db1(dir, 'SELECT ref FROM pending_invalidations WHERE kind=? AND ref=?', 'manifest-entry', `memory:${mem.id}`);
    await sleep(400);
  }
  assert.ok(anchorNewExact, 'T1 精确锚：新派生记忆（correct 接棒行）的 memory:id 失效锚在场（ref=memory:<newMem.id>——不只查任意锚）');
  assert.ok(anchorOldExact, '原记忆行（superseded）失效锚在场');
}, { timeout: 150_000 });

// III-A-T2（佐证语义）：独立佐证不授予新学习资格、不改变原记忆依赖；佐证来源撤销不影响原记忆
test('III-A-T2 跨会话佐证不改变原必要依赖：corroboration 在场+依赖边不变+佐证来源撤销零波及（外审 §五；不宣称仅凭不同 session 证明来源独立）', async (t) => {
  const dir = temp(t, 'iip3-3a2-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 任务 A（session 甲）提交记忆 M——固定同内容形态（exact dedup 前提：两任务候选逐字相同）
  const prevRespond2 = mockRespond;
  t.after(() => { mockRespond = prevRespond2; }); // 断言失败也恢复（防 mock 泄漏污染后续测试）
  mockRespond = () => JSON.stringify([{ kind: 'fact', content: 'III-A 佐证共同事实：项目蓝鲸采用架构 Z', evidence_quote: '' }]);
  const { rev, items } = await dispatchTask(t, dir, { sid: 'session-iii-a2-x', rev: new Date().toISOString(), texts: ['III-A 佐证共同事实：项目蓝鲸采用架构 Z'], tag: '3A2-a' });
  const dW = Date.now() + 45000;
  let memM = null;
  while (Date.now() < dW) {
    memM = db1(dir, "SELECT id FROM memories WHERE kind='fact' AND status='active' AND content LIKE '%III-A 佐证共同事实%'");
    if (memM) break;
    await sleep(500);
  }
  assert.ok(memM, '记忆 M 提交（session 甲）');
  const depsM = dbq(dir, 'SELECT evidence_identity FROM memory_evidence_deps WHERE memory_id=?', memM.id);
  const depsCount = depsM.length;
  // 任务 B（session 乙）同内容事实 → exact dedup → recordCorroboration（独立佐证）
  const { rev: revB } = await dispatchTask(t, dir, { sid: 'session-iii-a2-y', rev: new Date(Date.now() + 2000).toISOString(), texts: ['III-A 佐证共同事实：项目蓝鲸采用架构 Z'], tag: '3A2-b', seqBase: 600 });
  const dC = Date.now() + 45000;
  let corr = null;
  while (Date.now() < dC) {
    corr = db1(dir, 'SELECT memory_id, session_id FROM corroboration WHERE memory_id=?', memM.id);
    if (corr) break;
    await sleep(500);
  }
  assert.ok(corr, '独立佐证行在场（corroboration——非重复非取代）');
  const depsAfter = dbq(dir, 'SELECT evidence_identity FROM memory_evidence_deps WHERE memory_id=?', memM.id);
  assert.equal(depsAfter.length, depsCount, '佐证不改变原记忆依赖边（不靠集合增删）');
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE kind='fact' AND status='active' AND content LIKE '%III-A 佐证共同事实%'").length, 1, '佐证不产生新记忆（不授予独立学习资格——M 唯一）');
  // 佐证来源（session 乙）撤销 → 原记忆 M 不受影响（M 依赖独立成立）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=?').run(new Date().toISOString(), 'session-iii-a2-y');
  fdb.close();
  await sleep(3000);
  assert.equal(db1(dir, 'SELECT status FROM memories WHERE id=?', memM.id).status, 'active', '佐证来源撤销零波及原记忆（M 依赖独立成立）');
  assert.equal(dbq(dir, 'SELECT evidence_identity FROM memory_evidence_deps WHERE memory_id=?', memM.id).length, depsCount, '佐证撤销不改原依赖边');
  mockRespond = prevRespond2;
}, { timeout: 150_000 });

// III-A-T3（supersede 独立性）：候选接棒（新任务新证据）=独立权威提交，不继承旧 deps；旧来源撤销不解除新行
test('III-A-T3 相同来源跨 revision 接棒：后继 deps=当前 manifest 全集且 deps 含被撤来源同登记失效锚（外审 §五；同 session 同 seq 同原文形态）', async (t) => {
  const dir = temp(t, 'iip3-3a3-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iii-a3';
  // 基线记忆（旧任务 rev1 提交）
  const { rev, items } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['III-A 旧任务输入'], tag: '3A3-a' });
  const dW = Date.now() + 45000;
  let oldMem = null;
  while (Date.now() < dW) {
    oldMem = db1(dir, "SELECT id FROM memories WHERE source='auto-extract' AND kind='fact' AND status='active' AND content LIKE '%替身结果%'");
    if (oldMem) break;
    await sleep(500);
  }
  assert.ok(oldMem, '旧记忆在场（fact——summary episode 的 content 内嵌 mock JSON 含同字面，须限定 kind）');
  // rev1 完全结算 done（真实生产形态：旧任务完成后新任务才接棒——版本序 capturedAt > old.created_at 前提）
  const dD1 = Date.now() + 40000;
  while (Date.now() < dD1) {
    const st = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (st?.status === 'done') break;
    await sleep(500);
  }
  assert.equal(db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev).status, 'done', 'rev1 结算完成（接棒版本序前提）');
  const oldDeps = dbq(dir, 'SELECT evidence_identity FROM memory_evidence_deps WHERE memory_id=?', oldMem.id);
  // 第二真实任务 rev2（真实账本行=注入候选的执行身份锚；running 窗口内注入 supersedes 候选）
  const rev2 = new Date(Date.now() + 2000).toISOString();
  currentTag = '3A3-b';
  await dispatchTask(t, dir, { sid, rev: rev2, texts: ['III-A 旧任务输入'], tag: '3A3-b' });
  const dD = Date.now() + 25000;
  let bLog = '';
  while (Date.now() < dD) {
    bLog = auditLog(dir);
    if (bLog.includes(`"revision":"${rev2}"`) && bLog.includes('job_dispatched')) break;
    await sleep(300);
  }
  assert.ok(bLog.includes('job_dispatched'), '任务 B（rev2）running 派发');
  const rowB = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev2);
  // 注入 supersedes 候选（capturedAt=rev2——真实账本行锚；supported：quote 逐字在 evidence 文本内）
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ eid: 'h-iii-a3-sup', sessionId: sid, date: '2026-12-10', kind: 'fact', content: 'III-A 新任务接棒表述（supersedes 链）', tags: `auto,session:${sid}`, capturedAt: rev2, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: rowB.owner, epoch: rowB.lease_epoch, supersedesId: oldMem.id, evidenceQuote: 'III-A 旧任务输入', evidence: [{ message_index: 1, text: '[message_date=2026-12-10] III-A 旧任务输入' }] }) + '\n');
  const dS = Date.now() + 45000;
  let newMem = null;
  while (Date.now() < dS) {
    newMem = db1(dir, "SELECT id, supersedes FROM memories WHERE content LIKE '%III-A 新任务接棒表述%' AND status='active'");
    if (newMem) break;
    await sleep(500);
  }
  assert.ok(newMem, 'supersedes 后继入库');
  assert.equal(newMem.supersedes, oldMem.id, '接棒链绑定');
  const newDeps = dbq(dir, 'SELECT evidence_identity, epoch FROM memory_evidence_deps WHERE memory_id=?', newMem.id);
  assert.deepEqual(newDeps.map((d) => d.evidence_identity).sort(), oldDeps.map((d) => d.evidence_identity).sort(), 'supersede 后继 deps=新任务 manifest 全集（独立权威提交——同任务同证据集，非继承旧行）');
  // 旧来源撤销 → 后继 deps 含被撤来源 → 同样被登记失效锚（外审 §五：内容接棒不得解除原来源撤销约束；III-A 只登记不清理）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE identity=?').run(new Date().toISOString(), items[0].identity);
  fdb.close();
  const dP = Date.now() + 15000;
  let anchorOld = null, anchorNew = null;
  while (Date.now() < dP && !(anchorOld && anchorNew)) {
    anchorOld = db1(dir, "SELECT ref FROM pending_invalidations WHERE kind='manifest-entry' AND ref=?", `memory:${oldMem.id}`);
    anchorNew = db1(dir, "SELECT ref FROM pending_invalidations WHERE kind='manifest-entry' AND ref=?", `memory:${newMem.id}`);
    await sleep(400);
  }
  assert.ok(anchorOld, '旧行失效锚在场');
  assert.ok(anchorNew, 'T3 语义：后继 deps 含被撤来源 → 失效锚在场（内容接棒不得解除原来源撤销约束——外审 §五）');
  assert.equal(db1(dir, 'SELECT status FROM memories WHERE id=?', oldMem.id).status, 'superseded', '旧行保持 superseded（接棒链不变）');
  assert.equal(db1(dir, 'SELECT status FROM memories WHERE id=?', newMem.id).status, 'active', 'III-A 只登记不清理（行态不变——读侧失效归 III-B）');
  // 正向对照（真正不同 Evidence identity 的独立新来源）：独立 session/seq/原文新任务提交记忆 N → 撤旧来源零波及
  const { rev: revInd } = await dispatchTask(t, dir, { sid: 'session-iii-a3-ind', rev: new Date(Date.now() + 4000).toISOString(), texts: ['独立新来源输入（不同 identity）'], tag: '3A3-ind', seqBase: 900 });
  const dI = Date.now() + 45000;
  let memN = null;
  while (Date.now() < dI) {
    memN = db1(dir, "SELECT id FROM memories WHERE source='auto-extract' AND kind='fact' AND status='active' AND content LIKE '%替身结果%' AND tags LIKE '%session-iii-a3-ind%'");
    if (memN) break;
    await sleep(500);
  }
  assert.ok(memN, '独立新来源记忆 N 提交（deps=独立 identity 全集）');
  const depsN = dbq(dir, 'SELECT evidence_identity FROM memory_evidence_deps WHERE memory_id=?', memN.id);
  assert.ok(depsN.length >= 1 && depsN.every((r) => !oldDeps.some((o) => o.evidence_identity === r.evidence_identity)), '独立新来源 deps 与旧来源 identity 无交集');
  const anchorN = db1(dir, 'SELECT ref FROM pending_invalidations WHERE kind=? AND ref=?', 'manifest-entry', `memory:${memN.id}`);
  assert.equal(anchorN, undefined, '独立新来源不被旧来源撤销误伤（零失效锚）');
  assert.equal(db1(dir, 'SELECT status FROM memories WHERE id=?', memN.id).status, 'active', '独立新来源记忆保持 active');
}, { timeout: 180_000 });

// III-A-T4（历史无完整来源/手工写入）：手工 remember 无 deps；legacy 记忆零回填；撤销任意来源不波及
test('III-A-T4 手工写入与历史记忆：无依赖边（来源未知不获证据级身份）+ legacy 零回填语义固定', async (t) => {
  const dir = temp(t, 'iip3-3a4-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const r = await rpc(child, 'tools/call', { name: 'memory_remember', arguments: { kind: 'fact', content: 'III-A 手工写入来源未知验证' } });
  assert.ok(r?.result, '手工写入成功');
  const d = Date.now() + 10000;
  let hand = null;
  while (Date.now() < d) {
    hand = db1(dir, "SELECT id, source FROM memories WHERE content LIKE '%III-A 手工写入%' AND status='active'");
    if (hand) break;
    await sleep(300);
  }
  assert.ok(hand, '手工记忆入库');
  assert.equal(hand.source, 'agent', '手工记忆 source=agent（非证据级来源——不自动获得 VERIFIED 身份）');
  assert.equal(dbq(dir, 'SELECT memory_id FROM memory_evidence_deps WHERE memory_id=?', hand.id).length, 0, '手工写入零依赖边（历史 provenance 不猜测生成 Evidence ID——零回填语义固定）');
}, { timeout: 60_000 });

// ==================== III-A-FIX-1/2 独立外审最小收口（先红灯后实现） ====================

// FIX-1 验收：已有 v4 库（历史形态——触发器创建前落成的库）升级启动 → 触发器幂等安装 + 撤销登记生效 + 再启动幂等
test('III-A-FIX-1 已有 v4 库失效登记升级：无触发器 v4 库启动幂等安装 + 撤销登记 memory 锚 + 再启动保持（外审 §二）', async (t) => {
  const dir = temp(t, 'iip3-fix1-');
  // 手工构造「已有 II-P3 v4 库」历史形态：全表在场 + schema_version=4 + **无触发器**（外审模拟形态）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'agent', status TEXT NOT NULL DEFAULT 'active', supersedes INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  fdb.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
  fdb.exec(`CREATE TABLE extract_jobs (session_id TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')), attempts INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, last_note TEXT, lease_until TEXT, hb_seq INTEGER, legacy_fenced INTEGER NOT NULL DEFAULT 0, protocol TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, revision))`); // 带 CHECK=真实 v4 形态（无 CHECK 会被 bc3 判为 v0.16 旧表重建——外审模拟对象是已过 bc3 的 v4 库）
  fdb.exec(`CREATE TABLE evidence (identity TEXT PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL, content_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, registered_at TEXT NOT NULL, UNIQUE(workspace, session_id, seq))`);
  fdb.exec(`CREATE TABLE evidence_alias (alias_identity TEXT NOT NULL PRIMARY KEY, origin_identity TEXT NOT NULL, kind TEXT NOT NULL, registered_via TEXT NOT NULL, registered_at TEXT NOT NULL)`);
  fdb.exec(`CREATE TABLE evidence_snapshots (snapshot_id TEXT PRIMARY KEY, scope TEXT NOT NULL, entries TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL)`);
  fdb.exec(`CREATE TABLE trusted_manifests (job_id TEXT NOT NULL, epoch INTEGER NOT NULL, snapshot_id TEXT NOT NULL, scope TEXT NOT NULL, entries TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(job_id, epoch))`);
  fdb.exec(`CREATE TABLE pending_invalidations (id INTEGER PRIMARY KEY AUTOINCREMENT, revoked_identity TEXT NOT NULL, derived_identity TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, created_at TEXT NOT NULL)`);
  fdb.exec(`CREATE TABLE memory_evidence_deps (memory_id INTEGER NOT NULL, evidence_identity TEXT NOT NULL, job_id TEXT NOT NULL, epoch INTEGER NOT NULL, manifest_hash TEXT NOT NULL, registered_at TEXT NOT NULL, PRIMARY KEY(memory_id, evidence_identity))`);
  fdb.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '4')").run(); // 已有 v4（快路径形态——旧实现提前 return 触发器不装）
  // 种子：一条有效记忆 + 其原始证据依赖
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FIX-1 历史记忆（v4 旧库形态）', 'auto,session:s-fix1', 'auto-extract', 'active', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES (?, 'ws-fix1', 's-fix1', 1, 'hash-fix1', 0, ?)").run('ev-fix1-src', new Date().toISOString());
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-fix1-src', 'job-fix1', 1, 'mh-fix1', ?)").run(new Date().toISOString());
  fdb.close();
  // 升级启动 #1：触发器幂等安装
  let child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const dT = Date.now() + 20000;
  let trig = false;
  while (Date.now() < dT && !trig) {
    try {
      const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
      trig = d.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='evidence_revoked_dep_anchor'").get() ? true : false;
      d.close();
    } catch {}
    await sleep(300);
  }
  assert.ok(trig, '已有 v4 库启动 → 触发器幂等安装（旧实现快路径提前 return 不装——红灯形态）');
  // 撤销 → memory 锚实际登记
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE identity=?').run(new Date().toISOString(), 'ev-fix1-src');
  fdb2.close();
  const dP = Date.now() + 15000;
  let anchor = null;
  while (Date.now() < dP && !anchor) {
    try { anchor = db1(dir, "SELECT ref FROM pending_invalidations WHERE kind='manifest-entry' AND ref='memory:1'"); } catch {}
    await sleep(300);
  }
  assert.ok(anchor, '撤销后指定 memory_id 实际登记（ref=memory:1）');
  child.kill('SIGKILL');
  await sleep(1200);
  // 再启动 #2：幂等（触发器保持 + 不重复登记/不异常）
  child = await spawnServer(dir);
  const dT2 = Date.now() + 15000;
  let trig2 = false;
  while (Date.now() < dT2 && !trig2) {
    try {
      const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
      trig2 = d.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='evidence_revoked_dep_anchor'").get() ? true : false;
      const cnt = d.prepare("SELECT count(*) n FROM pending_invalidations WHERE ref='memory:1'").get().n;
      if (trig2 && cnt === 1) break; // 幂等：无重复锚
    } catch {}
    await sleep(300);
  }
  assert.ok(trig2, '再启动触发器保持');
  // III-C 消费器生命周期语义：锚登记→消费清空（清理已完成）——幂等断言=不重复登记（≤1）
  const anchorCnt = db1(dir, "SELECT count(*) n FROM pending_invalidations WHERE ref='memory:1'").n;
  assert.ok(anchorCnt <= 1, '再启动幂等（锚不重复登记）');
  const inv1 = db1(dir, 'SELECT invalidated FROM memories WHERE id=1');
  assert.equal(inv1?.invalidated, 1, 'III-C 消费器生命周期物化（invalidated=1——登记→失效→清理全链）');
}, { timeout: 90_000 });

// FIX-2 验收：先撤销后 Correct——拒绝以已失效必要来源创建新的有效派生记忆（外审 §三 场景 B）
test('III-A-FIX-2 先撤销后 Correct 拒绝：目标记忆依赖已撤销来源 → 不得创建 active 且无失效锚的派生（外审 §三 B）', async (t) => {
  const dir = temp(t, 'iip3-fix2-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-iii-fix2';
  const { rev, items } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['FIX-2 场景输入甲', 'FIX-2 场景输入乙'], tag: 'FIX2-a' });
  const dW = Date.now() + 45000;
  let mem1 = null, doneRow = null;
  while (Date.now() < dW) {
    mem1 = db1(dir, "SELECT id, version FROM memories WHERE source='auto-extract' AND kind='fact' AND status='active' AND content LIKE '%替身结果%'");
    doneRow = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (doneRow?.status === 'done' && mem1) break;
    await sleep(500);
  }
  assert.ok(mem1, 'M1 基线在场（deps=manifest 全集）');
  // 先撤销（M1 的必要来源失效——含 alias 继承语义由 effectiveRevoked 承载）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=?').run(new Date().toISOString(), sid);
  fdb.close();
  // 后 Correct（派生）——旧实现：成功创建 M2 active 继承已撤销来源且无失效锚（外审场景 B 反例）
  const r = await rpc(child, 'tools/call', { name: 'memory_correct', arguments: { id: mem1.id, expected_version: mem1.version, content: 'FIX-2 撤销后派生（不得成为有效记忆）', reason: 'III-A-FIX-2 场景 B' } });
  const rText = String(r?.result?.content?.[0]?.text ?? '');
  assert.match(rText, /SOURCE_INVALIDATED|已撤销|失效/, 'Correct 拒绝以已失效必要来源创建新派生（SOURCE_INVALIDATED）');
  const d = Date.now() + 10000;
  let mem2 = null;
  while (Date.now() < d) {
    mem2 = db1(dir, "SELECT id, status FROM memories WHERE content LIKE '%FIX-2 撤销后派生%'");
    if (mem2) break;
    await sleep(300);
  }
  assert.equal(mem2, undefined, '撤销后派生零新记忆（不形成普通 active 且无失效锚的结果）');
  assert.equal(db1(dir, 'SELECT status FROM memories WHERE id=?', mem1.id).status, 'active', 'M1 保持 active（III-A 只登记不清理语义不变）');
  // III-C 消费器生命周期语义：撤销触发登记→消费器消费清理（锚为暂态）——断言=invalidated 物化（失效全链）
  const anchorM1Inv = db1(dir, 'SELECT invalidated FROM memories WHERE id=?', mem1.id);
  assert.equal(anchorM1Inv?.invalidated, 1, 'M1 依赖撤销锚：登记→消费→生命周期物化（invalidated=1）全链成立');
}, { timeout: 120_000 });
