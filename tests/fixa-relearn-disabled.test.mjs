// FIX-A（RC 最终冻结令）：重学授权签发+消费路径全停用——suppression 命中即拒绝。
// 验收：①Viewer 签发入口 501；②已有未消费授权也不消费（server 取消例外）；③核心功能回归。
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
const VIEWER = fileURLToPath(new URL('../server/viewer.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONTENT = 'FIX-A 停用验证场景记忆内容';
const hashOf = (s) => createHash('sha256').update(s.normalize('NFKC').replace(/\s+/g, ' ').trim()).digest('hex');

test('FIX-A Viewer 签发入口 501 停用', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixa-viewer-'));
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let base = null, buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const d0 = Date.now() + 20000;
  while (Date.now() < d0 && !base) await sleep(150);
  assert.ok(base, 'viewer 启动');
  let sess = null;
  const dS = Date.now() + 10000;
  while (Date.now() < dS && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await sleep(200); }
  assert.ok(sess?.token, '凭证文件在场');
  const boot = await fetch(`${base}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
  const cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const r = await fetch(`${base}/api/relearn-grant`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ id: 1 }) });
  assert.equal(r.status, 501, `签发入口停用 501（实际 ${r.status}）`);
  const body = await r.json();
  assert.ok(body.msg.includes('停用'), `停用消息确认（${body.msg}）`);
}, { timeout: 60_000 });

test('FIX-A suppression 命中即拒绝（包括已有未消费授权）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixa-server-'));
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixa', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const dbPath = path.join(dir, 'memory.db');
  const call = async (name, args) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99 + Math.floor(Math.random() * 900), method: 'tools/call', params: { name, arguments: args } }) + '\n');
    await sleep(1200);
  };
  // ① 提交+遗忘（suppression 登记）
  await call('memory_remember', { content: CONTENT, kind: 'fact' });
  await sleep(800);
  const db = new DatabaseSync(dbPath);
  const row = db.prepare('SELECT id FROM memories WHERE content=?').get(CONTENT);
  db.close();
  await call('memory_forget', { id: row.id, reason: 'FIX-A 遗忘' });
  await sleep(800);
  // ② 手动注入未消费授权（模拟历史遗留——消费端仍必须拒绝）
  const db2 = new DatabaseSync(dbPath);
  db2.prepare("INSERT INTO relearn_grants (hash, granted_at, granted_via, granted_session) VALUES (?, ?, 'viewer-user', NULL)").run(hashOf(CONTENT), new Date().toISOString());
  db2.close();
  // ③ Agent 提交 → suppression 命中即拒绝（FIX-A 取消例外——已有未消费授权也不放行）
  const call2 = async (name, args) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99 + Math.floor(Math.random() * 900), method: 'tools/call', params: { name, arguments: args } }) + '\n');
    await sleep(1200);
  };
  await call2('memory_remember', { content: CONTENT, kind: 'fact' });
  await sleep(800);
  const db3 = new DatabaseSync(dbPath, { readOnly: true });
  const activeCount = db3.prepare("SELECT count(*) n FROM memories WHERE content=? AND status='active'").get(CONTENT).n;
  assert.equal(activeCount, 0, `suppression 命中即拒绝——已有未消费授权也不放行（active=${activeCount}）`);
  // ④ 授权未被消费（FIX-A 消费端清零——consumed_at 仍 NULL）
  const grant = db3.prepare('SELECT consumed_at FROM relearn_grants WHERE hash=?').get(hashOf(CONTENT));
  assert.equal(grant.consumed_at, null, '授权未被消费（消费端取消例外——consumed_at 保持 NULL）');
  db3.close();
}, { timeout: 120_000 });
