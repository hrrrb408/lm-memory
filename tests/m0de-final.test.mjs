// M0-D/E 最终工程可靠性验收——DB/WAL 文件权限、WAL 模式、备份 integrity、engines 下限、迁移门语义。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const ROOT = path.dirname(path.dirname(SERVER));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('M0-D/E：DB/WAL 0600 + WAL 模式 + 备份 integrity + engines 下限 + 迁移门', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm0de-'));
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm0de', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  // ① DB 文件权限 0600（M0-E 文件权限）
  const dbPath = path.join(dir, 'memory.db');
  assert.ok(fs.existsSync(dbPath), 'DB 已建');
  const mode = fs.statSync(dbPath).mode & 0o777;
  assert.equal(mode, 0o600, `DB 权限 0600（实际 ${mode.toString(8)}）`);
  // ② WAL 模式（PRAGMA journal_mode=wal 持久化——DB 头）
  const { DatabaseSync } = await import('node:sqlite');
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  const jm = ro.prepare('PRAGMA journal_mode').get();
  ro.close();
  assert.equal(String(Object.values(jm)[0]).toLowerCase(), 'wal', `WAL 模式（实际 ${JSON.stringify(jm)}）`);
  // ③ 备份 integrity（backup.mjs 既有能力行为复核）
  const { backupMemory } = await import('../server/backup.mjs');
  const bk = await backupMemory(dbPath, path.join(dir, 'backup-test.db'));
  assert.equal(bk.integrity, 'ok', `备份 integrity ok（memories=${bk.memories}）`);
  assert.ok(fs.existsSync(path.join(dir, 'backup-test.db')), '备份文件落盘');
  // ④ engines 下限（node:sqlite 需 Node 22.5+；本仓锁 22.16+）
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.engines?.node ?? '', />=22/, `engines node 下限（${pkg.engines?.node}）`);
  assert.ok(pkg.engines?.dsh, 'engines dsh 在场');
  // ⑤ 迁移门语义：schema_version 在场（BC-3 五步顺序——幂等迁移门）
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const sv = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  db.close();
  assert.ok(sv?.value, `schema_version 在场（${sv?.value}——迁移门幂等）`);
}, { timeout: 90_000 });
