import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
const SERVER = path.join(process.cwd(), 'server', 'memory-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3adbg4-'));
const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
child.stdout.resume(); child.stderr.resume();
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dbg', version: '1' } } }) + '\n');
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
await sleep(3000);
const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
dbw.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, lease_epoch, owner, updated_at) VALUES ('s-mc3a', 'r-mc3a', 'running', 1, 1, 'mc3a-owner', ?)").run(new Date().toISOString());
dbw.close();
fs.writeFileSync(path.join(dir, 'pending-memories.jsonl'), [
  JSON.stringify({ op: 'remember', eid: 'e-good-1', kind: 'fact', content: 'MC-3 好行候选甲', sessionId: 's-mc3a', capturedAt: 'r-mc3a', epoch: 1, owner: 'mc3a-owner' }),
].join('\n') + '\n');
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'MC-3' } } }) + '\n');
await sleep(2500);
const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
console.log('[dbg4] candidate/ingest 审计:', logText.split('\n').filter((l) => l.includes('candidate') || l.includes('ingest')).map((l) => { try { const j = JSON.parse(l); return j.op + ':' + (j.disposition ?? j.reason ?? j.read ?? ''); } catch { return ''; } }).slice(-4).join(' | '));
console.log('[dbg4] 好行入库:', db.prepare("SELECT count(*) n FROM memories WHERE content LIKE 'MC-3 好行候选%'").get().n);
child.kill('SIGKILL');
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
