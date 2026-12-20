// FIX-B 补充验收：idxLine 不含记忆原文（短记忆和长记忆均不泄漏）。
// 确认导航文件只含 ID/日期/kind 非正文指针。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('FIX-B idxLine 无原文泄漏：短记忆+长记忆均不在导航文件', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixb-idx-'));
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixb', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const call = async (name, args) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99 + Math.floor(Math.random() * 900), method: 'tools/call', params: { name, arguments: args } }) + '\n');
    await sleep(1200);
  };
  const SHORT = 'FIX-B 短记忆原文标记 ABC123';
  const LONG = 'FIX-B 长记忆原文标记 XYZ789 ' + '填充内容使其超过 32 字符截断点。'.repeat(10);
  await call('memory_remember', { content: SHORT, kind: 'fact', pinned: true });
  await call('memory_remember', { content: LONG, kind: 'fact', pinned: true });
  await sleep(1500);
  // current.md 不含原文标记
  const cur = fs.readFileSync(path.join(dir, 'current.md'), 'utf8');
  assert.ok(!cur.includes('ABC123'), '短记忆原文不在导航文件');
  assert.ok(!cur.includes('XYZ789'), '长记忆原文不在导航文件');
  // 导航文件含 id 指针
  assert.match(cur, /^- #1 \[/m);
  assert.match(cur, /^- #2 \[/m);
  assert.ok(cur.includes('['), '导航文件含日期指针');
}, { timeout: 60_000 });
