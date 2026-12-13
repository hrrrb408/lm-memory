// M1 收尾：agent_scope 写入路径验收——commitMemoryTx 的 provenance 记录含 installation 指纹（信息性）。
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

test('M1 agent_scope：memory_remember 提交 → provenance.agent_scope 记录 installation 指纹（信息性 JSON）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1as-'));
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm1as', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  // II-P3 候选链形态：账本行（running+owner+租约）+候选行（evidence 数组——provenance 写入前提）
  const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
  const ts = new Date().toISOString();
  dbw.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, lease_epoch, owner, lease_until, updated_at) VALUES ('s-as', 'r-as', 'running', 1, 1, 'as-owner', ?, ?)").run(new Date(Date.now() + 5 * 60_000).toISOString(), ts);
  dbw.close();
  fs.writeFileSync(path.join(dir, 'pending-memories.jsonl'), JSON.stringify({ op: 'remember', eid: 'e-as-1', kind: 'fact', content: 'M1 agent_scope 验收场景记忆内容', tags: '', sessionId: 's-as', capturedAt: 'r-as', epoch: 1, owner: 'as-owner', evidence: [{ text: 'M1 agent_scope 验收场景记忆内容' }] }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'agent_scope' } } }) + '\n');
  await sleep(3000);
  const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const row = db.prepare("SELECT agent_scope FROM provenance ORDER BY memory_id DESC LIMIT 1").get();
  assert.ok(row?.agent_scope, 'provenance.agent_scope 在场（evidence 驱动写入）');
  const scope = JSON.parse(row.agent_scope);
  assert.match(scope.inst ?? '', /^[0-9a-f]{32}$/, `installation 指纹形态（\${scope.inst}）`);
  const host = db.prepare("SELECT value FROM meta WHERE key='last_seen_host'").get()?.value;
  assert.equal(scope.inst, host, 'agent_scope.inst 与 last_seen_host 同源（同一安装指纹）');
}, { timeout: 90_000 });