// MC-3c：sweep work/<jobKey> 清理段直调验证（排除节拍时序变量——段本身行为）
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

test('MC-3c sweep 直调：work/<jobKey> 账本行 failed → 快照目录清理收敛', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc3c-direct-'));
  const child = await new Promise((resolve) => {
    const c = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
    c.stdout.resume(); c.stderr.resume();
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc3c-direct', version: '1' } } }) + '\n');
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    setTimeout(() => resolve(c), 3000);
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 夹具：账本行 failed + work/<jobKey> 快照目录
  const jobsDir = path.join(dir, 'extraction-jobs');
  const ts = new Date().toISOString();
  const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
  dbw.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, updated_at) VALUES ('s-direct', 'rev-direct', 'failed', 5, ?)").run(ts);
  dbw.close();
  const { encodeJobKey } = await import('../server/recall-utils.mjs');
  const workDir = path.join(jobsDir, 'work', encodeJobKey('s-direct', 'rev-direct'));
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'snapshot.json'), '{"x":1}');
  // 触发节拍（recall 入口）→ 等 sweep
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'x' } } }) + '\n');
  const dSweep = Date.now() + 13000;
  while (Date.now() < dSweep && fs.existsSync(workDir)) await sleep(400);
  assert.ok(!fs.existsSync(workDir), 'sweep work/<jobKey> 快照清理收敛（行为级——节拍时序外验证）');
}, { timeout: 90_000 });
