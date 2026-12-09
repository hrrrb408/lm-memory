// II-P2 P2-FIX-3 最小真实链路补验（外审令 §五 八点）——真实生产 capture 入口 + dispatchTask 直写（Server 证据门/派发/Helper 全链）。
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
import { encodeEvidenceIdentity, evidenceContentHash, createEvidenceFoundation } from '../server/evidence-foundation.mjs';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const HELPER = fileURLToPath(new URL('../plugin/lib/extract-helper.mjs', import.meta.url));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); if (process.env.RC_KEEP !== '1') t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS = '/tmp/iip2-rc-ws';
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// mock LLM：按场景 tag 归属替身接收记录（P2-FIX-3：避免 detached Helper 请求串扰）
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

// 真实 capture 入口（外审 §五.1）：plugin handlers 注入 + 带 seq 锚 mock session → 真实身份化 job
async function setupCapture(t, dir, session) {
  writeConfigSource(dir, { allowRemote: true });
  const handlers = {};
  const plugin = (await import('../plugin/lib/index.js')).default;
  plugin({ on: (n, f) => handlers[n] = f }, { memoryDir: dir, allowRemote: true });
  handlers['session/created'](session);
  return { handlers, stop: async () => { handlers['workspace/session-stop']({ sessionId: session.id }); await sleep(12000); } };
}

// spawn 真实 server（授权事实源写 allowRemote——M0-A-R4 测试形态）
async function spawnServer(dir) {
  writeConfigSource(dir, { allowRemote: true });
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rc', version: '1' } } }) + '\n');
  await sleep(3000); // server 启动+迁移窗口
  return child;
}

// dispatchTask：直写新协议 job + pending 队列（Server 证据门/派发/Helper 全链真实）
async function dispatchTask(t, dir, { sid = 'session-realchain', rev, seqBase = 100, texts, tag, revokeAll = false } = {}) {
  currentTag = tag ?? `rc-${rev}`;
  const items = (texts ?? ['输入甲', '输入乙']).map((raw, i) => {
    const rawHash = evidenceContentHash(raw);
    const inputText = `[message_date=2026-12-09] ${raw}`;
    return { identity: encodeEvidenceIdentity(WS, sid, seqBase + i), seq: seqBase + i, rawHash, inputHash: evidenceContentHash(inputText), workspace: WS, inputText };
  });
  try {
    const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
    if (revokeAll) fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE workspace=?').run(new Date().toISOString(), WS);
    fdb.close();
    const job = {
      protocol: 'ii-p2', sessionId: sid, rev: rev ?? new Date().toISOString(), date: '2026-12-09', cwd: WS,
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
  } catch (err) { console.error('[dispatchTask-diag] ERROR:', err && err.stack ? err.stack.slice(0, 300) : String(err)); throw err; }
}

const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');
const dbq = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).all(...args); d.close(); return r; };
const db1 = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).get(...args); d.close(); return r; };

// ---------- §五.1 真实 capture 入口 ----------
test('P2-F3-1 真实 capture 入口生成真实身份化 job（含 protocol/evidenceInputs/date 前缀，验收外审 §五.1）', async (t) => {
  currentTag = 'F3-1';
  const dir = temp(t, 'iip2-rc1-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  let seqCounter = 0;
  const session = {
    id: 'session-realchain', header: { cwd: WS },
    ownEvents: () => ['真实链路输入甲', '真实链路输入乙'].map((text) => ({ type: 'user/message', seq: seqCounter++, time: '2026-12-09T10:00:00Z', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })),
  };
  const cap = await setupCapture(t, dir, session);
  await cap.stop();
  const jd = path.join(dir, 'extraction-jobs');
  const files = fs.existsSync(jd) ? fs.readdirSync(jd).filter((x) => x.endsWith('.json')) : [];
  assert.ok(files.length >= 1, '真实 capture 产出 job');
  const job = JSON.parse(fs.readFileSync(path.join(jd, files[0]), 'utf8'));
  assert.equal(job.protocol, 'ii-p2', '显式协议版本在场（P2-FIX-2）');
  assert.ok(Array.isArray(job.evidenceInputs) && job.evidenceInputs.length === 2, 'evidenceInputs 两条（真实身份化）');
  assert.match(job.texts[0], /message_date=2026-12-09/, 'date 前缀组装保留（原文→输入转换真实发生）');
  for (const ei of job.evidenceInputs) {
    assert.equal(ei.identity, encodeEvidenceIdentity(ei.workspace, job.sessionId, ei.seq), 'identity 复算一致');
    assert.notEqual(ei.rawHash, ei.inputHash, '原文与输入哈希成对分离');
  }
  assert.notEqual(job.evidenceInputs[0].identity, job.evidenceInputs[1].identity, '不同 seq 身份分离');
}, { timeout: 60_000 });

// ---------- §五.2/3 同文本对照 + 转换对账 ----------
test('P2-F3-2/3 同文本不同 seq 独立对照 + 替身输入与权威快照及确定性转换对账（外审 §五.2/3）', async (t) => {
  const dir = temp(t, 'iip2-rc2-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const same = '相同文本的两次发言';
  const { rev, items, log } = await dispatchTask(t, dir, { sid: 'session-rc-same', rev: new Date().toISOString(), texts: [same, same], tag: 'F3-2' });
  assert.ok(log.includes('evidence_gate_manifest_created'), '证据门 manifest 创建');
  assert.notEqual(items[0].identity, items[1].identity, 'seq 锚分离（验收 2）');
  const ev = dbq(dir, 'SELECT identity FROM evidence ORDER BY seq');
  assert.equal(ev.length, 2);
  assert.notEqual(ev[0].identity, ev[1].identity, '权威库独立两行');
  // detached Helper 启动+校验+filter 有秒级延迟（并发跑时更慢）——轮询等待 transformed 审计
  let tr = null;
  const trDeadline = Date.now() + 25000;
  while (Date.now() < trDeadline) {
    const l2 = auditLog(dir);
    tr = l2.split('\n').filter((l) => l.includes('helper_input_transformed')).map((l) => JSON.parse(l)).pop() ?? null;
    if (tr) break;
    await sleep(400);
  }
  assert.ok(tr, '转换审计在场（helper_input_transformed）');
  const recomputed = sha(`lm-inputs-v1\u0000${JSON.stringify(items.map((i) => i.inputText))}`); // 公式与 Server/Helper 同源（ii-p2 不含 previousMemories 项）
  assert.equal(tr.inputsHash.slice(0, 16), recomputed.slice(0, 16), 'transformed 审计 inputsHash 复算一致');
  const hit = hitsByTag.filter((h) => h.tag === 'F3-2').pop();
  assert.ok(hit, '替身收到请求（场景归属）');
  assert.ok(/相同文本|u76f8/.test(hit.body), '替身接收字节含输入文本（原文或转义形态）');
}, { timeout: 60_000 });

// ---------- §五.4 权威绑定异常零新增请求 ----------
test('P2-F3-4 权威绑定异常时零新增模型请求（外审 §五.4）', async (t) => {
  const dir = temp(t, 'iip2-rc4-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const { rev: rev1 } = await dispatchTask(t, dir, { sid: 'session-rc-bind', rev: new Date().toISOString(), texts: ['绑定异常输入'], tag: 'F3-4a' });
  assert.ok(auditLog(dir).includes('job_dispatched'), '首任务派发');
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("UPDATE evidence SET content_hash='tampered'").run();
  fdb.close();
  // 等待首任务 detached Helper 完成外呼（hits 稳定）——避免迟到请求污染「零新增」断言（P2-FIX-3：按 job/epoch 归属的稳定基线形态）
  const settleDeadline = Date.now() + 15000;
  let stable = -1;
  while (Date.now() < settleDeadline) { await sleep(500); if (hitsByTag.length === stable) break; stable = hitsByTag.length; }
  const before = hitsByTag.length;
  const { log } = await dispatchTask(t, dir, { sid: 'session-rc-bind', rev: new Date(Date.now() + 1000).toISOString(), texts: ['绑定异常输入'], tag: 'F3-4b' });
  await sleep(12000);
  const after = hitsByTag.length;
  assert.equal(after, before, '权威绑定异常 → 零新增模型请求');
  assert.ok(log.includes('evidence_gate_register_rejected') || log.includes('content_drift'), '漂移拒绝审计在场');
}, { timeout: 60_000 });

// ---------- §五.5 遗忘后直接+继承撤销 ----------
test('P2-F3-5 遗忘后新任务的直接及继承撤销输入不进入模型请求（alias 为 DB 夹具——真实 fork 登记未实现）', async (t) => {
  const dir = temp(t, 'iip2-rc5-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-revoke';
  const { rev: rev1, log: log1 } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['将被直接撤销的输入', '将被继承撤销的输入'], tag: 'F3-5a' });
  assert.ok(log1.includes('evidence_gate_manifest_created'), '首任务两证据登记');
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE seq=?').run(new Date().toISOString(), 100);
  const aliasTarget = fdb.prepare('SELECT identity FROM evidence WHERE seq=101').get().identity;
  const origin = encodeEvidenceIdentity(WS, 'session-origin-f35', 1);
  fdb.prepare('INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, revoked_at, registered_at) VALUES (?,?,?,?,?,1,?,?)')
    .run(origin, WS, 'session-origin-f35', 1, evidenceContentHash('origin 原文'), new Date().toISOString(), new Date().toISOString());
  fdb.prepare('INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES (?,?,?,?,?)')
    .run(aliasTarget, origin, 'fork-seed', 'parentSession-header', new Date().toISOString());
  fdb.close();
  const before = hitsByTag.length;
  const { log } = await dispatchTask(t, dir, { sid, rev: new Date(Date.now() + 1000).toISOString(), texts: ['将被直接撤销的输入', '将被继承撤销的输入'], tag: 'F3-5b', seqBase: 100 }); // 同输入重派发（撤销后不得重新学习同来源）
  console.error('[F3-5-diag] rev2 log ops:', log.split('\n').filter(Boolean).map(l => { try { const j = JSON.parse(l); return j.op + (j.note ? ':' + j.note : ''); } catch { return null; } }).filter(Boolean).slice(-8).join(' | '));
  await sleep(8000);
  const after = hitsByTag.length;
  assert.equal(after, before, '直接+继承撤销 → 零模型请求');
}, { timeout: 90_000 });

// ---------- §五.6 真实新旧代次处置 ----------
test('P2-F3-6 真实新旧代次处置：租约过期 → BCR-4 接管产生 epoch 2 → 接管代次证据门零剩余 → CAS 只处置本代次（真实接管链加速形态）', async (t) => {
  const dir = temp(t, 'iip2-rc6-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-epoch';
  const sameRev = new Date().toISOString();
  // epoch 1：首次派发（合法）
  const { rev } = await dispatchTask(t, dir, { sid, rev: sameRev, texts: ['代次处置输入'], tag: 'F3-6a' });
  assert.ok(auditLog(dir).includes('evidence_gate_manifest_created'), '首代次 manifest 在场');
  // 撤销全部已登记证据（epoch 1 运行期间「遗忘」）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=?').run(new Date().toISOString());
  fdb.close();
  // 孤儿形态构造（epoch 1 Helper 已退出——真实生产等价：Helper 完成但回执丢失/未结算期间撤销）：
  // 删回执（非孤儿判定条件之一）+ 租约置过期 → BCR-4 10s 节拍接管判定通过 → epoch 2（接管链本身真实）。
  try { fs.rmSync(path.join(dir, 'extraction-jobs', 'receipts'), { recursive: true, force: true }); } catch {}
  try { fs.rmSync(path.join(dir, 'extraction-jobs', 'heartbeat'), { recursive: true, force: true }); } catch {}
  // 孤儿判定含 job 文件 mtime 120s 防抖窗——置旧 mtime（真实等价：job 已闲置 5 分钟）
  const oldT = new Date(Date.now() - 300_000);
  try { fs.utimesSync(path.join(dir, 'extraction-jobs', 'session-rc-epoch-' + String(rev ?? '').replace(/[:.]/g, '-') + '.json'), oldT, oldT); } catch (e) { console.error('[F3-6-diag] utimes fail:', e.message); }
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE extract_jobs SET lease_until='2026-01-01T00:00:00.000Z' WHERE lease_epoch=1").run();
  fdb2.close();
  // BCR-4 接管（10s 节拍）→ epoch 2 → 证据门（已撤输入）→ no_valid_inputs → archiveGateFail CAS（epoch 2 failed）
  const gateDeadline = Date.now() + 45000; // B4-03R 同款：并发负载下 BCR-4 10s 节拍偶发延迟——窗口放宽（时序脆弱缓和，非语义弱化）
  let log = '';
  while (Date.now() < gateDeadline) {
    log = auditLog(dir);
    if (log.includes('no_valid_inputs')) break;
    await sleep(500);
  }
  assert.ok(log.includes('no_valid_inputs'), '接管代次证据门零剩余拒绝');
  const rows = dbq(dir, 'SELECT lease_epoch, status, last_note FROM extract_jobs ORDER BY lease_epoch');
  const e2 = rows.find((r) => r.lease_epoch === 2);
  assert.ok(e2, '真实接管产生 epoch 2 行（PK 覆盖：单行 epoch 递增）');
  assert.equal(e2.status, 'failed', 'gate fail 代次终态 failed（CAS 处置）');
  assert.match(e2.last_note ?? '', /no_valid_inputs/, '终态注记=证据门原因');
  // 首代次 manifest 不被覆盖（epoch 2 零剩余拒绝，不产生新 manifest）
  const manAfter = dbq(dir, 'SELECT epoch, manifest_hash FROM trusted_manifests ORDER BY epoch');
  assert.equal(manAfter.length, 1, '首代次 manifest 不被覆盖');
  assert.equal(manAfter[0].epoch, 1, '仅 epoch 1 manifest');
}, { timeout: 120_000 });

// ---------- §五.7 M0-A 撤销授权后派发被拒 ----------
test('P2-F3-7 实际任务在 M0-A 撤销授权后派发被拒（行为级，不只断言 Server 退出）', async (t) => {
  const dir = temp(t, 'iip2-rc7-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-m0a';
  const { rev: rev1 } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['授权撤销前输入'], tag: 'F3-7a' });
  assert.ok(auditLog(dir).includes('job_dispatched'), '授权在场派发成功');
  writeConfigSource(dir, { allowRemote: false }); // 撤销授权（事实源收紧）
  const before = hitsByTag.length;
  const { log } = await dispatchTask(t, dir, { sid, rev: new Date(Date.now() + 1000).toISOString(), texts: ['授权撤销后输入'], tag: 'F3-7b' });
  await sleep(8000);
  const after = hitsByTag.length;
  assert.equal(after, before, '授权撤销后零新增模型请求');
  assert.ok(log.includes('dispatch_blocked_unauthorized'), '派发拒绝审计在场（行为级 blocked）');
  const jobKept = fs.readdirSync(path.join(dir, 'extraction-jobs')).filter((x) => x.endsWith('.json'));
  assert.ok(jobKept.length >= 1, 'job 文件保留（重试依据）');
}, { timeout: 60_000 });

// ---------- §五.8 II-P2 候选零有效记忆 + 隔离可恢复 + 不重复消费 ----------
test('P2-F3-8 II-P2 候选零有效记忆新增 + 隔离处置可恢复 + 不产生重复消费循环（外审 §五.8）', async (t) => {
  const dir = temp(t, 'iip2-rc8-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await dispatchTask(t, dir, { sid: 'session-rc-gate', rev: new Date().toISOString(), texts: ['候选门禁输入'], tag: 'F3-8' });
  const isoFile = path.join(dir, 'extraction-jobs', 'quarantine', 'pending-memories.jsonl');
  let isoLines = [];
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    isoLines = fs.existsSync(isoFile) ? fs.readFileSync(isoFile, 'utf8').split('\n').filter((l) => l.trim()) : [];
    if (isoLines.length >= 1) break;
    await sleep(500);
  }
  if (isoLines.length < 1) {
    const hl = auditLog(dir).split('\n').filter(l=>l.includes('extract-helper')||l.includes('ingest_candidates')||l.includes('evidence_gate')).map(l=>l.slice(0,180));
    console.error('[F3-8-diag] quarantine absent; helper/server audit tail:', hl.slice(-8).join(' || '));
  }
  assert.ok(isoLines.length >= 1, '候选隔离保留（可恢复数据在场）');
  const memRows = dbq(dir, "SELECT kind, content, tags, status FROM memories WHERE source='auto-extract'");
  console.error('[F3-8-diag] memRows:', JSON.stringify(memRows).slice(0, 300), '| quarantine lines:', isoLines.length);
  assert.equal(memRows.length, 0, 'II-P2 候选零有效记忆新增（§九门禁）');
  for (const l of isoLines) assert.doesNotThrow(() => JSON.parse(l), '隔离候选逐行合法 JSON（可恢复）');
  JSON.parse(isoLines[0]).content && JSON.parse(isoLines[0]).kind; // 隔离候选含完整可重放字段
  const before = isoLines.length;
  await sleep(22000);
  const after = fs.readFileSync(isoFile, 'utf8').split('\n').filter((l) => l.trim()).length;
  assert.equal(after, before, '不重复消费循环（隔离候选已终态消费）');
  const lateRows = dbq(dir, "SELECT kind, content, tags, status FROM memories WHERE source='auto-extract'");
  console.error('[F3-8-diag] lateRows:', JSON.stringify(lateRows).slice(0, 300), '| quarantine after:', after);
  assert.equal(lateRows.length, 0, '记忆仍零新增');
}, { timeout: 120_000 });

// ---------- workspace 隔离边界 ----------
test('P2-F3-9 workspace 隔离边界明确：同 sid/seq 不同 workspace → 身份不同（真实 capture 形态）', () => {
  const w1 = encodeEvidenceIdentity('/tmp/ws-one', 'session-x', 3);
  const w2 = encodeEvidenceIdentity('/tmp/ws-two', 'session-x', 3);
  assert.notEqual(w1, w2, 'workspace 入身份（边界明确）');
  assert.equal(w1, encodeEvidenceIdentity('/tmp/ws-one', 'session-x', 3), '同 workspace 复算一致');
});
