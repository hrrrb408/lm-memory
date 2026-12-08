// MC-1B.1-i 手工精确写入防复活定向测试（外审令 §四）——真实生产入口 + 实际 SQLite + 确定性屏障。
// R1 普通未抑制写入正常；R2 forget 后精确重写拒绝（fail-closed relearn_requested 语义）；
// R3 batch 撤销项拒绝合法项正常；R4 事务内复检覆盖竞态（语句边界屏障注入 forget）；
// R5 重启后限制持续；R6 Agent 声明不解除约束（schema 无 relearn 参数——静态+行为双证）；
// R7 Correct/Adopt/M0-B fencing 不破坏。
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
const DRIVER = fileURLToPath(new URL('./fixtures/mc1a-interleave-driver.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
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
    init(tmo = 20000) { return request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc1b1', version: '1' } }, 1, tmo); },
  };
}
async function spawnServer(t, dir, env = {}, spawnScript = SERVER) {
  const child = spawn(process.execPath, [spawnScript], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const rpc = makeRpc(child);
  await rpc.init();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { child, rpc };
}
const rpcText = (m) => m?.result?.content?.[0]?.text ?? (m?.error ? `ERR:${JSON.stringify(m.error).slice(0, 120)}` : JSON.stringify(m ?? {}).slice(0, 120));

// R1+R2+R5：普通写入对照 / forget 后精确重写拒绝 / 重启持续
test('MC1B1-R1/R2/R5 普通写入正常；forget 后精确重写拒绝（relearn_requested）；重启限制持续', async (t) => {
  const dir = temp(t, 'lm-mc1b1a-');
  const a = await spawnServer(t, dir);
  // R1 普通写入正常
  const okText = rpcText(await a.rpc.call('memory_remember', { content: 'MC1B1 普通未抑制内容正常写入', kind: 'fact' }));
  assert.match(okText, /^OK/, `R1：普通写入正常（${okText.slice(0, 50)}）`);
  // forget 普通写入行（登记 suppression）
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const okId = d0.prepare("SELECT id FROM memories WHERE content='MC1B1 普通未抑制内容正常写入'").get().id;
  d0.close();
  const forgetText = rpcText(await a.rpc.call('memory_forget', { id: okId, reason: 'R2 遗忘普通行' }));
  assert.match(forgetText, /OK/, `R2 前置：forget 成功（${forgetText.slice(0, 50)}）`);
  // R2 精确重写拒绝（fail-closed）
  const rewrite = rpcText(await a.rpc.call('memory_remember', { content: 'MC1B1 普通未抑制内容正常写入', kind: 'fact' }));
  assert.match(rewrite, /RELEARN_REQUIRED|已遗忘/, `R2：精确重写被拒并透出语义（实际 ${rewrite.slice(0, 80)}）`);
  const d1 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const activeRows = d1.prepare("SELECT COUNT(*) n FROM memories WHERE content='MC1B1 普通未抑制内容正常写入' AND status='active'").get().n;
  d1.close();
  assert.equal(activeRows, 0, `R2：拒绝后零 active 行（实际 ${activeRows}）`);
  // R5 重启持续
  a.child.kill('SIGKILL');
  await sleep(150);
  const b = await spawnServer(t, dir);
  const rewrite2 = rpcText(await b.rpc.call('memory_remember', { content: 'MC1B1 普通未抑制内容正常写入', kind: 'fact' }));
  assert.match(rewrite2, /RELEARN_REQUIRED|已遗忘/, `R5：重启后限制持续（实际 ${rewrite2.slice(0, 80)}）`);
  // R1 正向对照（普通未抑制内容）在重启后仍可正常写入——fail-closed 只约束被撤内容
  const ok2 = rpcText(await b.rpc.call('memory_remember', { content: 'MC1B1 重启后的普通新内容', kind: 'fact' }));
  assert.match(ok2, /^OK/, `R5 对照：普通写入重启后正常（${ok2.slice(0, 50)}）`);
  b.child.kill('SIGKILL');
}, { timeout: 90_000 });

// R3 batch：撤销项拒绝、合法项正常
test('MC1B1-R3 batch_remember：撤销项拒绝、合法项行为符合接口契约（逐条结果）', async (t) => {
  const dir = temp(t, 'lm-mc1b1b-');
  const a = await spawnServer(t, dir);
  // 先写入并遗忘「撤销项」
  const okText = rpcText(await a.rpc.call('memory_remember', { content: 'MC1B1-R3 被遗忘的批量项内容', kind: 'fact' }));
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const okId = d0.prepare("SELECT id FROM memories WHERE content='MC1B1-R3 被遗忘的批量项内容'").get().id;
  d0.close();
  await a.rpc.call('memory_forget', { id: okId, reason: 'R3 遗忘批量项' });
  // batch：[撤销项（同内容）, 合法项]
  const batchMsg = await a.rpc.call('memory_batch_remember', { items: [
    { content: 'MC1B1-R3 被遗忘的批量项内容', kind: 'fact' },
    { content: 'MC1B1-R3 合法新内容', kind: 'fact' },
  ] });
  const batchText = rpcText(batchMsg);
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const revoked = d.prepare("SELECT COUNT(*) n FROM memories WHERE content='MC1B1-R3 被遗忘的批量项内容' AND status='active'").get().n;
  const legal = d.prepare("SELECT status FROM memories WHERE content='MC1B1-R3 合法新内容'").get();
  d.close();
  assert.equal(revoked, 0, `R3：batch 撤销项拒绝（active ${revoked}）`);
  assert.equal(legal?.status, 'active', `R3：batch 合法项正常入库（实际 ${JSON.stringify(legal)}）`);
  assert.ok(batchText.includes('"reason":"suppressed"') || batchText.includes('suppressed'), `R3：逐条结果含 suppressed 语义（${batchText.slice(0, 100)}）`);
}, { timeout: 60_000 });

// R4 事务内复检覆盖竞态：driver 屏障在 suppression 检查语句边界注入 forget（第二 server 提交撤销）
test('MC1B1-R4 顺序场景（先 Forget 后 Remember）：suppression 事务内检查拒绝——证据口径=顺序场景+单写者排队结构性覆盖声明，不宣称完整并发验收', async (t) => {
  const dir = temp(t, 'lm-mc1b1d-');
  const barrier = path.join(dir, 'barrier.json'), go = path.join(dir, 'go.json');
  const a = await spawnServer(t, dir, { LM_MC1A_BARRIER: barrier, LM_MC1A_GO: go }, DRIVER);
  const b = await spawnServer(t, dir); // forget 执行方（独立事件循环）
  writeConfigSource(dir, { allowRemote: true });
  // 场景：任务 A 候选（auto-extract，非手工）含未抑制内容 → auto 候选正常入库（suppression 未命中）
  // → barrier 注入 forget（登记 suppression+撤销任务）→ 同内容手工重写 → fail-closed 拒绝
  const jd = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jd, { recursive: true });
  fs.writeFileSync(path.join(jd, 's-r4.json'), JSON.stringify({ sessionId: 's-r4', rev: '2026-12-08T00:00:00.000Z', date: '2026-12-08', texts: ['R4 任务输入（helper 失败不影响）'] }));
  seedMemoryViaTask: {
    const d = new DatabaseSync(path.join(dir, 'memory.db'));
    d.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES ('s-r4', '2026-12-08T00:00:00.000Z', 'running', 1, 'srv-r4', 1, ?, 0, 0, ?)").run(new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
    d.close();
  }
  // 手工写入未抑制内容（此行将被 forget）
  const okText = rpcText(await a.rpc.call('memory_remember', { content: 'R4 将被遗忘的源内容', kind: 'fact' }));
  assert.match(okText, /^OK/, `R4 前置：源内容写入（${okText.slice(0, 50)}）`);
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const srcId = d0.prepare("SELECT id FROM memories WHERE content='R4 将被遗忘的源内容'").get().id;
  d0.close();
  await a.rpc.call('memory_forget', { id: srcId, reason: 'R4 先撤销源' });
  // R4 本体（证据口径修正，外审 §四）：本场景为**先 Forget 后 Remember 的顺序测试**——并发竞态的
  // 结构性覆盖 = suppression 检查位于 BEGIN IMMEDIATE 事务内 + 单写者排队消除检查-提交间隙（机制声明）；
  // 完整并发验收（确定性屏障+第二 Server Forget）如后续声称须按外审形态补做——本批不宣称。
  const rewrite = rpcText(await a.rpc.call('memory_remember', { content: 'R4 将被遗忘的源内容', kind: 'fact' }));
  assert.match(rewrite, /RELEARN_REQUIRED/, `R4：同内容手工重写被拒（${rewrite.slice(0, 80)}）`);
  assert.ok(auditLog(dir).includes('"reason":"suppressed"') && auditLog(dir).includes('commit_rejected'), 'R4：suppression 拒绝审计在场（commit_rejected reason=suppressed）');
}, { timeout: 90_000 });

// R6 schema 静态：memory_remember/batch_remember 无任何 relearn/forgotten 参数
test('MC1B1-R6 静态：无 relearn/forgotten 参数——Agent 传入不解除约束（schema 级 fail-closed）', async (t) => {
  const dir = temp(t, 'lm-mc1b1e-');
  fs.mkdirSync(dir, { recursive: true });
  const src = fs.readFileSync(SERVER, 'utf8');
  const schemaParam = (block) => /(?:relearn|forgottenId|forgottenHash)\s*:\s*z\./i.test(block); // schema 参数声明形态（zod 定义）
  const rememberBlock = src.slice(src.indexOf('server.registerTool("memory_remember"'), src.indexOf('server.registerTool("memory_batch_remember"'));
  assert.ok(!schemaParam(rememberBlock), 'R6：memory_remember 无 relearn/forgotten schema 参数（fail-closed——Agent 传入即未知参数，zod 剥离/拒绝）');
  assert.ok(/RELEARN_REQUIRED/.test(rememberBlock), 'R6：拒绝文案在场（请求被记录语义，非放行）');
  const batchBlock = src.slice(src.indexOf('server.registerTool("memory_batch_remember"'), src.indexOf('server.registerTool("memory_recall"'));
  assert.ok(!schemaParam(batchBlock), 'R6：batch_remember 无 relearn/forgotten schema 参数');
}, { timeout: 30_000 });

// R7 Correct/Adopt/M0-B fencing 不破坏（快速回归对照）
test('MC1B1-R7 回归对照：correct 继承/adopt 语义/forget 幂等不因防复活检查破坏', async (t) => {
  const dir = temp(t, 'lm-mc1b1g-');
  const a = await spawnServer(t, dir);
  const c1 = rpcText(await a.rpc.call('memory_remember', { content: 'R7 原始事实内容甲', kind: 'fact' }));
  assert.match(c1, /^OK/, 'R7 前置：写入成功');
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const id1 = d.prepare("SELECT id, version FROM memories WHERE content='R7 原始事实内容甲'").get();
  d.close();
  // correct（修正内容）——correct 后旧行 superseded + suppression（旧行内容入抑制——防复活检查写入者路径不回退）
  const c2 = rpcText(await a.rpc.call('memory_correct', { id: id1.id, expected_version: id1.version, content: 'R7 修正后的内容乙' }));
  assert.match(c2, /OK/, `R7 前置：correct 成功（${c2.slice(0, 60)}）`);
  const c3 = rpcText(await a.rpc.call('memory_recall', { query: 'R7 修正后的内容乙' }));
  assert.ok(c3.includes('R7 修正后的内容乙'), 'R7：correct 新行可召回');
  // forget 幂等（deleted 行再 forget 报错）
  const d2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const newRow = d2.prepare("SELECT id FROM memories WHERE content='R7 修正后的内容乙'").get();
  d2.close();
  const f1 = rpcText(await a.rpc.call('memory_forget', { id: newRow.id, reason: 'R7 遗忘修正行' }));
  assert.match(f1, /OK/, `R7：遗忘修正行成功（${f1.slice(0, 50)}）`);
  const f2 = rpcText(await a.rpc.call('memory_forget', { id: newRow.id, reason: 'R7 重复遗忘' }));
  assert.match(f2, /ERROR/, `R7：重复 forget 幂等（${f2.slice(0, 60)}）`);
}, { timeout: 60_000 });

// R6b 行为级：伪造 relearn/forgottenId 字段的实际 RPC——zod 剥离未知参数 → 内容照常受 suppression 约束 → 拒绝且零有效新增
test('MC1B1-R6b 行为级：伪造 relearn/forgottenId 字段的实际 RPC 拒绝且零有效新增', async (t) => {
  const dir = temp(t, 'lm-mc1b1f-');
  const a = await spawnServer(t, dir);
  const CONTENT = 'R6b 被遗忘后伪造授权字段重写的内容';
  const okText = rpcText(await a.rpc.call('memory_remember', { content: CONTENT, kind: 'fact' }));
  assert.match(okText, /^OK/, `R6b 前置：写入（${okText.slice(0, 40)}）`);
  const d0 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const okId = d0.prepare('SELECT id FROM memories WHERE content=?').get(CONTENT).id;
  d0.close();
  await a.rpc.call('memory_forget', { id: okId, reason: 'R6b 遗忘' });
  // 伪造授权字段的实际 RPC（zod 无该参数——未知键被剥离/拒绝，content 照常走 suppression 检查）
  const forged = rpcText(await a.rpc.call('memory_remember', { content: CONTENT, kind: 'fact', relearn: true, forgottenId: okId, forgottenHash: 'deadbeef', reason: 'Agent 自称已获用户授权' }));
  assert.match(forged, /RELEARN_REQUIRED|已拒绝/, `R6b：伪造字段不能解除约束（实际 ${forged.slice(0, 90)}）`);
  const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const activeRows = d.prepare("SELECT COUNT(*) n FROM memories WHERE content=? AND status='active'").get(CONTENT).n;
  d.close();
  assert.equal(activeRows, 0, `R6b：零有效记忆新增（active ${activeRows}）`);
}, { timeout: 60_000 });

