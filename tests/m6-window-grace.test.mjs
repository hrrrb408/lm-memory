// M6（Phase 5）窗口感知 grace——目标红灯（POC-03 07-mechanism-design §2 落地）。
// 实现：v7 迁移（expires_at/expires_source/expires_confidence 列）+sleep.mjs msUntilDormant 窗口分支
//      +memory_remember 可选 expires_at（L0 declared）。零回归保证：expires_at IS NULL → 现行 kind 档位公式不变。
// 约束：C-1 候选/生效分离（L2/L3 推断不直接驱动休眠）；C-2 wake≠重新确认；C-5 14 天/24h 为候选参数。
// 状态：红灯骨架（实现于后续轮次——NEXT.md 四步）。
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

async function startServer(dir) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm6', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  return child;
}

test('M6-1 v7 迁移：expires_at/expires_source/expires_confidence 列在场+schema_version=7', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm6-'));
  const child = await startServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name);
  for (const col of ['expires_at', 'expires_source', 'expires_confidence']) assert.ok(cols.includes(col), `列 ${col} 在场（v7 迁移）`);
  const sv = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  assert.equal(sv, '7', `schema_version=7（实际 ${sv}）`);
  db.close();
}, { timeout: 90_000 });

test('M6-2 窗口判定：expires_at 过去时 → 休眠；expires_at NULL → 现行公式零回归', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm6b-'));
  const child = await startServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  const ts = new Date().toISOString();
  // L0 declared：expires_at 过去时（应休眠）vs NULL（现行公式不变——零回归）
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, expires_at, expires_source) VALUES (1, 'todo', 'M6 过期记忆（窗口判定目标）', 't', 'agent', 'active', ?, ?, '2020-01-01T00:00:00.000Z', 'declared')").run(ts, ts);
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'M6 无窗口记忆（零回归对照）', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  db.close();
  // 触发 sleep（12h 巡检不可等——启动/工具时点触发形态）
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'M6' } } }) + '\n');
  await sleep(1500);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_sleep', arguments: {} } }) + '\n'); // M6：手动触发 sleep pass（窗口判定执行点）
  await sleep(1500);
  const db2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const st1 = db2.prepare('SELECT status FROM memories WHERE id=1').get()?.status;
  const st2 = db2.prepare('SELECT status FROM memories WHERE id=2').get()?.status;
  assert.ok(['dormant', 'deleted'].includes(st1 ?? ''), `过期窗口记忆休眠（实际 ${st1}）`);
  assert.equal(st2, 'active', 'NULL 窗口对照保持现行公式（零回归）');
  db2.close();
}, { timeout: 90_000 });

test('M6-3 L0 declared 写入：memory_remember 可选 expires_at 参数（红灯——待实现）', async (t) => {
  // 静态断言：memory_remember inputSchema 含 expires_at 可选参数（L0 declared 用户显式声明）
  const src = fs.readFileSync(SERVER, 'utf8');
  const rememberSection = src.slice(src.indexOf('registerTool("memory_remember"'), src.indexOf('registerTool("memory_batch_remember"'));
  assert.ok(rememberSection.includes('expires_at'), 'L0 declared 参数在 schema（红灯——实现后转绿）');
});
