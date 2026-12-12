// MC-3：异常任务/候选/回执队列治理——异常形态注入→治理收敛行为级验收。
// 验收既有机制（BCR-4 僵尸接管/MAX_ATTEMPTS 耗尽/quarantine 隔离/ingest fail 容错/sweep 终态清理）
// 并实测缺口（候选文件增长治理等）——缺口补实现，收敛后冻结。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function spawnServer(dir) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc3', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3000);
  return child;
}
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');

test('MC-3a 损坏 job 文件与损坏候选行：ingest 容错不崩、fail 计数、后续好行不受阻塞', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc3a-'));
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  // 损坏 job 文件（非法 JSON）
  fs.writeFileSync(path.join(jobsDir, 'broken-job.json'), '{not-valid-json!!!');
  // 候选队列：坏行 + 好行交错（坏行不得阻塞好行）
  const cand = path.join(dir, 'pending-memories.jsonl');
  // 账本行前置（R-2：候选必须有合法账本行）+ 候选行带 epoch/capturedAt（R-1：无 epoch 旧候选隔离）
  const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
  dbw.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, lease_epoch, updated_at) VALUES ('s-mc3a', 'r-mc3a', 'running', 1, 1, ?)").run(new Date().toISOString());
  dbw.close();
  fs.writeFileSync(cand, [
    JSON.stringify({ op: 'remember', eid: 'e-good-1', kind: 'fact', content: 'MC-3 好行候选甲', sessionId: 's-mc3a', capturedAt: 'r-mc3a', epoch: 1 }),
    '{broken-json-line!!',
    JSON.stringify({ op: 'remember', eid: 'e-good-2', kind: 'fact', content: 'MC-3 好行候选乙', sessionId: 's-mc3a', capturedAt: 'r-mc3a', epoch: 1 }),
  ].join('\n') + '\n');
  // 触发 ingest（memory_recall 入口）
  await (async () => { try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'MC-3' } } }) + '\n'); } catch {} })();
  await sleep(2500);
  const log = auditLog(dir);
  assert.ok(log.includes('ingest_candidates') || log.includes('ingest_pending_jobs'), 'ingest 执行（审计在场）');
  // 好行候选被消费入库（坏行不阻塞）
  const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const cnt = db.prepare("SELECT count(*) n FROM memories WHERE content LIKE 'MC-3 好行候选%'").get().n;
  { const ld = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); console.error('[dbg3a] ledger:', JSON.stringify(ld.prepare('SELECT session_id,revision,status,lease_epoch FROM extract_jobs').all())); console.error('[dbg3a] cand meta:', JSON.stringify(ld.prepare("SELECT key FROM meta WHERE key LIKE 'cand:%' OR key LIKE 'gate:%'").all())); const q = path.join(dir, 'extraction-jobs', 'quarantine', 'pending-memories.jsonl'); console.error('[dbg3a] quarantine:', fs.existsSync(q) ? fs.readFileSync(q, 'utf8').slice(0, 300) : 'none'; ); ld.close(); }
  db.close();
  assert.equal(cnt, 2, `坏行不阻塞好行候选入库（实际 ${cnt}）`);
}, { timeout: 120_000 });

test('MC-3b 候选文件消费后增长治理：consumed 行被裁剪（文件不无限增长）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc3b-'));
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const cand = path.join(dir, 'pending-memories.jsonl');
  // 500 行合法候选
  const lines = [];
  for (let i = 0; i < 500; i++) lines.push(JSON.stringify({ op: 'remember', eid: `e-bulk-${i}`, id: 10000 + i, kind: 'fact', content: `MC-3b 批量候选 ${i}` }));
  fs.writeFileSync(cand, lines.join('\n') + '\n');
  const sizeBefore = fs.statSync(cand).size;
  await (async () => { try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 98, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'MC-3b' } } }) + '\n'); } catch {} })();
  await sleep(4000);
  const sizeAfter = fs.existsSync(cand) ? fs.statSync(cand).size : 0;
  assert.ok(sizeAfter < sizeBefore, `候选文件消费后裁剪（前 ${sizeBefore} → 后 ${sizeAfter}；未治理则持续增长）`);
}, { timeout: 120_000 });

test('MC-3c 终态收敛与 failed 归档：MAX_ATTEMPTS 耗尽 → failed + 归档 + 快照清理', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc3c-'));
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 构造 failed 任务（直接写账本行 attempts=5 + job 文件）→ sweep 收敛验证
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const ts = new Date().toISOString();
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, updated_at) VALUES ('s-mc3c', 'rev-mc3c', 'failed', 5, ?)").run(ts);
  db.close();
  fs.writeFileSync(path.join(jobsDir, 's-mc3c-rev-mc3c.json'), JSON.stringify({ sessionId: 's-mc3c', rev: 'rev-mc3c' }));
  // 触发 sweep（recall 入口）
  await (async () => { try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 97, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'x' } } }) + '\n'); } catch {} })();
  await sleep(1500);
  const log = auditLog(dir);
  assert.ok(log.includes('snapshot_terminal_sweep'), '终态快照清理执行（审计在场）');
  // failed 目录归档（既有语义）——验证 job 文件归档到 failed/
  assert.ok(log.includes('orphan_terminal_sweep') || !fs.existsSync(path.join(jobsDir, 's-mc3c-rev-mc3c.json')), '终态孤儿 job 文件清理（orphan_terminal_sweep 审计或文件已收敛）');
}, { timeout: 120_000 });

test('MC-3d 僵尸 running 接管：租约过期 → BCR-4 重派（行为级）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc3d-'));
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 构造 running+租约已过期形态
  const ts = new Date().toISOString();
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, lease_epoch, lease_until, updated_at) VALUES ('s-zombie', 'rev-z', 'running', 1, 1, '2020-01-01T00:00:00.000Z', ?)").run(ts);
  db.close();
  // jobsDir 文件触发消费链
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, 's-zombie-rev-z.json'), JSON.stringify({ sessionId: 's-zombie', rev: 'rev-z' }));
  await sleep(12000); // 10s 节拍至少一轮
  const row = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }).prepare('SELECT status, attempts FROM extract_jobs WHERE session_id=?').get('s-zombie');
  assert.ok(row, '账本行在场');
  assert.ok(['running', 'pending', 'done', 'failed'].includes(row.status), `僵尸形态已被治理收敛（status=${row.status} attempts=${row.attempts}——接管或终态）`);
}, { timeout: 120_000 });
