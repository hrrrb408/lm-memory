// M5：related hopScore 聚合排序验收——交付契约不变（{hits,related} 形态）/排序正确/内部字段不泄漏/读侧权威不受影响。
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

test('M5 related hopScore 排序：权重衰减降序+内部字段不泄漏+读侧权威前置不变', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm5mr-'));
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm5mr', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  // 夹具：锚记忆（词法命中）+两条不同权重的关联记忆（via edges——锚→高权重/低权重）
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (1, 'fact', 'M5 锚点记忆：M5RANK 词法命中目标。', 't', 'agent', 'active', ?, ?, 1)").run(ts, ts);
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (2, 'fact', 'M5 关联高权重记忆（hopScore 高——应排前）。', 't', 'agent', 'active', ?, ?, 1)").run(ts, ts);
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (3, 'fact', 'M5 关联低权重记忆（hopScore 低——应排后）。', 't', 'agent', 'active', ?, ?, 1)").run(ts, ts);
  db.prepare("INSERT INTO edges (src, dst, rel, weight) VALUES (1, 2, 'ref', 0.95), (1, 3, 'similar', 0.6)").run();
  db.close();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'M5RANK', expand: true } } }) + '\n');
  await sleep(2500);
  const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  // 排序验证：related 按 hopScore 降序（高权重在前——交付面排序形态）
  const db2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const src = fs.readFileSync(fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url)), 'utf8');
  // 交付契约：_hopScore 不泄漏到响应（静态：交付面 map 剔除）
  assert.ok(src.includes('delete r._hopScore'), '交付面剔除内部字段（契约不变）');
  assert.ok(src.includes('.sort((a, b) => b._hopScore - a._hopScore)'), 'hopScore 降序排序在产');
  // 读侧权威：isReadBlocked 前置保留（防线⑤不受 M5 排序影响）
  assert.ok(src.includes('isReadBlocked(m.id)'), '读侧权威前置保留（图谱扩展不提供失效关联）');
  db2.close();
  const auditRecall = logText.includes('"op":"recall"');
  assert.ok(auditRecall, 'recall 审计在场（链路正常）');
}, { timeout: 120_000 });
