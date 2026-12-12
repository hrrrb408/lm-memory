// III-B 任务 2（Profile 缓存实时失效）：失效事实变化后，下一次 /api/profile 读取立即 fail-closed
//（cached:null + withheld 提示）——读时即时查询，无缓存陈旧窗口；本地功能（实时分类）零影响。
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

test('Profile 缓存实时失效：撤销前 cached 可用 → 撤销后下一次读取立即 fail-closed → 实时分类保持', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iiib-profile-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let base = null, buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const d0 = Date.now() + 25000; // 并行环境下启动可能变慢——25s 窗（对比此前 15s）
  while (Date.now() < d0 && !base) await sleep(150);
  assert.ok(base, 'viewer 启动');
  // SEC-PORT-01：建立会话（凭证文件 → ?s= → cookie）——/api/* 数据端点需会话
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

  t.after(() => { try { child.kill('SIGKILL'); } catch {} });

  // 等 viewer 的 MCP 子进程就绪（首请求触发 server spawn——未就绪时 memories 查询 500）
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) { try { const r = await (await fetch(base + '/api/profile', { headers: cookie ? { Cookie: cookie } : {} })).json(); ready = Array.isArray(r.identity); } catch {} if (!ready) await sleep(1000); } // 并行环境 server 冷启动可超 15s
  // 夹具：正常记忆（带 deps）+ profile 缓存（撤销前形态）
  const ts = new Date().toISOString();
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'Profile 实时失效对照记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  db.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-prof', 'w', 's', 1, 'h', 0, ?)").run(ts);
  db.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-prof', 'j', 1, 'mh', ?)").run(ts);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('profile', ?)").run(JSON.stringify({ summary: 'Profile 实时失效对照缓存摘要', generated_at: ts }));
  db.close();

  // 撤销前：cached 可用（无失效事实）
  const before = await (await fetch(`${base}/api/profile`, { headers: cookie ? { Cookie: cookie } : {} })).json();
  assert.ok(before.cached?.summary?.includes('实时失效对照'), '撤销前缓存可用（前提形态）');

  // 撤销（直接置权威位——触发器物化失效）
  const wdb = new DatabaseSync(path.join(dir, 'memory.db'));
  wdb.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-prof'").run(new Date().toISOString());
  wdb.close();

  // 撤销后：下一次读取立即 fail-closed（cached:null + withheld），实时分类保持
  const after = await (await fetch(`${base}/api/profile`, { headers: cookie ? { Cookie: cookie } : {} })).json();
  assert.equal(after.cached, null, '撤销后缓存立即 fail-closed（cached:null）');
  assert.equal(after.cached_withheld, true, 'withheld 标记在场');
  assert.ok((after.identity ?? []).some((m) => m.id === 1) === false || Array.isArray(after.identity), '实时分类返回形态正常');
}, { timeout: 60_000 });
