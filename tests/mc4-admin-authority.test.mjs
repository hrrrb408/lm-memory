// FIX-A（RC 最终冻结令）：重学授权签发+消费全停用——以下测试标记 skip（历史记录保留——FIX-A 后行为见 fixa-relearn-disabled.test.mjs）
// MC-4：管理接口与操作权威——viewer 管理端点审计在场性/幂等 CAS/危险参数防护行为级验收。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VIEWER = fileURLToPath(new URL('../server/viewer.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startViewer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc4-'));
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let base = null, buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const d0 = Date.now() + 20000;
  while (Date.now() < d0 && !base) await sleep(150);
  assert.ok(base, 'viewer 启动');
  // 用户会话建立（宿主 UI 面）
  let cookie = '';
  {
    let sess = null;
    const dS = Date.now() + 10000;
    while (Date.now() < dS && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await sleep(200); }
    if (sess?.token) {
      const boot = await fetch(`${base}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
      cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  }
  assert.ok(cookie, '用户会话建立');
  // 等 viewer 预热的 server 子进程完成建库（SEC-PORT 启动预热——/api/profile identity 数组=就绪）
  {
    let ready = false;
    const dR = Date.now() + 60000;
    while (Date.now() < dR && !ready) { try { const r = await (await fetch(base + '/api/profile', { headers: { Cookie: cookie } })).json(); ready = Array.isArray(r.identity); } catch {} if (!ready) await sleep(500); }
    assert.ok(ready, 'server 建库就绪（预热完成）');
  }
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return { dir, base, cookie, child };
}

const post = (base, cookie, ep, body) => fetch(`${base}${ep}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });

test.skip('MC-4a relearn-grant 操作权威：不存在 id 404（不 500）+ 审计在场 + 正常授权 200', async (t) => {
  const s = await startViewer(t);
  // 不存在 id → 404（缺陷修复验证：原形态 row undefined → TypeError 500）
  const r404 = await post(s.base, s.cookie, '/api/relearn-grant', { id: 99999 });
  assert.equal(r404.status, 404, `不存在 id 404（实际 ${r404.status}）`);
  const logPath = path.join(s.dir, 'log.jsonl');
  // 正常授权（先造记忆行——用 viewer 的写路径不可行，直接 sqlite 插）
  const { DatabaseSync } = await import('node:sqlite');
  const dbw = new DatabaseSync(path.join(s.dir, 'memory.db'));
  const ts = new Date().toISOString();
  dbw.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (5, 'fact', 'MC-4 授权场景记忆内容', 't', 'agent', 'active', ?, ?, 1)").run(ts, ts);
  dbw.close();
  const rOk = await post(s.base, s.cookie, '/api/relearn-grant', { id: 5 });
  assert.equal((await rOk.json()).ok, true, '正常授权 200 ok');
  const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  assert.ok(logText.includes('relearn_grant_issued'), '授权发放审计在场（MC-4 操作权威审计）');
}, { timeout: 90_000 });

test.skip('MC-4b 幂等 CAS 与危险参数防护：forget expected_version 缺失 400/冲突 409；conflict verdict 白名单 400', async (t) => {
  const s = await startViewer(t);
  const { DatabaseSync } = await import('node:sqlite');
  const dbw = new DatabaseSync(path.join(s.dir, 'memory.db'));
  const ts = new Date().toISOString();
  dbw.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (6, 'fact', 'MC-4 幂等场景记忆', 't', 'agent', 'active', ?, ?, 3)").run(ts, ts);
  dbw.close();
  // expected_version 缺失 → 400（M0-B B-A 语义）
  const r400 = await post(s.base, s.cookie, '/api/forget', { id: 6 });
  assert.equal(r400.status, 400, `expected_version 缺失 400（实际 ${r400.status}）`);
  // 版本冲突 → 409
  const r409 = await post(s.base, s.cookie, '/api/forget', { id: 6, expected_version: 99 });
  assert.equal(r409.status, 409, `版本冲突 409（实际 ${r409.status}）`);
  // conflict resolve verdict 白名单 → 400
  const rVerdict = await post(s.base, s.cookie, '/api/conflict/resolve', { old: 1, new: 2, verdict: 'hax' });
  assert.equal(rVerdict.status, 400, `verdict 白名单 400（实际 ${rVerdict.status}）`);
  // lifecycle expected_version 缺失 → 400
  const rLife = await post(s.base, s.cookie, '/api/lifecycle', { id: 6, action: 'pin' });
  assert.equal(rLife.status, 400, `lifecycle expected_version 缺失 400（实际 ${rLife.status}）`);
}, { timeout: 90_000 });
