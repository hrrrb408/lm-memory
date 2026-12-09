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
import { encodeJobKey } from '../server/recall-utils.mjs';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const HELPER = fileURLToPath(new URL('../plugin/lib/extract-helper.mjs', import.meta.url));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); if (process.env.RC_KEEP !== '1') t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS = '/tmp/iip2-rc-ws';
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// mock LLM：按场景 tag 归属替身接收记录（P2-FIX-3：避免 detached Helper 请求串扰）
// F3-10（断言 D）：holdRequests 挂起已到达的请求不响应——制造「首次请求后撤销权威」的真实窗口。
const hitsByTag = [];
let mockRespond = () => JSON.stringify({ choices: [{ message: { content: JSON.stringify([{ kind: 'fact', content: `替身结果 ${Date.now()}`, evidence_quote: '' }]) } }], usage: {} });
let holdRequests = false;
let holdFromN = 1; // F3-13：从第 N 个请求起挂起（1=全部挂起；2=首请求放行、后续挂起）
const tagReqCount = {};
const heldResponses = [];
const releaseHeld = () => { for (const res of heldResponses.splice(0)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: mockRespond() } }], usage: {} })); } };
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const n = (tagReqCount[currentTag] = (tagReqCount[currentTag] ?? 0) + 1);
    hitsByTag.push({ tag: currentTag, body, seq: n });
    if (holdRequests && n >= holdFromN) { heldResponses.push(res); return; } // 挂起：请求已到达（计入 hits）但不响应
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
// F3-2（断言 A）：seqs 显式指定 texts[i] 绑定的 seq——构造 identity 规范排序与发言顺序相反。
// F3-11（断言 E）：legacy=true 产出旧协议 job（无 protocol/evidenceInputs——真实历史形态）。
async function dispatchTask(t, dir, { sid = 'session-realchain', rev, seqBase = 100, texts, tag, revokeAll = false, seqs, legacy = false } = {}) {
  currentTag = tag ?? `rc-${rev}`;
  const seqList = seqs ?? (texts ?? []).map((_, i) => seqBase + i);
  const items = (texts ?? ['输入甲', '输入乙']).map((raw, i) => {
    const inputText = legacy ? raw : `[message_date=2026-12-09] ${raw}`;
    const rawHash = evidenceContentHash(raw);
    return { identity: encodeEvidenceIdentity(WS, sid, seqList[i]), seq: seqList[i], rawHash, inputHash: evidenceContentHash(inputText), workspace: WS, inputText };
  });
  try {
    const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
    if (revokeAll) fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE workspace=?').run(new Date().toISOString(), WS);
    fdb.close();
    const job = legacy ? {
      sessionId: sid, rev: rev ?? new Date().toISOString(), date: '2026-12-09', cwd: WS,
      texts: items.map((i) => i.inputText),
      llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' },
    } : {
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

// ---------- 断言 A：不同文本 + identity 规范排序与发言顺序相反 ----------
test('P2-F3-2 不同文本且 identity 规范排序与发言顺序相反：权威 position 对账通过 + 实际模型输入保持发言顺序（外审纠偏断言 A）', async (t) => {
  const dir = temp(t, 'iip2-rc2-');
  const child = await spawnServer(dir);
  t.after(() => { child.kill('SIGKILL'); });
  const sid = 'session-rc-order';
  // 确定性反序构造：规范编码按 identity 字典序升序；发言顺序 texts[0] 在前。
  // 取 identity 字典序较大的 seq 放发言首位 → manifest 规范序与发言顺序必然相反
  //（identity=sha256(ws‖sid‖seq) 字典序与 seq 数值序无关——按实测值分派，不依赖运气）。
  const idA = encodeEvidenceIdentity(WS, sid, 100);
  const idB = encodeEvidenceIdentity(WS, sid, 101);
  const bigSeq = idA > idB ? 100 : 101;
  const smallSeq = bigSeq === 100 ? 101 : 100;
  const textBig = '反序场景先发言的文本甲';
  const textSmall = '反序场景后发言的文本乙';
  assert.notEqual(textBig, textSmall, '两条真实不同文本（外审纠偏：不得用 [same,same] 冒充）');
  const { rev, items, log } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: [textBig, textSmall], seqs: [bigSeq, smallSeq], tag: 'F3-2' });
  assert.ok(log.includes('evidence_gate_manifest_created'), '证据门 manifest 创建');
  assert.notEqual(items[0].identity, items[1].identity, '不同文本不同 seq 身份分离');
  // 反序构造自检：权威 manifest 规范序（identity 升序）第一条的发言位置=1（即第 2 条发言）——两序相反成立
  const manRow = db1(dir, 'SELECT entries FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
  assert.ok(manRow, '权威 manifest 在场');
  const manEntries = JSON.parse(manRow.entries);
  assert.equal(manEntries[0].position, 1, 'manifest 规范序与发言顺序相反（构造成立）');
  assert.equal(manEntries[1].position, 0, 'position 绑定发言顺序下标');
  // Helper 消费通过：transformed 审计在场（旧实现下标对齐错配 → exit 3 无审计——红灯形态）
  let tr = null;
  const trDeadline = Date.now() + 25000;
  while (Date.now() < trDeadline) {
    const l2 = auditLog(dir);
    tr = l2.split('\n').filter((l) => l.includes('helper_input_transformed')).map((l) => JSON.parse(l)).pop() ?? null;
    if (tr) break;
    await sleep(400);
  }
  assert.ok(tr, 'Helper 权威 position 对账通过（转换审计在场——旧实现反序即拒）');
  const recomputed = sha(`lm-inputs-v1\u0000${JSON.stringify(items.map((i) => i.inputText))}`); // 公式与 Server/Helper 同源（发言顺序序列化）
  assert.equal(tr.inputsHash.slice(0, 16), recomputed.slice(0, 16), 'transformed 审计 inputsHash 复算一致（发言顺序）');
  // 实际模型输入保持发言顺序：替身请求体中先发言文本（编号 1）在后发言文本（编号 2）之前
  const hit = hitsByTag.filter((h) => h.tag === 'F3-2').pop();
  assert.ok(hit, '替身收到请求（场景归属）');
  const iBig = hit.body.indexOf(textBig), iSmall = hit.body.indexOf(textSmall);
  assert.ok(iBig >= 0 && iSmall >= 0, '替身接收字节含两条输入文本');
  assert.ok(iBig < iSmall, '实际模型输入保持发言顺序（不按 identity 重排）');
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

// ---------- 断言 B（II-P2）→ P3 语义继承：隔离门禁解除后合法候选经事务内复检提交为有效记忆 + 账本 done + 回执清理 ----------
// 语义演进说明（外审启动令 §三 P3-G4）：II-P2「一律隔离零有效记忆」已被批准解除；本测试更新为 P3 形态——
// 合法候选经「事务内复检权威提交」路径入库（非旧协议路径），done/回执清理/不重复消费语义维持。
test('P2-F3-8（P3 语义）合法候选事务内复检提交为有效记忆 + deps 持久化 + 账本 done + 回执清理', async (t) => {
  const dir = temp(t, 'iip2-rc8-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-gate';
  const { rev } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['候选提交语义输入'], tag: 'F3-8' });
  const d1 = Date.now() + 45000;
  let mems = [], doneRow = null, deps = [], man = null;
  while (Date.now() < d1) {
    mems = dbq(dir, "SELECT kind, content, tags, status FROM memories WHERE source='auto-extract' AND status='active'");
    doneRow = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    man = db1(dir, 'SELECT manifest_hash, entries FROM trusted_manifests WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev));
    deps = man ? dbq(dir, 'SELECT memory_id, evidence_identity FROM memory_evidence_deps WHERE job_id=? AND epoch=1', encodeJobKey(sid, rev)) : [];
    if (doneRow?.status === 'done' && mems.length >= 1) break;
    await sleep(500);
  }
  assert.equal(doneRow?.status, 'done', '账本 done（复检提交=合法终态处置，双向集合等式含 cand:）');
  assert.ok(mems.length >= 1, '合法候选经事务内复检提交为有效记忆（P3 权威提交路径）');
  assert.ok(man && deps.length >= 1, '依赖边同事务持久化（记忆有效且来源关系在场）');
  const receiptsDir = path.join(dir, 'extraction-jobs', 'receipts');
  const rcLeft = fs.existsSync(receiptsDir) ? fs.readdirSync(receiptsDir).filter((x) => x.endsWith('.json')) : [];
  assert.equal(rcLeft.length, 0, '结算后回执清理');
  // 不重复消费：队列无残留重放（候选已终态消费）
  const before = mems.length;
  await sleep(22000);
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, before, '不重复消费循环（幂等）');
}, { timeout: 120_000 });

// ---------- 断言 C（II-P2 → P3 语义）：「无法确认」候选的隔离持久化故障保留 → 恢复处置 → 重放幂等 ----------
// P3 语义说明：gate 解除后 quarantine 仅承载「无法确认」候选；fencing（M0-B）已覆盖账本行态错误
//（owner/epoch/租约/终态全部在 fence 出口拒绝）——唯一 fence 拦不住的 unconfirmed 形态=快照权威缺失
//（evidence_snapshots 行被删：entries 健康但快照哈希复核无法确认）。本测试验证该分支的
// 隔离持久化故障→候选保留待处理→故障解除原路恢复（gate:eid 隔离处置）→重放不重复隔离。
test('P2-F3-8b（P3 语义）快照缺失 unconfirmed 候选隔离持久化故障保留 → 恢复 gate:eid 处置 → 重放不重复隔离', async (t) => {
  const dir = temp(t, 'iip2-rc8b-');
  let child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-8b';
  const qDir = path.join(dir, 'extraction-jobs', 'quarantine');
  const qFile = path.join(qDir, 'pending-memories.jsonl');
  const pendFile = path.join(dir, 'pending-memories.jsonl');
  const pendLines = () => (fs.existsSync(pendFile) ? fs.readFileSync(pendFile, 'utf8').split('\n').filter(Boolean) : []);
  // 阶段1：基线任务 A 完成提交与结算（合法复检提交形态在位——基线计数锚）
  await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['基线提交输入'], tag: 'F3-8b-base', seqBase: 400 });
  const d1 = Date.now() + 45000;
  let baselineMem = 0;
  while (Date.now() < d1) {
    baselineMem = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length;
    const st = db1(dir, "SELECT status FROM extract_jobs WHERE session_id=? AND revision LIKE '2%'", sid);
    if (baselineMem >= 1 && st?.status === 'done') break;
    await sleep(500);
  }
  assert.ok(baselineMem >= 1, '基线任务提交在场（合法复检提交形态）');
  // 阶段2：任务 B（running）派发 → 快照权威删除（fence 拦不住的 unconfirmed 形态）→ quarantine 预置为文件
  const revB = new Date(Date.now() + 2000).toISOString();
  currentTag = 'F3-8b';
  await dispatchTask(t, dir, { sid, rev: revB, texts: ['快照缺失场景输入'], tag: 'F3-8b', seqBase: 500 });
  const dW = Date.now() + 25000;
  let jobLog = '';
  while (Date.now() < dW) {
    jobLog = auditLog(dir);
    if (jobLog.includes(`"revision":"${revB}"`) && jobLog.includes('job_dispatched')) break;
    await sleep(400);
  }
  assert.ok(jobLog.includes(`"revision":"${revB}"`) && jobLog.includes('job_dispatched'), '任务 B running 派发');
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  const jobKeyB = encodeJobKey(sid, revB);
  const manB = fdb.prepare('SELECT snapshot_id FROM trusted_manifests WHERE job_id=? AND epoch=1').get(jobKeyB);
  assert.ok(manB, '任务 B manifest 在场');
  fdb.prepare('DELETE FROM evidence_snapshots WHERE snapshot_id=?').run(manB.snapshot_id); // 快照权威删除（unconfirmed）
  fdb.close();
  fs.mkdirSync(path.dirname(qDir), { recursive: true });
  fs.writeFileSync(qDir, 'not-a-directory\n', { mode: 0o600 }); // quarantine 持久化故障预置
  // 阶段3：B 候选发布消费 → unconfirmed + quarantine 写失败 → 候选保留待处理（零确认消费）
  let gateFail = null;
  const d3 = Date.now() + 45000;
  while (Date.now() < d3) {
    gateFail = auditLog(dir).split('\n').filter((l) => l.includes('evidence_gate_quarantined_unconfirmed')).map((l) => JSON.parse(l)).filter((j) => j.quarantined === false).pop() ?? null;
    if (gateFail) break;
    await sleep(500);
  }
  assert.ok(gateFail, '隔离持久化失败审计在场（unconfirmed+quarantined:false）');
  assert.ok(pendLines().length >= 1, '故障时候选保留待处理（零确认消费）');
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, baselineMem, '故障期零有效记忆新增');
  // 阶段4：故障解除 → 下轮消费原路恢复 gate:eid 隔离处置（不伪造终态）
  fs.rmSync(qDir, { force: true });
  let isoLines = [];
  const d4 = Date.now() + 45000;
  while (Date.now() < d4) {
    isoLines = fs.existsSync(qFile) ? fs.readFileSync(qFile, 'utf8').split('\n').filter(Boolean) : [];
    if (isoLines.length >= 1) break;
    await sleep(500);
  }
  assert.ok(isoLines.length >= 1, '故障解除后候选原路恢复 gate:eid 隔离处置（可恢复数据在场）');
  assert.equal(pendLines().length, 0, '恢复后队列消费干净');
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, baselineMem, '隔离处置零有效记忆');
  // 阶段5：真实重启 + 同候选重放 → gate 处置幂等 → 不重复隔离
  const replayEid = (() => { const e = JSON.parse(isoLines[0]).eid; return e.startsWith('cand:') ? e.slice(5) : e; })();
  const bRow = db1(dir, 'SELECT owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, revB);
  fs.appendFileSync(pendFile, JSON.stringify({ eid: replayEid, sessionId: sid, date: '2026-12-10', kind: 'fact', content: '快照缺失 unconfirmed 重放候选', tags: `auto,session:${sid}`, capturedAt: revB, extractedAt: new Date().toISOString(), eventDate: '2026-12-10', owner: bRow.owner, epoch: bRow.lease_epoch }) + '\n');
  child.kill('SIGKILL');
  await sleep(1500);
  child = await spawnServer(dir);
  const beforeReplay = isoLines.length;
  const d5 = Date.now() + 30000;
  let isoAfter = beforeReplay;
  while (Date.now() < d5) {
    isoAfter = fs.existsSync(qFile) ? fs.readFileSync(qFile, 'utf8').split('\n').filter(Boolean).length : 0;
    if (isoAfter > beforeReplay) break;
    await sleep(500);
  }
  assert.equal(isoAfter, beforeReplay, '重启后重放候选不重复隔离（gate 处置键幂等）');
  assert.equal(dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND status='active'").length, baselineMem, '重放后仍零有效记忆新增');
}, { timeout: 180_000 });

// ---------- workspace 隔离边界 ----------
test('P2-F3-9 workspace 隔离边界明确：同 sid/seq 不同 workspace → 身份不同（真实 capture 形态）', () => {
  const w1 = encodeEvidenceIdentity('/tmp/ws-one', 'session-x', 3);
  const w2 = encodeEvidenceIdentity('/tmp/ws-two', 'session-x', 3);
  assert.notEqual(w1, w2, 'workspace 入身份（边界明确）');
  assert.equal(w1, encodeEvidenceIdentity('/tmp/ws-one', 'session-x', 3), '同 workspace 复算一致');
});

// ---------- 断言 D：首次请求后撤销权威 → 后续实际请求被拒 ----------
test('P2-F3-10 首次请求后撤销来源/执行权威 → 后续实际请求被拒（外审纠偏断言 D：每次实际发送前复检）', async (t) => {
  // 场景1：撤销来源（证据撤销权威）——挂起首请求制造真实窗口
  {
    const dir = temp(t, 'iip2-rc10a-');
    const child = await spawnServer(dir);
    t.after(() => { try { child.kill('SIGKILL'); } catch {} });
    holdRequests = true;
    await dispatchTask(t, dir, { sid: 'session-rc-hold', rev: new Date().toISOString(), texts: ['请求间撤销来源输入'], tag: 'F3-10a' });
    const d0 = Date.now() + 30000;
    while (Date.now() < d0 && !hitsByTag.some((h) => h.tag === 'F3-10a')) await sleep(300);
    assert.ok(hitsByTag.some((h) => h.tag === 'F3-10a'), '首次请求已发出并被挂起（窗口就绪）');
    const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
    fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=?').run(new Date().toISOString()); // 窗口内撤销来源
    fdb.close();
    holdRequests = false;
    releaseHeld(); // 首响应放行 → helper 进入摘要请求 → 请求前权威复检
    let revAudit = null;
    const d1 = Date.now() + 30000;
    while (Date.now() < d1) {
      const hit = auditLog(dir).split('\n').filter((l) => l.includes('extract_revoked_evidence_before_request')).pop();
      if (hit) { revAudit = JSON.parse(hit); break; }
      await sleep(400);
    }
    assert.ok(revAudit, '后续实际请求前权威复检拒绝审计在场');
    assert.match(String(revAudit.stage ?? ''), /^llm-attempt/, '拒绝发生在请求前（非响应后）');
    await sleep(8000); // 迟到窗口收敛（无第二请求的稳定基线）
    const after = hitsByTag.filter((h) => h.tag === 'F3-10a').length;
    assert.equal(after, 1, '撤销后零新增模型请求（首请求唯一）');
    const memRows = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract'");
    assert.equal(memRows.length, 0, '撤销后候选未消费为有效记忆（exit 3 job 保留）');
    child.kill('SIGKILL');
  }
  // 场景2：撤销执行权威（M0-A 事实源收紧）——同窗口形态
  {
    const dir = temp(t, 'iip2-rc10b-');
    const child = await spawnServer(dir);
    t.after(() => { try { child.kill('SIGKILL'); } catch {} });
    holdRequests = true;
    await dispatchTask(t, dir, { sid: 'session-rc-hold2', rev: new Date().toISOString(), texts: ['请求间撤销授权输入'], tag: 'F3-10b' });
    const d0 = Date.now() + 30000;
    while (Date.now() < d0 && !hitsByTag.some((h) => h.tag === 'F3-10b')) await sleep(300);
    assert.ok(hitsByTag.some((h) => h.tag === 'F3-10b'), '首次请求已发出并被挂起（窗口就绪）');
    writeConfigSource(dir, { allowRemote: false }); // 窗口内撤销执行授权（事实源）
    holdRequests = false;
    releaseHeld();
    let revAudit = null;
    const d1 = Date.now() + 30000;
    while (Date.now() < d1) {
      const hit = auditLog(dir).split('\n').filter((l) => l.includes('extract_revoked_mid_run')).pop();
      if (hit) { revAudit = JSON.parse(hit); break; }
      await sleep(400);
    }
    assert.ok(revAudit, '执行权威撤销后外呼终止审计在场');
    assert.equal(revAudit.stage, 'llm-attempt', '终止发生在下一次实际请求前');
    await sleep(8000);
    const after = hitsByTag.filter((h) => h.tag === 'F3-10b').length;
    assert.equal(after, 1, '授权撤销后零新增模型请求（首请求唯一）');
    child.kill('SIGKILL');
  }
}, { timeout: 180_000 });

// ---------- 断言 E：新协议无历史上下文 + 旧协议保持原行为 ----------
test('P2-F3-11 新协议无历史上下文 + 旧协议保持原行为（外审纠偏断言 E：previousMemories 仅 ii-p2 禁用）', async (t) => {
  const dir = temp(t, 'iip2-rc11-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-legacy';
  // seed 历史记忆（Server previousMemories 查询的命中源：auto-extract active + session 标签）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  const ts = new Date().toISOString();
  fdb.prepare("INSERT INTO memories (kind, content, tags, source, status, created_at, updated_at) VALUES ('fact', '历史上下文事实种子', ?, 'auto-extract', 'active', ?, ?)").run(`auto,session:${sid}`, ts, ts);
  fdb.close();
  // 场景1：ii-p2 新协议 → previousMemories 强制空（无历史上下文——Server DB 查询≠历史来源完整可信）
  const r1 = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['新协议输入'], tag: 'F3-11a' });
  const snapPath1 = path.join(dir, 'extraction-jobs', 'work', encodeJobKey(sid, r1.rev), 'e1', 'input.json');
  assert.ok(fs.existsSync(snapPath1), '新协议派发快照在场');
  const snap1 = JSON.parse(fs.readFileSync(snapPath1, 'utf8'));
  assert.deepEqual(snap1.previousMemories, [], 'ii-p2 新协议无历史上下文（previousMemories 强制空）');
  assert.equal(snap1.inputSnapshot.includesPreviousMemories, false, 'inputsHash 绑定声明不含 previousMemories');
  // 场景2：旧协议（无 protocol/evidenceInputs——真实历史形态）→ previousMemories 原行为 + 候选直通
  const rev2 = new Date(Date.now() + 2000).toISOString();
  const r2 = await dispatchTask(t, dir, { sid, rev: rev2, texts: ['旧协议输入甲', '旧协议输入乙'], legacy: true, tag: 'F3-11b' });
  const snapPath2 = path.join(dir, 'extraction-jobs', 'work', encodeJobKey(sid, r2.rev), 'e1', 'input.json');
  assert.ok(fs.existsSync(snapPath2), '旧协议派发快照在场');
  const snap2 = JSON.parse(fs.readFileSync(snapPath2, 'utf8'));
  assert.ok(Array.isArray(snap2.previousMemories) && snap2.previousMemories.length >= 1, '旧协议 previousMemories 原行为（Server 查询填充不清空）');
  assert.equal(snap2.protocol, undefined, '旧协议无协议标记');
  assert.equal(snap2.inputSnapshot, undefined, '旧协议无输入快照（既有行为）');
  // 旧协议候选直通为有效记忆（无 trusted_manifests 行 → 不经证据门——原行为）
  const d = Date.now() + 50000;
  let legacyMem = 0, doneRow = null;
  while (Date.now() < d) {
    legacyMem = dbq(dir, "SELECT id FROM memories WHERE source='auto-extract' AND tags LIKE ? AND status='active'", `%session:${sid}%`).length;
    doneRow = db1(dir, 'SELECT status FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev2);
    if (legacyMem >= 2 && doneRow?.status === 'done') break; // seed + 旧协议直通候选 + 账本结算完成
    await sleep(500);
  }
  assert.ok(legacyMem >= 2, '旧协议候选直通为有效记忆（不经证据门——原行为保持）');
  assert.equal(doneRow?.status, 'done', '旧协议账本正常结算（原行为）');
}, { timeout: 180_000 });

// ---------- 断言 A：旧协议 previousMemories 实际模型消费（prompt 注入恢复） ----------
test('P2-F3-12 旧协议 prompt 注入已有主张与 supersedes 纠正提示 + ii-p2 完全禁用（外审微调 A：替身实际请求体断言）', async (t) => {
  const dir = temp(t, 'iip2-rc12-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-prompt';
  // seed 指定历史上下文（可被纠正的既有主张——supersedes 链路输入）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  const ts = new Date().toISOString();
  fdb.prepare("INSERT INTO memories (kind, content, tags, source, status, created_at, updated_at) VALUES ('fact', '用户当前定居在城市春晖市', ?, 'auto-extract', 'active', ?, ?)").run(`auto,session:${sid}`, ts, ts);
  fdb.close();
  // 场景1：旧协议——实际模型请求体必须包含指定历史上下文与纠正提示（外审 A：不检查实际模型消费=未验收）
  await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['我搬去城市临江市了'], legacy: true, tag: 'F3-12a' });
  const dA = Date.now() + 30000;
  let hitA = null;
  while (Date.now() < dA && !(hitA = hitsByTag.filter((h) => h.tag === 'F3-12a' && h.seq === 1).pop())) await sleep(300);
  assert.ok(hitA, '旧协议替身首请求到达');
  assert.ok(hitA.body.includes('已有主张'), '旧协议请求体注入「已有主张」段（supersedes 纠正提示恢复）');
  assert.ok(hitA.body.includes('supersedes_id') && hitA.body.includes('evidence_quote'), '旧协议请求体含 supersedes_id/evidence_quote 纠正输出提示');
  assert.ok(hitA.body.includes('用户当前定居在城市春晖市'), '旧协议请求体包含指定历史上下文（seed 主张逐字在场）');
  // 场景2：ii-p2 新协议——请求体不得包含指定历史上下文，也不得有「已有主张」段（完全禁用）
  const rev2 = new Date(Date.now() + 2000).toISOString();
  await dispatchTask(t, dir, { sid, rev: rev2, texts: ['新协议输入不涉及历史'], tag: 'F3-12b' });
  const dB = Date.now() + 30000;
  let hitB = null;
  while (Date.now() < dB && !(hitB = hitsByTag.filter((h) => h.tag === 'F3-12b' && h.seq === 1).pop())) await sleep(300);
  assert.ok(hitB, '新协议替身首请求到达');
  assert.ok(!hitB.body.includes('已有主张'), 'ii-p2 请求体无「已有主张」段（完全禁用）');
  assert.ok(!hitB.body.includes('用户当前定居在城市春晖市'), 'ii-p2 请求体不含指定历史上下文');
}, { timeout: 120_000 });

// ---------- 断言 B.3：真实执行权威变化（接管行态）后的请求拒绝 ----------
test('P2-F3-13 真实执行权威变化后原代次后续实际请求被拒（外审微调 B：M0-B 接管验证，非 M0-A 授权撤销）', async (t) => {
  const dir = temp(t, 'iip2-rc13-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-takeover';
  const prevRespond = mockRespond;
  mockRespond = () => '[]'; // facts 零候选（合法）——越过候选发布层，直测 summary 请求前的执行权威复检
  try {
    holdRequests = true; holdFromN = 1; // facts 请求挂起——接管发生在窗口内，summary 请求尚未发出
    await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['接管窗口输入'], tag: 'F3-13' });
    const d0 = Date.now() + 30000;
    while (Date.now() < d0 && !(hitsByTag.filter((h) => h.tag === 'F3-13').length >= 1)) await sleep(300);
    assert.ok(hitsByTag.filter((h) => h.tag === 'F3-13').length >= 1, 'facts 请求已挂起（接管窗口就绪）');
    // 窗口内真实执行权威变化：BCR-4 接管完成后的账本行态（新 owner + epoch 2 + 有效租约——加速等价形态，同 F3-6 认可口径）
    const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
    fdb.prepare("UPDATE extract_jobs SET owner='srv-takeover-f313', lease_epoch=2, lease_until='2027-01-01T00:00:00.000Z' WHERE session_id=?").run(sid);
    fdb.close();
    holdRequests = false;
    releaseHeld(); // 原代次 helper 处理 facts 响应（零候选）→ summary 请求前 authorityRecheck 执行身份复检
    let lost = null;
    const d1 = Date.now() + 30000;
    while (Date.now() < d1) {
      const hit = auditLog(dir).split('\n').filter((l) => l.includes('extract_lease_lost_before_request')).pop();
      if (hit) { lost = JSON.parse(hit); break; }
      await sleep(400);
    }
    assert.ok(lost, '执行权威变化后请求拒绝审计在场（extract_lease_lost_before_request）');
    assert.match(String(lost.stage ?? ''), /llm-attempt/, '拒绝发生在后续实际请求前');
    assert.equal(lost.epoch, 1, '被拒身份=原代次 epoch 1');
    await sleep(6000); // 迟到窗口收敛
    const after = hitsByTag.filter((h) => h.tag === 'F3-13').length;
    assert.equal(after, 1, '接管后原代次 summary 请求未发出（请求前被拒，零新增外发）');
  } finally { mockRespond = prevRespond; holdRequests = false; holdFromN = 1; delete tagReqCount['F3-13']; }
}, { timeout: 120_000 });

// ---------- 断言 B.2：manifest epoch 与可信 JOB_EPOCH 一致（跨代次 manifest 伪装拒绝） ----------
test('P2-F3-14 manifest epoch 与可信 JOB_EPOCH 不一致拒绝（外审微调 B：跨代次 manifest 自洽伪装不得放行）', async (t) => {
  const dir = temp(t, 'iip2-rc14-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-epoch-bind';
  const { rev } = await dispatchTask(t, dir, { sid, rev: new Date().toISOString(), texts: ['跨代次伪装输入'], tag: 'F3-14' });
  // 等原代次任务终态（回执/结算完成，账本行态稳定）
  const dW = Date.now() + 30000;
  let row = null;
  while (Date.now() < dW) {
    row = db1(dir, 'SELECT status, owner, lease_epoch FROM extract_jobs WHERE session_id=? AND revision=?', sid, rev);
    if (row?.status === 'done' || row?.status === 'failed') break;
    await sleep(500);
  }
  assert.ok(row, '原代次任务终态');
  // 跨代次伪装构造：epoch 2 manifest 行与快照 inputSnapshot 自洽（snapshot_id/manifest_hash/entries 全抄）——
  // 唯独 epoch 与可信 JOB_EPOCH(1) 不一致。权威收口：manifest 行自身 epoch 必须等于执行身份代次。
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  const man1 = fdb.prepare('SELECT snapshot_id, manifest_hash, entries, scope FROM trusted_manifests WHERE job_id=? AND epoch=1').get(encodeJobKey(sid, rev));
  fdb.prepare('INSERT INTO trusted_manifests (job_id, epoch, snapshot_id, scope, entries, manifest_hash, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(encodeJobKey(sid, rev), 2, man1.snapshot_id, man1.scope, man1.entries, man1.manifest_hash, new Date().toISOString());
  // 账本行恢复为运行中形态（夹具加速等价：任务仍在跑、owner/epoch/租约对 spawn 身份完全一致）——
  // 精确隔离「manifest epoch ↔ JOB_EPOCH 绑定」这一层防线（否则 done 行被既有 status 检查提前拦截，测不到目标层）。
  fdb.prepare("UPDATE extract_jobs SET status='running', lease_until='2027-01-01T00:00:00.000Z' WHERE session_id=? AND revision=?").run(sid, rev);
  fdb.close();
  const workDir = path.join(dir, 'extraction-jobs', 'work');
  const snapFiles = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name === 'input.json') snapFiles.push(p); } })(workDir);
  const tampered = JSON.parse(fs.readFileSync(snapFiles[0], 'utf8'));
  tampered.inputSnapshot.epoch = 2; // 快照自洽改绑 epoch 2（manifest_hash/snapshot_id 均与伪造行一致）
  const snapPath = path.join(dir, 'extraction-jobs', 'tampered-epoch.json');
  fs.writeFileSync(snapPath, JSON.stringify(tampered), { mode: 0o600 });
  // 以账本行真实 owner 直接 spawn（通过初始 assertLease——精确隔离 epoch 绑定这层防线）
  const code = await new Promise((resolve) => {
    const ch = spawn(process.execPath, [HELPER, snapPath], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test', LM_JOB_OWNER: row.owner, LM_JOB_EPOCH: '1' }, stdio: 'ignore' });
    ch.on('exit', (c) => resolve(c));
  });
  assert.equal(code, 3, 'manifest epoch(2) 与可信 JOB_EPOCH(1) 不一致 → helper 拒（exit 3）');
  const before = hitsByTag.filter((h) => h.tag === 'F3-14').length;
  await sleep(2000);
  assert.equal(hitsByTag.filter((h) => h.tag === 'F3-14').length, before, '伪装任务零模型请求');
}, { timeout: 120_000 });

// ---------- 断言 B.4：缺新协议必要字段不得降级为历史旧协议 ----------
test('P2-F3-15 权威登记在场但协议字段缺失 → 不得降级为历史旧协议（外审微调 B：fail-closed）', async (t) => {
  const dir = temp(t, 'iip2-rc15-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rc-downgrade';
  const rev = new Date().toISOString();
  // 权威登记在场（该任务键的 trusted_manifests 行——说明实为 ii-p2 任务，协议字段缺失/被剥离）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('INSERT INTO trusted_manifests (job_id, epoch, snapshot_id, scope, entries, manifest_hash, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(encodeJobKey(sid, rev), 1, 'snap-x', 'extract', '[]', 'h-'.padEnd(64, '0'), new Date().toISOString());
  fdb.close();
  const before = hitsByTag.length;
  await dispatchTask(t, dir, { sid, rev, texts: ['降级伪装输入'], legacy: true, tag: 'F3-15' }); // 无 protocol/evidenceInputs 的任务
  const d = Date.now() + 30000;
  let dg = null;
  while (Date.now() < d) {
    const hit = auditLog(dir).split('\n').filter((l) => l.includes('protocol_downgrade_rejected')).pop();
    if (hit) { dg = JSON.parse(hit); break; }
    await sleep(400);
  }
  assert.ok(dg, '降级拒绝审计在场（protocol_downgrade_rejected）');
  await sleep(6000);
  assert.equal(hitsByTag.filter((h) => h.tag === 'F3-15').length, 0, '降级任务零模型请求（不按历史旧协议直通）');
}, { timeout: 120_000 });
