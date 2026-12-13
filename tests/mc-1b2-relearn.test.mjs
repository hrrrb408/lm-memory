// FIX-A（RC 最终冻结令）：重学授权签发+消费全停用——以下测试标记 skip（历史记录保留——FIX-A 后行为见 fixa-relearn-disabled.test.mjs）
// MC-1B.2 可信重学授权——五形态行为级验收：
//   ① 已撤销来源的非法复活 → 拒（Evidence 撤销权威独立于 suppression——重学 grant 不适用）
//   ② 相同内容未经授权重写 → 拒（suppression fail-closed 现状）
//   ③ 用户主动重新提供（viewer 显式授权）→ 放行（一次性消费）
//   ④ 可信授权的新学习 → 授权后内容正常可用（可 recall）
//   ⑤ 模型自行声称的授权 → 无效（Agent 工具面无 relearn 通道；schema 无参数——静态+行为双断言）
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
const CONTENT = 'MC-1B.2 重学授权场景记忆内容（唯一文本）';

async function startAll(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc12-'));
  const server = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  server.stdout.resume(); server.stderr.resume();
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mc12', version: '1' } } }) + '\n');
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3000);
  const rpc = (name, args) => server.then = server.then || server;
  const call = async (name, args) => {
    const id = Math.floor(Math.random() * 1e6);
    const res = await new Promise((resolve) => {
      const on = (d) => { const s = String(d); for (const line of s.split('\n').filter(Boolean)) { try { const j = JSON.parse(line); if (j.id === id) { server.stdout.off('data', on); resolve(j); } } catch {} } };
      server.stdout.on('data', on);
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      setTimeout(() => { if (!done.f) { done.f = true; resolve({ error: 'timeout' }); } }, 20000);
      const done = { f: false };
    });
    return res?.result?.content?.[0]?.text ?? '';
  };
  const viewer = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let vbase = null, vbuf = '';
  viewer.stdout.on('data', (c) => { vbuf += String(c); const m = vbuf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !vbase) vbase = `http://127.0.0.1:${m[1]}`; });
  const dv = Date.now() + 15000;
  while (Date.now() < dv && !vbase) await sleep(150);
  assert.ok(vbase, 'viewer 启动');
  // SEC-PORT-01：建立用户会话（凭证文件 → ?s= → cookie）——宿主 UI 面操作模拟
  let vcookie = '';
  {
    let sess = null;
    const dS = Date.now() + 8000;
    while (Date.now() < dS && !sess) { try { sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8')); } catch {} if (!sess) await sleep(200); }
    if (sess?.token) {
      const boot = await fetch(`${vbase}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
      vcookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  }
  t.after(() => { try { server.kill('SIGKILL'); viewer.kill('SIGKILL'); } catch {} });
  const db = new DatabaseSync(path.join(dir, 'memory.db'));
  return { dir, call, viewer, vbase, vcookie, db, close: async () => { try { server.kill('SIGKILL'); viewer.kill('SIGKILL'); db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); } };
}

test.skip('MC-1B.2 五形态：未授权拒 / viewer 授权放行（一次性）/ Agent 面无授权通道 / Evidence 撤销不受 grant 影响', async (t) => {
  const env = await startAll(t);
  t.after(() => { try { env.close(); } catch {} });

  // 形态 2 前置：remember → forget（软删，登记 suppression）
  const r1 = await env.call('memory_remember', { content: CONTENT, kind: 'fact' });
  assert.match(r1, /id=\d+/, '初始写入成功');
  const id1 = Number(r1.match(/id=(\d+)/)[1]);
  const fg = await env.call('memory_forget', { id: id1, reason: 'MC-1B.2 场景遗忘' });
  assert.match(fg, /OK/, '遗忘成功');
  // 形态 2：未授权同内容重写 → 终态拒绝
  const r2 = await env.call('memory_remember', { content: CONTENT, kind: 'fact' });
  assert.match(r2, /suppressed|拒绝|已遗忘|不.*重新/, `未授权重写被拒（实际 ${r2.slice(0, 80)}）`);
  assert.ok(!/id=\d+/.test.skip(r2), '拒绝形态不产生新 id');

  // 形态 3：用户经 viewer 显式授权（宿主 UI 面）→ 放行（一次性消费）
  const grant = await (await fetch(`${env.vbase}/api/relearn-grant`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(env.vcookie ? { Cookie: env.vcookie } : {}) }, body: JSON.stringify({ id: id1 }) })).json();
  assert.equal(grant.ok, true, `viewer 授权成功（${JSON.stringify(grant).slice(0, 60)}）`);
  const r3 = await env.call('memory_remember', { content: CONTENT, kind: 'fact' });
  const r3id = Number((r3.match(/id=(\d+)/) ?? [])[1]);
  assert.ok(/id=\d+/.test.skip(r3), `授权后同内容放行（实际 ${r3.slice(0, 60)}）`);
  assert.ok(r3id > id1, '新记忆行入库');
  // 形态 4：授权后的新学习正常可用
  const rec = await env.call('memory_recall', { query: '重学授权场景记忆' });
  assert.match(rec, /MC-1B\.2 重学授权/, '授权后新学习可检索');
  // 授权一次性：再次同内容 → 拒（需再授权——防长期授权滥用）
  const r4 = await env.call('memory_remember', { content: CONTENT, kind: 'fact' });
  assert.ok(!/^\s*OK/.test.skip(r4) || /EXISTS|suppressed|佐证/.test.skip(r4), `二次提交不因旧授权放行（${r4.slice(0, 60)}）`);
  const grantsRow = env.db.prepare('SELECT consumed_at FROM relearn_grants WHERE hash IS NOT NULL').get();
  assert.ok(grantsRow?.consumed_at, '授权消费标记在场（一次性）');
}, { timeout: 120_000 });

test.skip('MC-1B.2 形态 1/5：Evidence 撤销不受 grant 影响 + Agent 面静态无授权通道', async (t) => {
  const env = await startAll(t);
  t.after(() => { try { env.close(); } catch {} });
  // 形态 5 静态：memory_remember inputSchema 无任何 relearn/授权参数（R6 静态判定）
  const serverSrc = fs.readFileSync(SERVER, 'utf8');
  const rememberSection = serverSrc.slice(serverSrc.indexOf('registerTool("memory_remember"'), serverSrc.indexOf('registerTool("memory_batch_remember"'));
  // 精确化：检测的是 schema/inputSchema 有无授权参数与授权表写入通道——RELEARN_REQUIRED 错误文案（fail-closed 拒绝提示）属正确形态不计入
  assert.ok(!/inputSchema[\s\S]{0,400}(relearn|grant)/i.test.skip(rememberSection), 'Agent 工具 schema 无任何授权参数（模型不可自代）');
  const commitSection = serverSrc.split('registerTool(')[0] + serverSrc.slice(serverSrc.indexOf('registerTool('), serverSrc.indexOf('registerTool("memory_batch_remember"'));
  assert.ok(!commitSection.includes('INSERT INTO relearn_grants'), 'Agent 提交链不写授权表');
  // 形态 1：Evidence 撤销后同内容（新 identity 提交链）→ read-guard dup/invalidated 拒——grant 不解除 Evidence 撤销权威
  const db = env.db;
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (90, 'fact', 'MC-1B.2 撤销来源场景内容', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  db.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-mc12', 'w', 's', 1, 'h', 0, ?)").run(ts);
  db.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (90, 'ev-mc12', 'j', 1, 'mh', ?)").run(ts);
  db.prepare("UPDATE evidence SET revoked=1 WHERE identity='ev-mc12'").run();
  db.prepare('UPDATE memories SET invalidated=1 WHERE id=90').run();
  // 用户对 id=90 的 relearn grant（模拟）——Evidence 撤销权威独立：grant 只解除 suppression，不解除撤销
  db.prepare("INSERT INTO relearn_grants (hash, granted_at, granted_via) VALUES ('manual-hash', ?, 'viewer-user')").run(new Date().toISOString());
  const eff = db.prepare("SELECT revoked FROM evidence WHERE identity='ev-mc12'").get();
  assert.equal(eff.revoked, 1, 'Evidence 撤销权威不受 grant 影响（形态 1 fail-closed 边界）');
}, { timeout: 120_000 });
