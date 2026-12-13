// M1（Phase 2）：记忆库主身份契约验收——身份生成与稳定/双活检测告警/agent_scope 记录/旧库升级零损失。
// 依据：POC-01 身份契约草案（六层字段区分；memory_identity_id 随库走；anonymous-user-id 不作访问控制）。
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

async function bootOnce(dir) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm1', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3500);
  return child;
}
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test('M1 身份契约：首启生成 UUID/重启稳定/last_seen_host 更新/agent_scope 列在场', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-id-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const c1 = await bootOnce(dir);
  const db1 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const id1 = db1.prepare("SELECT value FROM meta WHERE key='memory_identity_id'").get()?.value;
  const host1 = db1.prepare("SELECT value FROM meta WHERE key='last_seen_host'").get()?.value;
  const sv = db1.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  db1.close();
  c1.kill('SIGKILL');
  assert.match(id1 ?? '', uuidRe, `memory_identity_id UUID 形态（${id1}）`);
  assert.equal(sv, '6', `schema_version=6（实际 ${sv}）`);
  assert.match(host1 ?? '', /^[0-9a-f]{32}$/, 'last_seen_host 指纹形态');
  const provCols = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }).prepare('PRAGMA table_info(provenance)').all().map((c) => c.name);
  assert.ok(provCols.includes('agent_scope'), 'provenance.agent_scope 列在场');
  // 重启稳定（同库同 id——身份随库走）
  const c2 = await bootOnce(dir);
  const db2 = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const id2 = db2.prepare("SELECT value FROM meta WHERE key='memory_identity_id'").get()?.value;
  db2.close();
  c2.kill('SIGKILL');
  assert.equal(id2, id1, '重启后身份稳定（随库走）');
}, { timeout: 120_000 });

test('M1 双活检测：last_seen_host 篡改 → 重启告警审计（不自动合并）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-dv-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const c1 = await bootOnce(dir);
  c1.kill('SIGKILL');
  // 模拟副本双活：last_seen_host 换成异机指纹
  const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
  dbw.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_seen_host', 'ffffffffffffffffffffffffffffffff')").run();
  dbw.close();
  const c2 = await bootOnce(dir);
  await sleep(500);
  c2.kill('SIGKILL');
  const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.ok(logText.includes('m1_divergent_copy_warning'), '双活告警审计在场');
  assert.ok(logText.includes('不自动合并'), '告警语义=提示合并、不自动合并（契约 §3）');
}, { timeout: 120_000 });
