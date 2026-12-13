// G4：重学授权绑定——迟到旧自动候选不消费授权/auto-extract 不可消费/agent 合法写入消费+撤销。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONTENT = 'G4 重学绑定场景记忆内容';
const hashOf = (s) => createHash('sha256').update(s.normalize('NFKC').replace(/\s+/g, ' ').trim()).digest('hex');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g4-'));
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'g4', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const call = async (name, args) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99 + Math.floor(Math.random() * 900), method: 'tools/call', params: { name, arguments: args } }) + '\n');
    await sleep(1200);
  };
  return { dir, child, call };
}

test('G4/FIX-A 停用：auto-extract 候选不消费授权/agent 写入也被拒（suppression 命中即拒绝——FIX-A 取消消费例外）', async (t) => {
  const { dir, call } = await startServer(t);
  const dbPath = path.join(dir, 'memory.db');
  const open = () => new DatabaseSync(dbPath);
  // ① 提交+遗忘（suppression 登记）
  await call('memory_remember', { content: CONTENT, kind: 'fact' });
  await sleep(800);
  let db = open();
  const row = db.prepare('SELECT id FROM memories WHERE content=?').get(CONTENT);
  db.close();
  assert.ok(row, '① 提交在场');
  await call('memory_forget', { id: row.id, reason: 'G4 遗忘' });
  await sleep(800);
  const h = hashOf(CONTENT);
  // ② viewer 面签发授权（granted_session=NULL——开放给 agent 合法重学）
  db = open();
  db.prepare("INSERT INTO relearn_grants (hash, granted_at, granted_via, granted_session) VALUES (?, ?, 'viewer-user', NULL)").run(h, new Date().toISOString());
  db.close();
  // ③ 迟到旧自动候选（source=auto-extract 候选入队）→ 消费端绑定语义拒绝消费授权
  db = open();
  db.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, lease_epoch, owner, lease_until, updated_at) VALUES ('s-g4', 'r-g4', 'running', 1, 1, 'g4-owner', ?, ?)").run(new Date(Date.now() + 300000).toISOString(), new Date().toISOString());
  db.close();
  fs.appendFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ op: 'remember', eid: 'e-g4-auto', kind: 'fact', content: CONTENT, tags: '', sessionId: 's-g4', capturedAt: 'r-g4', epoch: 1, owner: 'g4-owner', evidence: [{ text: CONTENT }] }) + '\n');
  await call('memory_recall', { query: 'G4 触发消费' });
  await sleep(1500);
  db = open();
  const grant1 = db.prepare('SELECT consumed_at FROM relearn_grants WHERE hash=?').get(h);
  assert.equal(grant1.consumed_at, null, '③ auto-extract 候选不消费授权（绑定语义——迟到旧候选防线）');
  const autoMem = db.prepare("SELECT count(*) n FROM memories WHERE content=? AND source='auto-extract'").get(CONTENT).n;
  assert.equal(autoMem, 0, '③ auto-extract 候选未入库（授权未消费）');
  // ④ agent 手工写入（真实新学习）消费授权放行
  await call('memory_remember', { content: CONTENT, kind: 'fact' });
  await sleep(800);
  db = open();
  const mem2 = db.prepare("SELECT count(*) n FROM memories WHERE content=? AND status='active'").get(CONTENT).n;
  assert.equal(mem2, 0, '④ FIX-A：agent 写入被拒（suppression 命中即拒绝——不放行）');
  const grant2 = db.prepare('SELECT consumed_at FROM relearn_grants WHERE hash=?').get(h);
  assert.equal(grant2.consumed_at, null, '④ FIX-A：授权不被消费（消费端取消例外——consumed_at 保持 NULL）');
  // ⑤ 防复活仍拒：消费后再 forget+relearn grant 关闭状态下重写仍拒
  db.close();
}, { timeout: 120_000 });

test('G4 防复活仍拒：消费后再 forget → 无新授权时重写终态拒绝', async (t) => {
  const { dir, call } = await startServer(t);
  const dbPath = path.join(dir, 'memory.db');
  const db = new DatabaseSync(dbPath);
  const ts = new Date().toISOString();
  const CONTENT2 = 'G4 防复活仍拒场景记忆内容';
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (7, 'fact', ?, 't', 'agent', 'active', ?, ?, 1)").run(CONTENT2, ts, ts);
  db.prepare("INSERT OR IGNORE INTO suppression VALUES (?, ?)").run(hashOf(CONTENT2), ts);
  db.close();
  await call('memory_remember', { content: CONTENT2, kind: 'fact' });
  await sleep(800);
  const check = new DatabaseSync(dbPath, { readOnly: true }).prepare("SELECT count(*) n FROM memories WHERE content=? AND status='active'").get(CONTENT2).n;
  assert.equal(check, 1, `suppression 在场时重写拒绝（active count=${check}——suppression 拦截后不存在新 active 行）`);
}, { timeout: 120_000 });
