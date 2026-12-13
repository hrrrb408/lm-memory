// G5：v0.19.9→2.0 升级+回滚——直接 DB 操作+server 启动验证（无嵌套 spawn）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const RC_SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const ROOT = path.dirname(path.dirname(RC_SERVER));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('G5 v0.19.9→2.0 迁移：旧格式库→RC v7 迁移→数据无损', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g5-mig-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const dbPath = path.join(dir, 'memory.db');
  // 创建 v0.19.9 格式库（无 invalidated/expires_at 等 v7 列）
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER DEFAULT 1, kind TEXT NOT NULL, content TEXT NOT NULL, tags TEXT DEFAULT '', source TEXT DEFAULT 'agent', status TEXT DEFAULT 'active', supersedes INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
INSERT INTO meta VALUES ('schema_version', '1');`);
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, created_at, updated_at) VALUES (1, 'fact', 'G5 v0.19.9 原始记忆', 't', 'agent', datetime('now'), datetime('now'))").run();
  db.close();
  // RC server 启动 → 迁移链执行
  const child = spawn(process.execPath, [RC_SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'g5mig', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(6000);
  child.kill('SIGKILL');
  await sleep(500);
  // 数据无损
  const db2 = new DatabaseSync(dbPath, { readOnly: true });
  const mem = db2.prepare('SELECT content FROM memories WHERE id=1').get();
  assert.ok(mem?.content, '原始记忆保留');
  const sv = db2.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  assert.equal(sv, '7', `迁移到 sv=7（实际 ${sv}）`);
  const inv = db2.prepare('PRAGMA table_info(memories)').all().some((c) => c.name === 'invalidated');
  assert.ok(inv, 'invalidated 列在场（III-B 迁移）');
  db2.close();
}, { timeout: 90_000 });

test('G5 RC 幂等：连续启动 sv=7 稳定', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g5-idem-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const dbPath = path.join(dir, 'memory.db');
  // RC 建库（自然迁移到 v7）
  const child = spawn(process.execPath, [RC_SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'g5i', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(5000);
  child.kill('SIGKILL');
  await sleep(300);
  const getSv = () => new DatabaseSync(dbPath, { readOnly: true }).prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  assert.equal(getSv(), '7', '首次启动 sv=7');
  // 二次启动
  const child2 = spawn(process.execPath, [RC_SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child2.stdout.resume(); child2.stderr.resume();
  child2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'g5i2', version: '1' } } }) + '\n');
  child2.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  child2.kill('SIGKILL');
  assert.equal(getSv(), '7', '二次启动 sv=7 稳定');
}, { timeout: 90_000 });
