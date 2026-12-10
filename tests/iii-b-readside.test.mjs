// III-B 读侧权威验收（启动令 §三/§八 B-G5）——核心不变量：撤销权威 COMMIT 后正常读取立即不可提供（不依赖异步消费者）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeEvidenceIdentity, evidenceContentHash } from '../server/evidence-foundation.mjs';
import { encodeJobKey } from '../server/recall-utils.mjs';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); if (process.env.RC_KEEP !== '1') t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS = '/tmp/iiib-ws';

const mockRespond = () => JSON.stringify([{ kind: 'fact', content: 'III-B 替身结果固定文本', evidence_quote: '' }]);
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c);
  req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: mockRespond() } }], usage: {} })); });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
mock.unref();
let mockPort = mock.address().port;
let currentTag = 'init';
const hitsByTag = [];
mock.on('request', () => {});

async function spawnServer(dir) {
  writeConfigSource(dir, { allowRemote: true });
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'iiib', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3000);
  return child;
}
const rpc = (child, method, params, timeoutMs = 30000) => new Promise((resolve) => {
  const id = Math.floor(Math.random() * 1e6);
  let done = false;
  const on = (d) => { const s = String(d); for (const line of s.split('\n').filter(Boolean)) { try { const j = JSON.parse(line); if (j.id === id && !done) { done = true; clearTimeout(timer); child.stdout.off('data', on); resolve(j); } } catch {} } };
  const timer = setTimeout(() => { if (!done) { done = true; child.stdout.off('data', on); resolve({ error: { message: 'rpc-timeout（响应超时——显式失败而非挂死）' } }); } }, timeoutMs);
  child.stdout.on('data', on);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
async function dispatchTask(t, dir, { sid = 'session-iiib', rev, seqBase = 300, texts, tag } = {}) {
  currentTag = tag ?? `b-${rev}`;
  const items = (texts ?? ['III-B 输入']).map((raw, i) => {
    const inputText = `[message_date=2026-12-10] ${raw}`;
    return { identity: encodeEvidenceIdentity(WS, sid, seqBase + i), seq: seqBase + i, rawHash: evidenceContentHash(raw), inputHash: evidenceContentHash(inputText), workspace: WS, inputText };
  });
  const job = { protocol: 'ii-p2', sessionId: sid, rev: rev ?? new Date().toISOString(), date: '2026-12-10', cwd: WS, texts: items.map((i) => i.inputText), evidenceInputs: items.map(({ identity, seq, rawHash, inputHash, inputText, workspace }) => ({ identity, seq, rawHash, inputHash, inputText, workspace })), llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' } };
  fs.mkdirSync(path.join(dir, 'extraction-jobs'), { recursive: true });
  const jobFile = path.join(dir, 'extraction-jobs', `${sid}-${job.rev.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: sid, rev: job.rev, jobFile: path.basename(jobFile) }) + '\n');
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) { const l = auditLog(dir); if (l.includes(`"revision":"${job.rev}"`) && l.includes('job_dispatched')) break; await sleep(400); }
  return { rev: job.rev, items };
}
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');
const db1 = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).get(...args); d.close(); return r; };
const dbq = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).all(...args); d.close(); return r; };
const waitForMem = async (dir, like) => { const d = Date.now() + 45000; while (Date.now() < d) { const m = db1(dir, "SELECT id, version FROM memories WHERE source='auto-extract' AND kind='fact' AND status='active' AND content LIKE ?", `%${like}%`); if (m) return m; await sleep(500); } return null; };

// RB-1（B-G5.1/2/7）：合法记忆可读 → 撤销 COMMIT 后**立即**不可读（不等消费节拍）→ dormant/all 不绕过 → 重启后仍拒绝
test('RB-1 撤销 COMMIT 后即时不可达：立即/dormant/all/重启后均拒绝（外审 §三 核心不变量）', async (t) => {
  const dir = temp(t, 'iiib-rb1-');
  let child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rb1';
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['RB-1 撤销即时不可达输入'], tag: 'RB1-a' });
  const mem = await waitForMem(dir, '替身结果');
  assert.ok(mem, '合法记忆提交在场');
  const r1 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '替身结果' } });
  assert.ok(String(r1?.result?.content?.[0]?.text ?? '').includes('替身结果'), '撤销前正常读取（B-G5.1）');
  // 撤销 COMMIT（直写权威位——撤销入口的最小等价形态）后**立即**读取（不等 10s 消费节拍）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=?').run(new Date().toISOString(), sid);
  fdb.close();
  const r2 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '替身结果' } });
  assert.ok(!String(r2?.result?.content?.[0]?.text ?? '').includes('替身结果'), '撤销 COMMIT 后立即不可读（无异步安全窗口）');
  const r3 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '替身结果', scope: 'dormant' } });
  const r4 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '替身结果', scope: 'all' } });
  assert.ok(!String(r3?.result?.content?.[0]?.text ?? '').includes('替身结果') && !String(r4?.result?.content?.[0]?.text ?? '').includes('替身结果'), 'dormant/all 不绕过（B-G5.8）');
  const rId = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { id: mem.id } });
  assert.ok(!String(rId?.result?.content?.[0]?.text ?? '').includes('替身结果'), '按 ID 精确读取同样拒绝');
  // 重启后历史撤销事实仍约束（B-G5.7）
  child.kill('SIGKILL');
  await sleep(1200);
  child = await spawnServer(dir);
  const dS7 = Date.now() + 20000;
  while (Date.now() < dS7 && !auditLog(dir).includes('"op":"server_started"')) await sleep(200);
  const startedCount = auditLog(dir).split('\n').filter((l) => l.includes('"op":"server_started"')).length;
  assert.ok(startedCount >= 2, '重启 server 真实就绪（排除 abort 假绿——server_started 两次在场）');
  const r5 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '替身结果' } });
  const r5Text = String(r5?.result?.content?.[0]?.text ?? '');
  assert.ok(r5Text.length > 5, '重启后读侧响应真实（非 timeout 占位）');
  assert.ok(!r5Text.includes('替身结果'), '重启后历史撤销仍拒绝（B-G5.7）');
}, { timeout: 180_000 });

// RB-2（B-G5.3）：Correct 继承记忆与 Summary 同步失去提供资格
test('RB-2 Correct 接棒与 Summary 同步失效：撤销后两者均不可读', async (t) => {
  const dir = temp(t, 'iiib-rb2-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rb2';
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['RB-2 场景输入'], tag: 'RB2-a' });
  const mem = await waitForMem(dir, '替身结果');
  assert.ok(mem, '基线 fact 在场');
  // 等 Summary（episode）入库
  let summ = null;
  const dS = Date.now() + 45000;
  while (Date.now() < dS && !summ) { summ = db1(dir, "SELECT id, version FROM memories WHERE kind='episode' AND status='active' AND tags LIKE 'summary,%'"); await sleep(500); }
  assert.ok(summ, 'Summary 在场');
  const r0 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '会话摘要' } });
  assert.ok(String(r0?.result?.content?.[0]?.text ?? '').includes('会话摘要') || String(r0?.result?.content?.[0]?.text ?? '').includes('摘要'), 'Summary 撤销前可读');
  // Correct 接棒
  const rC = await rpc(child, 'tools/call', { name: 'memory_correct', arguments: { id: mem.id, expected_version: mem.version, content: 'RB-2 纠正版（Correct 接棒）', reason: 'III-B 验证' } });
  assert.ok(rC?.result, 'Correct 成功');
  const newMem = db1(dir, "SELECT id FROM memories WHERE content LIKE '%RB-2 纠正版%' AND status='active'");
  assert.ok(newMem, '接棒行入库');
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=?').run(new Date().toISOString(), sid);
  fdb.close();
  const r1 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: 'RB-2 纠正版' } });
  assert.ok(!String(r1?.result?.content?.[0]?.text ?? '').includes('RB-2 纠正版'), 'Correct 接棒记忆同步失去资格（B-G5.3）');
  const r2 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '替身结果' } });
  assert.ok(!String(r2?.result?.content?.[0]?.text ?? '').includes('替身结果'), '原记忆同步失效');
  const r3 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '会话摘要' } });
  assert.ok(!String(r3?.result?.content?.[0]?.text ?? '').includes('会话摘要'), 'Summary 同步失效（权威 manifest 依赖）');
}, { timeout: 180_000 });

// RB-3（B-G5.4/5）：多层 alias 下游失效 + 独立/上游无关分支不误伤 + 撤销前独立合法记忆保持可读
test('RB-3 多层 alias 下游失效：origin→a1→a2 依赖记忆失效，独立来源与上游不误伤，撤销前独立记忆保持可读（B-G5.4/5）', async (t) => {
  const dir = temp(t, 'iiib-rb3-');
  let child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const ts = new Date().toISOString();
  // 库夹具：origin → a1 → a2 两层 alias 链 + 三条记忆分别依赖 origin/a1/a2 + 一条独立来源记忆
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'RB3 origin 依赖记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'RB3 a1 依赖记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (3, 'fact', 'RB3 a2 依赖记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (4, 'fact', 'RB3 独立来源记忆（撤销前在场）', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (5, 'fact', 'RB3 上游无关分支记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-origin', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-a1', 'ws', 's', 2, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-ind', 'ws2', 's2', 1, 'h2', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-up', 'ws3', 's3', 1, 'h3', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-a1', 'ev-origin', 'fork-seed', 'parentSession-header', ?)").run(ts);
  fdb.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-a2', 'ev-a1', 'fork-seed', 'parentSession-header', ?)").run(ts);
  for (const [mid, ev] of [[1, 'ev-origin'], [2, 'ev-a1'], [3, 'ev-a2'], [4, 'ev-ind'], [5, 'ev-up']])
    fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (?,?,?,?,?,?)").run(mid, ev, 'j', 1, 'mh', ts);
  fdb.close();
  // 先重启（触发器/迁移公共路径装好）+ 撤销前各自可读（B-G5.5 撤销前独立合法记忆保持可读——ID 精确读取不依赖检索打分）
  child.kill('SIGKILL'); await sleep(800); child = await spawnServer(dir);
  for (const mid of [1, 2, 3, 4, 5]) {
    const r = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { id: mid } });
    assert.ok(String(r?.result?.content?.[0]?.text ?? '').length > 10, `撤销前 #${mid} 可读`);
  }
  // 撤销 origin（上游）→ 下游 a1/a2 失效；独立 ev-ind 不误伤；上游 ev-up 无关分支不误伤
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-origin'").run(new Date().toISOString());
  fdb2.close();
  for (const mid of [1, 2, 3]) {
    const r = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { id: mid } });
    assert.ok(!String(r?.result?.content?.[0]?.text ?? '').includes('RB3'), `依赖被撤来源的记忆 #${mid} 失效（含多层 alias 下游——B-G5.4）`);
  }
  for (const mid of [4, 5]) {
    const r = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { id: mid } });
    assert.ok(String(r?.result?.content?.[0]?.text ?? '').includes('RB3'), `独立/上游无关记忆 #${mid} 不误伤`);
  }
  assert.equal(db1(dir, 'SELECT status FROM memories WHERE id=4').status, 'active', '撤销前已存在的独立合法记忆保持可读（B-G5.5）');
}, { timeout: 180_000 });

// RB-4（B-G5.6/11）：memory:id 锚缺失时权威读侧仍拒绝 + deps 指向缺失 Evidence fail-closed
test('RB-4 锚缺失与依赖指向缺失：权威判定不依赖失效锚记录（B-G5.6）+ 缺失 Evidence fail-closed（B-G5.11）', async (t) => {
  const dir = temp(t, 'iiib-rb4-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'RB4 锚缺失场景记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'RB4 依赖指向缺失记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-rb4', 'ws', 's', 1, 'h', 1, ?)").run(ts); // 已撤销（触发器安装前形态——无锚）
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-rb4', 'j', 1, 'mh', ?)").run(ts);
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (2, 'ev-missing', 'j', 1, 'mh', ?)").run(ts); // deps 指向不存在 Evidence
  fdb.close();
  const r1 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '锚缺失场景' } });
  assert.ok(!String(r1?.result?.content?.[0]?.text ?? '').includes('锚缺失场景'), '锚缺失时权威读侧仍拒绝（历史撤销事实约束——B-G5.6）');
  const r2 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '依赖指向缺失' } });
  assert.ok(!String(r2?.result?.content?.[0]?.text ?? '').includes('依赖指向缺失'), 'deps 指向缺失 Evidence → fail-closed 拒绝（B-G5.11）');
}, { timeout: 90_000 });

// RB-5（B-G5.10）：Current.md 物化视图不返回已失效内容
test('RB-5 Current.md 物化视图：撤销后重新生成不含失效内容（B-G5.10）', async (t) => {
  const dir = temp(t, 'iiib-rb5-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-rb5';
  const { rev } = await dispatchTask(t, dir, { sid, texts: ['RB-5 物化视图输入'], tag: 'RB5-a' });
  const mem = await waitForMem(dir, '替身结果');
  assert.ok(mem, '基线在场');
  await sleep(2000); // 等 current.md 物化（撤销前形态）
  // 撤销 + 触发重新生成（新写入驱动 regenerate）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=?').run(new Date().toISOString(), sid);
  fdb.close();
  await rpc(child, 'tools/call', { name: 'memory_remember', arguments: { kind: 'fact', content: 'RB-5 撤销后新增正常记忆（驱动重建）' } });
  const dR = Date.now() + 20000;
  let cm = '';
  while (Date.now() < dR) {
    try { cm = fs.readFileSync(path.join(dir, 'current.md'), 'utf8'); } catch {}
    if (cm.includes('RB-5 撤销后新增正常记忆')) break;
    await sleep(500);
  }
  assert.ok(cm.includes('RB-5 撤销后新增正常记忆'), '撤销后正常记忆仍入 Current（合法提供不误伤）');
  assert.ok(!cm.includes('替身结果'), 'Current.md 不返回已失效内容（B-G5.10）');
}, { timeout: 120_000 });

// RB-6（B-G5.12）：旧协议/历史兼容不回归（有 deps 前旧记忆零 deps 兼容读取）
test('RB-6 历史兼容：legacy 零 deps 记忆正常读取（撤销不误伤无 deps 记忆）', async (t) => {
  const dir = temp(t, 'iiib-rb6-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'RB6 legacy 零依赖历史记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-rb6', 'ws', 's', 1, 'h', 1, ?)").run(ts); // 某来源已撤销
  fdb.close();
  const r = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: 'legacy 零依赖历史记忆' } });
  assert.ok(String(r?.result?.content?.[0]?.text ?? '').includes('legacy 零依赖历史记忆'), '零 deps legacy 记忆正常读取（历史兼容治理——不误删全部历史记忆，B-G5.12）');
}, { timeout: 90_000 });
