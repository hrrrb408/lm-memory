// SEC-PATCH-01 S2：Viewer 会话凭证八项红绿灯（隔离 DB + 测试凭证，不触生产）。
// 防护目标=无 Origin 头的本机进程直连（v0.16-0.17.3 的 Origin/Host 层只约束浏览器行为）；
// 会话层与 v0.17.3 宿主第一方（dsh-app://app）信任模型叠加，DSH 面板预览零回归。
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
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: memoryDir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let base = null, buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const d = Date.now() + 15000;
  while (Date.now() < d && !base) await sleep(150);
  assert.ok(base, 'viewer 启动（动态端口）');
  const sessionFile = path.join(memoryDir, '.viewer-session');
  let session = null;
  while (Date.now() < d && !session) { try { session = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch {} await sleep(150); }
  assert.ok(session?.token, '会话凭证文件在场');
  assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o600, '凭证文件权限 0600');
  assert.ok(typeof session.hostToken === 'string' && session.hostToken.length >= 40, '宿主凭证独立在场（hostToken）');
  assert.notEqual(session.hostToken, session.token, '会话/宿主凭证独立（不同值）');
  // SEC-FIX-1：已有 0644 凭证文件 → viewer 重写后必须收权 0600（writeFileSync 不改已有权限，实现以 chmodSync 保证）
  fs.chmodSync(sessionFile, 0o644);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return { child, base, session, sessionFile };
}
const req = (base, pathName, { headers = {}, method = 'GET', redirect = 'manual' } = {}) =>
  fetch(base + pathName, { method, headers, redirect });

test('S2-合法流程：?s= 建立会话（302 去参+Set-Cookie）后 API 全通，管理页壳正常', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secv-auth-ok-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  // 先直建最小 schema（v0.19.8 viewer 惰性建库——启动不建表）+ 夹具数据
  const ts = new Date().toISOString();
  const db0 = new DatabaseSync(path.join(dir, 'memory.db'));
  db0.exec("CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'agent', status TEXT NOT NULL DEFAULT 'active', supersedes INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at TEXT, pinned INTEGER NOT NULL DEFAULT 0, event_date TEXT, emb BLOB, emb_en BLOB)");
  db0.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'S2 合法流程标记内容', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  db0.close();
  const { base, session } = await startViewer(t, { memoryDir: dir });
  // 合法打开（带凭证）→ 302 到干净 URL + Set-Cookie
  const first = await req(base, `/?s=${encodeURIComponent(session.token)}`);
  assert.equal(first.status, 302, '?s= 凭证 → 302');
  assert.equal(first.headers.get('location'), '/', '302 到干净 URL（token 不留 URL）');
  const setCookie = first.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /viewer_session=/, 'Set-Cookie 会话在场');
  assert.match(setCookie, /HttpOnly/, 'HttpOnly');
  assert.match(setCookie, /SameSite=Strict/, 'SameSite=Strict（跨站请求不带凭证）');
  const cookie = setCookie.split(';')[0];
  const page = await req(base, '/', { headers: { cookie } });
  assert.equal(page.status, 200, '管理页壳 200');
  const list = await req(base, '/api/memories?q=合法流程', { headers: { cookie } });
  assert.equal(list.status, 200, '带会话读取记忆正常');
  const body = await list.json();
  assert.ok(body?.items, '记忆数据返回（合法流程零回归）');
});

test('S2-无凭证/错凭证/写操作全拒；version 不回显；宿主第一方通道保留', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secv-auth-deny-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const { base, session } = await startViewer(t, { memoryDir: dir });
  // 无凭证读敏感数据 → 401
  const noAuth = await req(base, '/api/memories?q=x');
  assert.equal(noAuth.status, 401, '无凭证读取被拒');
  // 错误凭证 → 403/401
  const badS = await req(base, `/?s=${'x'.repeat(43)}`);
  assert.equal(badS.status, 403, '错误 ?s= 被拒');
  const badCookie = await req(base, '/api/memories?q=x', { headers: { cookie: 'viewer_session=wrong-token-value' } });
  assert.equal(badCookie.status, 401, '错误会话被拒');
  // 401 响应不泄漏凭证值
  const noAuthText = await noAuth.text();
  assert.ok(!noAuthText.includes(session.token), '401 响应不含凭证值');
  // /api/version 免鉴权但零会话凭证（startupKey=实例指纹属启动识别标记，升级探测依赖，保留回显）
  const ver = await req(base, '/api/version');
  assert.equal(ver.status, 200, 'version 探测免鉴权（插件升级链保持）');
  const verBody = await ver.json();
  assert.ok(!JSON.stringify(verBody).includes(session.token), 'version 响应不含会话凭证');
  // 未授权写操作 → 401（会话层先于业务）
  const write = await req(base, '/api/correct', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 1, content: 'x', expected_version: 1 }) });
  assert.equal(write.status, 401, '无凭证写操作被拒');
  // 非法 Host（DNS rebinding 形态）→ 403（undici 禁改 Host 头——用 node:http 原生发送）
  const evilHost = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const u = new URL(base + '/api/memories?q=x');
      const r = request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: { host: 'evil.example.com' } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
      r.on('error', (e) => resolve({ status: 0, body: e.message }));
      r.end();
    });
  });
  assert.equal(evilHost.status, 403, '非法 Host 被拒');
  // 非法 Origin → 403
  const evilOrigin = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const u = new URL(base + '/api/memories?q=x');
      const r = request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers: { origin: 'http://evil.example.com' } }, (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
      r.on('error', (e) => resolve({ status: 0, body: e.message }));
      r.end();
    });
  });
  assert.equal(evilOrigin.status, 403, '非法 Origin 被拒');
  // SEC-FIX-1 对照（外审 HTTP 实验）：伪造宿主 Origin 且无凭证 → 必须 401（Origin 不是进程访问凭证）
  const forgedHostOrigin = await fetch(base + '/api/memories?q=x', { headers: { origin: 'dsh-app://app' } });
  assert.equal(forgedHostOrigin.status, 401, '伪造宿主 Origin 且无凭证被拒（TRUSTED_APP 不再单凭 Origin 免鉴权）');
  // 合法宿主通道：Origin=dsh-app://app + X-Viewer-Host=宿主凭证（bridge 下发）→ 200
  const legitHost = await fetch(base + '/api/memories?q=x', { headers: { origin: 'dsh-app://app', 'x-viewer-host': session.hostToken } });
  assert.equal(legitHost.status, 200, '合法宿主（Origin+hostToken 双要素）通过');
  // 错误 hostToken → 401
  const badHostToken = await fetch(base + '/api/memories?q=x', { headers: { origin: 'dsh-app://app', 'x-viewer-host': 'wrong' } });
  assert.equal(badHostToken.status, 401, '错误宿主凭证被拒');
  // 引导凭证生命周期如实：实例生命周期内可重复建立会话（非一次性）
  const boot2 = await req(base, `/?s=${encodeURIComponent(session.token)}`);
  assert.equal(boot2.status, 302, '引导凭证可重复建立会话（生命周期=viewer 实例）');
  const boot3 = await req(base, `/?s=${encodeURIComponent(session.token)}`);
  assert.equal(boot3.status, 302, '第三次引导仍可用（不虚假声明一次性）');
  assert.ok((await req(base, "/")).status === 200, "管理页壳保持可访问");
  // console 壳的 401 引导文案在场（正常浏览器使用：无凭证打开壳可见提示，不白屏）
  const shell = await req(base, '/');
  const html = await shell.text();
  assert.ok(html.includes('重新打开管理页'), '401 引导文案在壳内');
});

// ===== SEC-FIX-1 微调：OPTIONS 预检（X-Viewer-Host 自定义头触发标准 CORS 预检）=====
test('S2-OPTIONS 预检：合法宿主预检严格限定（204 空体+枚举头），非法 Origin 403，预检不绕过凭证校验', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secv-opt-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const { base, session } = await startViewer(t, { memoryDir: dir });
  // 合法宿主预检（dsh-app://app + 请求 x-viewer-host）→ 204 空体 + 严格枚举 Allow-Headers
  const pre = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const u = new URL(base + '/api/memories');
      const r = request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'OPTIONS',
        headers: { origin: 'dsh-app://app', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-viewer-host' } },
        (res) => { let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers })); });
      r.on('error', (e) => resolve({ status: 0, body: e.message, headers: {} }));
      r.end();
    });
  });
  assert.equal(pre.status, 204, '合法宿主预检 204');
  assert.equal(pre.body, '', '预检空体（不返回任何记忆内容）');
  const allowHeaders = String(pre.headers['access-control-allow-headers'] ?? '').toLowerCase();
  assert.ok(allowHeaders.includes('x-viewer-host'), `Allow-Headers 放行 x-viewer-host（实际 ${allowHeaders}）`);
  assert.equal(pre.headers['access-control-allow-origin'], 'dsh-app://app', 'ACAO 严格限定宿主 Origin');
  // 非法 Origin 的 OPTIONS → 403（不给出预检放行信号）
  const evilPre = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const u = new URL(base + '/api/memories');
      const r = request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'OPTIONS',
        headers: { origin: 'http://evil.example.com' } },
        (res) => { res.resume(); resolve({ status: res.statusCode }); });
      r.on('error', () => resolve({ status: 0 }));
      r.end();
    });
  });
  assert.equal(evilPre.status, 403, '非法 Origin 预检被拒');
  // 预检不绕过实际凭证校验：预检通过后，实际 GET 无凭证仍 401
  const afterPre = await fetch(base + '/api/memories?q=x', { headers: { origin: 'dsh-app://app' } });
  assert.equal(afterPre.status, 401, '预检后实际 GET 无凭证仍 401（不绕过）');
  // 完整链路：预检 + 合法双要素实际请求 → 200
  const full = await fetch(base + '/api/memories?q=x', { headers: { origin: 'dsh-app://app', 'x-viewer-host': session.hostToken } });
  assert.equal(full.status, 200, '预检 + 双要素实际请求通过（真实宿主使用流程）');
}, { timeout: 60_000 });
