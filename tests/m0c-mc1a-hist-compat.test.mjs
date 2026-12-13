// MC-1A 历史摘要兼容最终收口定向测试（外审令 §三/§四）——真实生产入口 + 实际 SQLite。
// H1/H2/H3/H4 四项断言 + U1/U2 不回退对照（同测试文件，b8fb95f 真实红灯 → 修改后绿灯）。
// 兼容分支受控条件：source==='auto-extract' + 唯一无歧义 session 标签 + created_at=任务 revision +
// 账本在场 + 无 provenance（已有 provenance 的记录不进标签回退分支）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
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
    init(tmo = 20000) { return request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc1a-hist', version: '1' } }, 1, tmo); },
  };
}
async function spawnServer(t, dir) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const rpc = makeRpc(child);
  await rpc.init();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { child, rpc };
}
const rpcText = (m) => m?.result?.content?.[0]?.text ?? (m?.error ? `ERR:${JSON.stringify(m.error).slice(0, 120)}` : JSON.stringify(m ?? {}).slice(0, 120));
const seedTask = (dir, sid, rev, status = 'running') => {
  const d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?, ?, ?, 1, 'srv-hist', 1, ?, 0, 0, ?)")
    .run(sid, rev, status, new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
  d.close();
};

// 外审 §三 夹具：legacy/r5 任务 + 原始事实（auto-extract，无 provenance）+ 两枚摘要（active/dormant，均无 provenance）
// + 冲突 provenance 独立摘要（不得被兼容分支误伤）+ 多标签历史摘要（来源不明确，不得猜测归属）
test('H1-H4 历史摘要兼容：合法历史 active/dormant 摘要失效 + 冲突 provenance 不误伤 + 多标签不猜测 + U1/U2 不回退', async (t) => {
  const dir = temp(t, 'lm-mc1aH-');
  const a = await spawnServer(t, dir);
  const R5 = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 'legacy', R5);      // legacy/r5 账本存在
  seedTask(dir, 'indep', '2026-12-07T01:00:00.000Z'); // 独立来源任务（冲突 provenance 指向它）
  // 原始事实：auto-extract、唯一标签 legacy、created_at=r5、无 provenance
  const factId = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'H 被遗忘的原始事实', 'auto,session:legacy', 'auto-extract', 'active', ?, ?)").run(R5, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  // 合法历史摘要①：active、唯一标签、无 provenance → 应 deleted（断言1）
  const sumActive = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'H 合法历史active摘要', 'summary,session:legacy', 'auto-extract', 'active', ?, ?)").run(R5, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  // 合法历史摘要②：dormant、唯一标签、无 provenance → 应 deleted（断言2）
  const sumDormant = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'H 合法历史dormant摘要', 'summary,session:legacy', 'auto-extract', 'dormant', ?, ?)").run(R5, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  // 冲突 provenance 独立摘要：provenance=indep（真实来源），tags 误导指向 legacy，active → 不得被兼容分支误伤（断言3）
  const sumConflict = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'H 冲突provenance独立摘要', 'summary,session:legacy', 'auto-extract', 'active', ?, ?)").run(R5, new Date().toISOString()); // 同 created_at=R5：确保命中兼容分支候选集再被 NOT EXISTS 排除（外审：增强测试证明力）
    d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, 'indep', '2026-12-07T01:00:00.000Z', ?)").run(Number(info.lastInsertRowid), JSON.stringify([{ message_index: 1, text: 'x' }]));
    d.close(); return Number(info.lastInsertRowid); })();
  // 来源不明确的历史摘要：多 session 标签（legacy+indep）、无 provenance → 不得猜测归属（断言4）
  const sumAmbiguous = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'H 多标签历史摘要', 'summary,session:legacy,session:indep', 'auto-extract', 'active', ?, ?)").run(R5, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  // U1 不回退对照：agent 行 + 伪标签 → 不登记任务级撤销（victim 账本不被误置）
  seedTask(dir, 'victim', R5);
  const agentRowId = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'H agent行伪标签', 'auto,session:victim', 'agent', 'active', ?, ?)").run(R5, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  // U2 不回退对照：provenance 权威真摘要失效（indep 任务行——独立来源）
  { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-u2', '2026-12-07T02:00:00.000Z', 'running', 1, 'srv-hist', 1, ?, 0, 0, ?)").run(new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
    d.close(); }
  const u2Fact = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'H U2对照源事实', 'auto,session:s-u2', 'auto-extract', 'active', '2026-12-07T02:00:00.000Z', ?)").run(new Date().toISOString());
    d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, 's-u2', '2026-12-07T02:00:00.000Z', ?)").run(Number(info.lastInsertRowid), JSON.stringify([{ message_index: 1, text: 'x' }]));
    d.close(); return Number(info.lastInsertRowid); })();
  const u2Sum = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'H U2对照真摘要', 'summary,session:s-u2', 'auto-extract', 'active', '2026-12-07T02:00:00.000Z', ?)").run(new Date().toISOString());
    d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, 's-u2', '2026-12-07T02:00:00.000Z', ?)").run(Number(info.lastInsertRowid), JSON.stringify([{ message_index: 1, text: 'x' }]));
    d.close(); return Number(info.lastInsertRowid); })();

  await a.rpc.call('memory_forget', { id: factId, reason: 'H 撤销 legacy/r5' });
  await a.rpc.call('memory_forget', { id: agentRowId, reason: 'H U1 对照（agent 行）' });
  await a.rpc.call('memory_forget', { id: u2Fact, reason: 'H U2 对照撤销' });

  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const st = (id) => d.prepare('SELECT status FROM memories WHERE id=?').get(id)?.status;
  const revLegacy = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('legacy', R5)}`);
  const revVictim = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('victim', R5)}`);
  const jobLegacy = d.prepare("SELECT status FROM extract_jobs WHERE session_id='legacy' AND revision=?").get(R5);
  const jobVictim = d.prepare("SELECT status FROM extract_jobs WHERE session_id='victim' AND revision=?").get(R5);
  const jobU2 = d.prepare("SELECT status, last_note FROM extract_jobs WHERE session_id='s-u2'").get();
  // 断言1/2：合法历史 active/dormant 摘要正确失效
  assert.equal(st(sumActive), 'deleted', `H1：合法历史 active 摘要正确失效（实际 ${JSON.stringify(st(sumActive))}）`);
  assert.equal(st(sumDormant), 'deleted', `H2：合法历史 dormant 摘要正确失效（实际 ${JSON.stringify(st(sumDormant))}）`);
  // 断言3：冲突 provenance 独立摘要不被兼容分支误伤
  assert.equal(st(sumConflict), 'active', `H3：冲突 provenance 独立摘要不被误伤（实际 ${JSON.stringify(st(sumConflict))}）`);
  // 断言4：来源不明确（多标签）历史摘要不被猜测归属
  assert.equal(st(sumAmbiguous), 'active', `H4：多标签历史摘要不被猜测归属（实际 ${JSON.stringify(st(sumAmbiguous))}）`);
  // 断言5：U1/U2 行为不回退
  assert.ok(!revVictim && jobVictim?.status === 'running', `H5a：U1 agent 伪标签不撤不回退（revVictim=${!!revVictim} victim=${JSON.stringify(jobVictim)}）`);
  assert.equal(jobU2?.status, 'failed', `H5b：U2 provenance 权威撤销不回退（实际 ${JSON.stringify(jobU2)}）`);
  assert.equal(st(u2Sum), 'deleted', `H5c：U2 真摘要失效不回退（实际 ${JSON.stringify(st(u2Sum))}）`);
  assert.ok(revLegacy && jobLegacy?.status === 'failed', `H：legacy/r5 撤销权威与任务终态在场（${JSON.stringify({ revLegacy: !!revLegacy, jobLegacy })}）`);
  // 撤销登记最小元数据（无 reason 自由文本）
  if (revLegacy) { const j = JSON.parse(revLegacy.value); assert.deepEqual(Object.keys(j).sort(), ['at', 'confidence', 'sourceOp'], `H：撤销记录最小元数据（实际 ${JSON.stringify(Object.keys(j))}）`); }
  d.close();
}, { timeout: 90_000 });

// H6 · 微调 1（外审 §二.1）反例：可信 provenance 在场但**对应账本不存在**——历史兼容分支不得失效摘要
// （原注释声称上游 derived/trusted 均验证账本，实际只有 derived 验证；trusted+账本缺失时 histCand 仍删摘要）。
test('H6 账本条件微调：可信 provenance 在场但账本不存在 → 兼容分支不得失效无 provenance 摘要', async (t) => {
  const dir = temp(t, 'lm-mc1aH6-');
  const a = await spawnServer(t, dir);
  const R3 = '2026-12-07T00:00:00.000Z';
  // 注意：**不 seed** 任何 (src/r3) 账本行——外审反例「可信 provenance 存在、对应账本不存在」
  const id = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'H6 可信provenance但账本缺失的行', 'auto', 'auto-extract', 'active', ?, ?)").run(R3, new Date().toISOString());
    d.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (?, 'src', ?, ?)").run(Number(info.lastInsertRowid), R3, JSON.stringify([{ message_index: 1, text: 'x' }]));
    d.close(); return Number(info.lastInsertRowid); })(); // tags 无 session 标签（不触发标签回退歧义）；provenance=src/r3 trusted
  // 无 provenance 的历史摘要（dormant）——兼容分支目标（错误失效形态）
  const sumH = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'H6 无provenance历史摘要', 'summary,session:src', 'auto-extract', 'dormant', ?, ?)").run(R3, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  const fm = await a.rpc.call('memory_forget', { id, reason: 'H6 账本缺失撤销' });
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const revS = d.prepare("SELECT value FROM meta WHERE key=?").get(`revocation:${jobKeyB64('src', R3)}`);
  const sumRow = d.prepare('SELECT status FROM memories WHERE id=?').get(sumH);
  const jobRow = d.prepare("SELECT status FROM extract_jobs WHERE session_id='src'").get();
  d.close();
  // trusted 撤销登记保持（provenance 权威——外审：可信 provenance 正常撤销保持不变）
  assert.ok(revS, 'H6：可信 provenance 正常撤销登记保持不变');
  // 微调后：兼容分支自身账本检查——账本不存在 → 无 provenance 摘要不被失效
  assert.equal(sumRow?.status, 'dormant', `H6：账本不存在时兼容分支不得失效摘要（实际 ${JSON.stringify(sumRow)}）`);
  // 账本行仍不在场（不凭空创建）
  assert.ok(!jobRow, `H6：账本行不被凭空创建（实际 ${JSON.stringify(jobRow)}）`);
}, { timeout: 60_000 });

// H-U5 修正（外审令 §二.2）：memory_list 实际固定查询 active、不支持 scope——旧版双 PASS 不能证明
// dormant/all 召回防线。改用真实 memory_recall(scope=all / scope=dormant)：RPC 成功 + 撤销摘要不返回 +
// 未撤销正向对照正常命中（证明召回面本身活着，防线是真实的）。
test('H-U5 修正：真实 memory_recall scope=all/dormant 零失效摘要 + 未撤销正向对照正常命中', async (t) => {
  const dir = temp(t, 'lm-mc1aH5-');
  const a = await spawnServer(t, dir);
  const R5 = '2026-12-07T00:00:00.000Z';
  seedTask(dir, 'legacy', R5);
  const factId = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'H5 被遗忘的原始事实', 'auto,session:legacy', 'auto-extract', 'active', ?, ?)").run(R5, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  const sumId = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'episode', 'H5 同任务休眠摘要（将失效）', 'summary,session:legacy', 'auto-extract', 'dormant', ?, ?)").run(R5, new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  // 未撤销正向对照（active，独立内容）：证明 recall 通路本身健康、防线非空转
  const ctrlId = (() => { const d = new DatabaseSync(path.join(dir, 'memory.db'));
    const info = d.prepare("INSERT INTO memories (version, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'H5 未撤销正向对照内容唯一标识词', 'auto,session:legacy-ctrl', 'auto-extract', 'active', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    d.close(); return Number(info.lastInsertRowid); })();
  await a.rpc.call('memory_forget', { id: factId, reason: 'H5 遗忘' });
  // scope=all：RPC 成功 + 撤销摘要不返回 + 正向对照命中
  const allMsg = await a.rpc.call('memory_recall', { query: 'H5', scope: 'all', limit: 20 });
  const allText = rpcText(allMsg);
  assert.ok(!allMsg.__timeout && allMsg.result, `H-U5：scope=all RPC 成功`);
  assert.ok(!allText.includes('H5 同任务休眠摘要'), `H-U5：scope=all 不返回已失效摘要`);
  assert.ok(allText.includes('H5 未撤销正向对照'), `H-U5：scope=all 未撤销正向对照正常命中（证明召回面存活）`);
  // scope=dormant：RPC 成功 + 撤销摘要不返回
  const dormMsg = await a.rpc.call('memory_recall', { query: 'H5', scope: 'dormant', limit: 20 });
  const dormText = rpcText(dormMsg);
  assert.ok(!dormMsg.__timeout && dormMsg.result, `H-U5：scope=dormant RPC 成功`);
  assert.ok(!dormText.includes('H5 同任务休眠摘要'), `H-U5：scope=dormant 不返回已失效摘要`);
}, { timeout: 60_000 });
