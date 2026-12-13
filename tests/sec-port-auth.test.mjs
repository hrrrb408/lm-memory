// SEC-PORT-01：2.0 viewer 会话/宿主双凭证鉴权移植验收（八项红绿灯——v0.19.9 已验收形态等价移植）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const VIEWER = fileURLToPath(new URL('../server/viewer.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startViewer(t, { memoryDir }) {
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: memoryDir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let base = null, buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const d = Date.now() + 15000;
  while (Date.now() < d && !base) await sleep(150);
  assert.ok(base, 'viewer 启动（动态端口）');
  const sessionFile = path.join(memoryDir, '.viewer-session');
  let session = null;
  while (Date.now() < d && !session) { try { session = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch {} await sleep(150); }
  assert.ok(session?.token && session?.hostToken, '双凭证文件在场');
  assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600, '凭证文件 0600');
  assert.notEqual(session.hostToken, session.token, '会话/宿主凭证独立');
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return { child, base, session };
}

test('SEC-PORT-1 合法流程与拒绝面：?s= 会话/无凭证 401/错凭证 401·403/非法 Host·Origin 403/伪造宿主 401/合法双要素 200/预检 204 空体', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secport-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  // 先 spawn memory-server 建库建表（viewer 惰性建库）→ kill → 插夹具
  const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
  const sdb = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'ignore', 'ignore'] });
  await sleep(3500); sdb.kill('SIGKILL'); await sleep(500);
  const ts = new Date().toISOString();
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'SEC-PORT 测试记忆内容', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  console.error('[dbg-t] tables:', JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)));
  db.close();
  const { base, session } = await startViewer(t, { memoryDir: dir });
  const req = (p, opts = {}) => fetch(base + p, { redirect: 'manual', ...opts });

  // 合法流程：?s= → 302+Set-Cookie → 带 cookie 读记忆
  const first = await req(`/?s=${encodeURIComponent(session.token)}`);
  assert.equal(first.status, 302, '?s= → 302 干净 URL');
  assert.match(first.headers.get('set-cookie') ?? '', /viewer_session=.*HttpOnly.*SameSite=Strict/s, 'Set-Cookie 严格属性');
  const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0];
  const list = await req('/api/memories?q=SEC-PORT', { headers: { cookie } });
  if (list.status !== 200) { try { console.error('[dbg-sp] body:', JSON.stringify(await list.json()).slice(0, 200)); } catch {} }
  assert.equal(list.status, 200, '会话读取记忆正常');
  assert.ok(((await list.json())?.items ?? []).some((m) => m.content.includes('SEC-PORT 测试记忆')), '夹具数据返回');

  // 拒绝面
  assert.equal((await req('/api/memories?q=x')).status, 401, '无凭证 401');
  assert.equal((await req('/api/memories?q=x', { headers: { cookie: 'viewer_session=wrong' } })).status, 401, '错会话 401');
  assert.equal((await req(`/?s=${'x'.repeat(43)}`)).status, 403, '错引导凭证 403');
  // undici 禁改 Host 头——用 node:http 原生发原始请求
  const rawReq = (headers) => new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const u = new URL(base + '/api/memories?q=x');
      const r = request({ hostname: '127.0.0.1', port: u.port, path: u.pathname + u.search, method: 'GET', headers }, (res) => { res.resume(); resolve(res.statusCode); });
      r.on('error', () => resolve(0)); r.end();
    });
  });
  assert.equal(await rawReq({ host: 'evil.example.com' }), 403, '非法 Host 403');
  assert.equal(await rawReq({ origin: 'http://evil.example.com' }), 403, '非法 Origin 403');
  assert.equal((await req('/api/memories?q=x', { headers: { origin: 'dsh-app://app' } })).status, 401, '伪造宿主 Origin 无凭证 401（双要素）');
  assert.equal((await req('/api/memories?q=x', { headers: { origin: 'dsh-app://app', 'x-viewer-host': session.hostToken } })).status, 200, '合法宿主双要素 200');
  assert.equal((await req('/api/memories?q=x', { headers: { origin: 'dsh-app://app', 'x-viewer-host': 'wrong' } })).status, 401, '错误 hostToken 401');

  // 未授权写被拒 + version 不泄漏会话凭证
  const write = await req('/api/correct', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 1, content: 'x', expected_version: 1 }) });
  assert.equal(write.status, 401, '无凭证写 401');
  const verBody = await (await req('/api/version')).json();
  assert.ok(!JSON.stringify(verBody).includes(session.token), 'version 不含会话凭证（startupKey=实例指纹保留）');

  // OPTIONS 预检：合法宿主 204 空体+枚举头；非法 Origin 403
  const pre = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const u = new URL(base + '/api/memories');
      const r = request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'OPTIONS', headers: { origin: 'dsh-app://app', 'access-control-request-headers': 'x-viewer-host' } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers })); });
      r.on('error', () => resolve({ status: 0, headers: {} })); r.end();
    });
  });
  assert.equal(pre.status, 204, '合法宿主预检 204');
  assert.equal(pre.body, '', '预检空体零数据');
  assert.ok(String(pre.headers['access-control-allow-headers'] ?? '').toLowerCase().includes('x-viewer-host'), 'Allow-Headers 枚举 x-viewer-host');
  assert.equal(pre.headers['access-control-allow-origin'], 'dsh-app://app', 'ACAO 限定宿主');
  const evilPre = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const u = new URL(base + '/api/memories');
      const r = request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'OPTIONS', headers: { origin: 'http://evil.example.com' } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.on('error', () => resolve(0)); r.end();
    });
  });
  assert.equal(evilPre, 403, '非法 Origin 预检 403');

  // 引导凭证生命周期：实例内可重复建立
  assert.equal((await req(`/?s=${encodeURIComponent(session.token)}`)).status, 302, '引导可重复（非一次性）');
}, { timeout: 90_000 });
