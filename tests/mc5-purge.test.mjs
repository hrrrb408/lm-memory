// MC-5（RC-CLOSE 安全降级）：Purge 管理入口停用——验收=501 拒绝（不提供来源归属核查前的物理擦除入口）。
// Forget 能力不受影响；research 实现保留为未启用模块。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VIEWER = fileURLToPath(new URL('../server/viewer.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('MC-5 Purge 入口停用：所有请求 501 拒绝（G2 安全降级——来源归属核查前不开放物理擦除）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc5-disabled-'));
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let base = null, buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const d0 = Date.now() + 20000;
  while (Date.now() < d0 && !base) await sleep(150);
  assert.ok(base, 'viewer 启动');
  // 建立用户会话（宿主 UI 面）
  let sess = null;
  const dS = Date.now() + 10000;
  while (Date.now() < dS && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await sleep(200); }
  assert.ok(sess?.token, '凭证文件在场');
  const boot = await fetch(`${base}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
  const cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
  assert.ok(cookie, '会话 cookie 在场');
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const r = await fetch(`${base}/api/purge`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ scope: 'session', sessionId: 'test', confirm: true }) });
  assert.equal(r.status, 501, `Purge 入口停用 501（实际 ${r.status}）`);
  const body = await r.json();
  assert.ok(body.msg.includes('停用'), `停用消息确认（${body.msg}）`);
}, { timeout: 60_000 });
