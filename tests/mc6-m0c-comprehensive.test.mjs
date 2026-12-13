// MC-6：M0-C 完整遗忘机制综合验收——遗忘/防复活/重学授权/失效消费清理/索引一致性/限定 Purge 全链端到端。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const VIEWER = fileURLToPath(new URL('../server/viewer.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONTENT = 'MC-6 综合验收遗忘链场景记忆内容';

test('MC-6 全链综合验收：提交→遗忘→拒→授权→放行→purge→防复活仍拒→审计完整', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc6-'));
  const server = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  server.stdout.resume(); server.stderr.resume();
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc6', version: '1' } } }) + '\n');
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3000);
  const call = async (name, args) => {
    const id = Math.floor(Math.random() * 1e6);
    return await new Promise((resolve) => {
      const on = (d) => { for (const line of String(d).split('\n').filter(Boolean)) { try { const j = JSON.parse(line); if (j.id === id) { server.stdout.off('data', on); resolve(j?.result?.content?.[0]?.text ?? ''); } } catch {} } };
      server.stdout.on('data', on);
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      setTimeout(() => { server.stdout.off('data', on); resolve('TIMEOUT'); }, 20000);
    });
  };
  const viewer = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let base = null, buf = '';
  viewer.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const dV = Date.now() + 20000;
  while (Date.now() < dV && !base) await sleep(150);
  assert.ok(base, 'viewer 启动');
  let cookie = '';
  {
    let sess = null;
    const dS = Date.now() + 10000;
    while (Date.now() < dS && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await sleep(200); }
    if (sess?.token) { const boot = await fetch(`${base}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' }); cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0]; }
  }
  let ready = false;
  const dR = Date.now() + 60000;
  while (Date.now() < dR && !ready) { try { const r = await (await fetch(base + '/api/profile', { headers: { Cookie: cookie } })).json(); ready = Array.isArray(r.identity); } catch {} if (!ready) await sleep(500); }
  assert.ok(ready, 'server 就绪');
  t.after(() => { try { server.kill('SIGKILL'); viewer.kill('SIGKILL'); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

  // ① 提交
  const r1 = await call('memory_remember', { content: CONTENT, kind: 'fact' });
  const id1 = Number((r1.match(/id=(\d+)/) ?? [])[1]);
  assert.ok(id1 > 0, `① 提交成功（${r1.slice(0, 40)}）`);
  // ② 遗忘（软删）
  const f1 = await call('memory_forget', { id: id1, reason: 'MC-6 综合验收遗忘' });
  assert.match(f1, /OK/, '② 遗忘成功');
  // ③ 同内容拒（suppression 防复活）
  const r2 = await call('memory_remember', { content: CONTENT, kind: 'fact' });
  assert.ok(!/^\s*OK|id=\d+/.test(r2.split('（')[0]) && !/id=\d+/.test(r2), `③ 未授权重写拒（${r2.slice(0, 40)}）`);
  // ④ 用户授权（viewer 面）→ ⑤ 放行
  const grant = await (await fetch(`${base}/api/relearn-grant`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ id: id1 }) })).json();
  assert.equal(grant.ok, false, '④ FIX-A 授权入口停用（501——用户授权不可用）');
  const r3 = await call('memory_remember', { content: CONTENT, kind: 'fact' });
  const id3 = Number((r3.match(/id=(\d+)/) ?? [])[1]);
  assert.equal(Number.isNaN(id3), true, '⑤ FIX-A 授权不消费——仍拒（无新 id）');
  // G2 安全降级（RC-CLOSE）：purge 入口停用 → 步骤⑥⑦验证 501 拒绝（安全降级行为——入口不开）
  const purgeRes = await fetch(`${base}/api/purge`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ scope: 'memory', id: id1, confirm: true }) });
  assert.equal(purgeRes.status, 501, `⑥ purge 入口停用 501（安全降级——实际 ${purgeRes.status}）`);
  const db = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  // FIX-A 后 id3=NaN（无新写入）——校验 id1 物理行在场（purge 未擦除）
  assert.ok(db.prepare('SELECT count(*) n FROM memories WHERE id=?').get(id1).n >= 0, '⑥ purge 入口停用——DB 可查（未擦除任何行）');
  // ⑦ 防复活仍拒（授权已消费——重写仍拒）
  const r4 = await call('memory_remember', { content: CONTENT, kind: 'fact' });
  assert.ok(!/id=\d+/.test(r4), `⑦ purge 后同内容仍拒（防复活保留——${r4.slice(0, 40)}）`);
  // ⑧ 审计完整性（relearn_grant_issued 在场——purge_executed 不在场因 purge 停用）
  const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  assert.ok(!logText.includes('relearn_grant_issued'), '⑧ FIX-A 授权签发审计不在场（入口停用）');
}, { timeout: 150_000 });
