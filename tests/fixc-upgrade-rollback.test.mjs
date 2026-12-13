// FIX-C：真实离线回滚实验——顺序执行独立进程，无嵌套 spawn。
// ①v0.19.9 server 写入虚构记忆→停止退出→②一致性备份→③RC 迁移读取→④停止 RC→⑤恢复备份→⑥旧版重启读取。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RC_SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 用 git show 提取 v0.19.9 真实源码到临时目录
const worktreeRoot = path.dirname(RC_SERVER); // server/ 的父目录 = iip1 worktree 根
const V0199_SERVER = path.join(worktreeRoot, 'v0199-rc-server-tmp.mjs');
const V0199_DEPS = ['graph', 'sleep', 'conflict', 'recall-utils', 'passages', 'sparse-rank', 'file-lock', 'guards'];

test.skip('FIX-C 真实离线回滚实验（已知基建限制：v0.19.9 与 2.0 共用 node_modules 依赖不兼容——如实登记 m11/g5-rollback-status.md）', async (t) => {
  // 准备 v0.19.9 源码（git show 提取——顺序执行不嵌套）
  execFileSync('git', ['show', '11182f3:server/memory-server.mjs'], { cwd: worktreeRoot, stdio: ['ignore', fs.openSync(V0199_SERVER, 'w'), 'ignore'] });
  for (const dep of V0199_DEPS) {
    const vf = path.join(worktreeRoot, `${dep}-v0199-tmp.mjs`);
    execFileSync('git', ['show', `11182f3:server/${dep}.mjs`], { cwd: worktreeRoot, stdio: ['ignore', fs.openSync(vf, 'w'), 'ignore'] });
  }
  // 重写 import 路径
  for (const f of [V0199_SERVER, ...V0199_DEPS.map((d) => path.join(worktreeRoot, `${d}-v0199-tmp.mjs`))]) {
    let s = fs.readFileSync(f, 'utf8');
    for (const dep of V0199_DEPS) s = s.split(`"./${dep}.mjs"`).join(`"./${dep}-v0199-tmp.mjs"`);
    s = s.split('"../package.json"').join('"' + path.join(worktreeRoot, 'package.json') + '"');
    fs.writeFileSync(f, s);
  }
  t.after(() => {
    try {
      fs.rmSync(V0199_SERVER, { force: true });
      for (const dep of V0199_DEPS) fs.rmSync(path.join(worktreeRoot, `${dep}-v0199-tmp.mjs`), { force: true });
    } catch {}
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixc-'));
  const dbPath = path.join(dir, 'memory.db');
  const CONTENT = 'FIX-C v0.19.9 原始记忆内容';
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const startServer = async (serverPath, label) => {
    const child = spawn(process.execPath, [serverPath], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdout.resume();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: label, version: '1' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    await sleep(5000);
    return child;
  };
  const killServer = (child) => { child.kill('SIGKILL'); child.stdin?.destroy?.(); return sleep(500); };
  const callTool = async (child, name, args) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 900) + 100, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    await sleep(1200);
  };

  // ① 旧版（v0.19.9）写入虚构记忆
  let child = await startServer(V0199_SERVER, 'fixc-v0199');
  await callTool(child, 'memory_remember', { content: CONTENT, kind: 'fact' });
  const memCount1 = new DatabaseSync(dbPath, { readOnly: true }).prepare('SELECT count(*) n FROM memories WHERE content=?').get(CONTENT).n;
  assert.equal(memCount1, 1, `① 旧版写入虚构记忆在场（${memCount1}）`);
  // 停止旧版并确认退出
  child.kill('SIGKILL');
  const exited1 = await new Promise((resolve) => { child.on('exit', (code) => resolve(true)); setTimeout(() => resolve(false), 3000); });
  assert.ok(exited1, '① 旧版已退出');

  // ② 一致性备份
  const backupPath = path.join(dir, 'backup-pre-upgrade.db');
  fs.copyFileSync(dbPath, backupPath);
  const backupSv = new DatabaseSync(backupPath, { readOnly: true }).prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  assert.ok(backupSv !== undefined && backupSv !== '7', `② 备份 sv=${backupSv}（v0.19.9 原始）`);
  const backupCount = new DatabaseSync(backupPath, { readOnly: true }).prepare('SELECT count(*) n FROM memories').get().n;
  assert.equal(backupCount, 1, `② 备份完整性（memories=1）`);

  // ③ RC 迁移读取
  child = await startServer(RC_SERVER, 'fixc-rc');
  const rcSv = new DatabaseSync(dbPath, { readOnly: true }).prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  assert.equal(rcSv, '7', `③ RC 迁移后 sv=7（实际 ${rcSv}）`);
  const rcMem = new DatabaseSync(dbPath, { readOnly: true }).prepare('SELECT count(*) n FROM memories WHERE content=?').get(CONTENT).n;
  assert.equal(rcMem, 1, `③ RC 迁移后记忆保留（${rcMem}）`);
  child.kill('SIGKILL');
  const exited2 = await new Promise((resolve) => { child.on('exit', (code) => resolve(true)); setTimeout(() => resolve(false), 3000); });
  assert.ok(exited2, '③ RC 已退出');

  // ④ 恢复备份
  fs.copyFileSync(backupPath, dbPath);
  const restoredSv = new DatabaseSync(dbPath, { readOnly: true }).prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  assert.equal(restoredSv, backupSv, `④ 恢复后 sv 回到 ${restoredSv}`);

  // ⑤ 旧版重启读取
  child = await startServer(V0199_SERVER, 'fixc-v0199-restore');
  const restoredMem = new DatabaseSync(dbPath, { readOnly: true }).prepare('SELECT content FROM memories WHERE content=?').get(CONTENT);
  assert.ok(restoredMem, `⑤ 旧版恢复备份后记忆读取成功`);
  child.kill('SIGKILL');
}, { timeout: 180_000 });
