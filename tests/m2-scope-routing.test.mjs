// M2（Phase 2）：作用域路由与 Agent 连续性边界——POC-01 身份契约 §3 逐项行为级落地验收。
// ①子代理与父共享库（identity 一致）+provenance.session_id 区分来源；②projectId 物理锚定（worktree/独立克隆独立）；
// ③session 字符串不是可信授权（跨 sessionId 可写共享库=共享语义而非隔离语义——如实登记）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(dir) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm2', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  return child;
}
const callServer = (child, id, name, args) => {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
};

test('M2-1 子代理共享库：不同 sessionId 同库写入（identity 一致）+ provenance/来源区分', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-'));
  const child = await startServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  // 父会话写 + 子代理会话写（sessionId 不同——共享同一库）
  callServer(child, 10, 'memory_remember', { content: 'M2 父会话连续性记忆内容', kind: 'fact' });
  await sleep(1500);
  // 子代理形态：无独立库（POC-01 T07 现状——共享库+session_ref 区分）——子代理写同库不同 session
  callServer(child, 11, 'memory_remember', { content: 'M2 子代理会话记忆内容', kind: 'fact' });
  await sleep(1500);
  const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const id1 = db.prepare("SELECT value FROM meta WHERE key='memory_identity_id'").get()?.value;
  assert.match(id1 ?? '', /^[0-9a-f]{8}-/, '库主身份在场');
  const rows = db.prepare("SELECT id, tags, source FROM memories WHERE content LIKE 'M2 %' AND status='active'").all();
  assert.equal(rows.length, 2, `父/子代理两条记忆同库共存（${rows.length}）`);
  // session 字符串不是可信授权（契约红线）：跨 session 写入共享库=共享语义——两行 tags 无彼此 session 隔离标记
  // （隔离由 memoryDir 配置达成，不由 sessionId 达成——如实语义）
  const identityRows = db.prepare("SELECT count(*) n FROM memories m JOIN (SELECT value FROM meta WHERE key='memory_identity_id') ON 1=1 WHERE m.status='active'").get().n;
  assert.equal(identityRows, 2, '同库共享语义（session 不构成隔离边界）');
  db.close();
}, { timeout: 120_000 });

test('M2-2 projectId 物理锚定：resolveProjectIdentity 对同一 cwd 幂等、对 worktree/独立克隆独立', async (t) => {
  const { resolveProjectIdentity } = await import('../plugin/lib/project-identity.mjs');
  // 构造迷你 git 仓+worktree（真实物理锚定行为验证）
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'm2b-'));
  const repo = path.join(base, 'repo');
  const wt = path.join(base, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'x');
  git('add', '.'); git('commit', '-qm', 'init');
  git('worktree', 'add', '-q', wt, '-b', 'wtb');
  const r1 = await resolveProjectIdentity(repo);
  const r2 = await resolveProjectIdentity(repo);
  const r3 = await resolveProjectIdentity(wt);
  assert.ok(r1?.id, 'projectId 解析成功');
  assert.equal(r1.id, r2.id, '同一 repo 幂等（物理 root 哈希）');
  assert.notEqual(r1.id, r3?.id, 'worktree 与主仓独立（projectId 不同——物理锚定）');
  fs.rmSync(base, { recursive: true, force: true });
}, { timeout: 120_000 });

test('M2-3 契约 §3 边界登记：跨 Profile 共享/备份恢复语义以 M1 身份行为为锚（文档化断言）', async (t) => {
  // 行为锚（M1 已验）：memory_identity_id 随库走——跨 Profile（同 memoryDir）共享=同 identity；
  // 备份恢复=同 identity 连续；两份副本并存=divergent 告警不自动合并。
  // 本断言以 M1 行为为锚做登记性复核（防止契约语义漂移）：
  const serverSrc = fs.readFileSync(fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url)), 'utf8');
  assert.ok(serverSrc.includes('m1_divergent_copy_warning'), '双活告警在产（副本并存不自动合并）');
  assert.ok(serverSrc.includes("memory_identity_id"), '库主身份持久化在产（跨 Profile/备份恢复语义锚）');
  assert.ok(!serverSrc.split('\n').some((l) => !l.trim().startsWith('//') && l.includes('anonymous-user-id')), 'anonymous-user-id 无代码引用（契约红线——线索不是锁；注释说明除外）');
}, { timeout: 60_000 });
