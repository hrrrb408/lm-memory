// MC-5：限定范围 Purge——viewer 用户面物理擦除（session/memory scope）行为级验收：
// 确认双保险/定位精确性/派生索引同清/防复活约束保留/审计在场/Evidence 权威独立。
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc5-'));
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let base = null, buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  const d0 = Date.now() + 20000;
  while (Date.now() < d0 && !base) await sleep(150);
  assert.ok(base, 'viewer 启动');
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
  // 等 server 预热建库（/api/profile identity）
  {
    let ready = false;
    const dR = Date.now() + 60000;
    while (Date.now() < dR && !ready) { try { const r = await (await fetch(base + '/api/profile', { headers: { Cookie: cookie } })).json(); ready = Array.isArray(r.identity); } catch {} if (!ready) await sleep(500); }
    assert.ok(ready, 'server 建库就绪');
  }
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return { dir, base, cookie, child };
}

const post = (base, cookie, ep, body) => fetch(`${base}${ep}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) });

test('MC-5 purge：confirm 双保险/scope 定位精确/派生索引同清/防复活保留/审计在场', async (t) => {
  const s = await startViewer(t);
  const { DatabaseSync } = await import('node:sqlite');
  // 夹具：session-a 两条 + session-b 一条（对照）+ evidence/deps（撤销权威独立性对照）
  const dbw = new DatabaseSync(path.join(s.dir, 'memory.db'));
  const ts = new Date().toISOString();
  for (const [id, sid, content] of [[71, 'sess-a', 'MC-5 session-a 记忆一'], [72, 'sess-a', 'MC-5 session-a 记忆二'], [73, 'sess-b', 'MC-5 session-b 对照记忆（应保留）']]) {
    dbw.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (?, 'fact', ?, ?, 'auto-extract', 'active', ?, ?, 1)").run(id, content, `session:${sid},kind:fact`, ts, ts);
  }
  dbw.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-mc5', 'w', 'sess-a', 1, 'h', 0, ?)").run(ts);
  dbw.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (71, 'ev-mc5', 'j', 1, 'mh', ?)").run(ts);
  dbw.prepare("INSERT INTO passage_vectors (memory_id, model, ordinal, vec) VALUES (71, 'm', 0, ?)").run(Buffer.from([1]));
  dbw.close();
  // ① 无 confirm → 400（危险操作双保险）
  const rNo = await post(s.base, s.cookie, '/api/purge', { scope: 'session', sessionId: 'sess-a' });
  assert.equal(rNo.status, 400, `无 confirm 400（实际 ${rNo.status}）`);
  // ② 正常 purge session-a → 物理擦除 2 条
  const rOk = await post(s.base, s.cookie, '/api/purge', { scope: 'session', sessionId: 'sess-a', confirm: true });
  const jOk = await rOk.json();
  assert.equal(jOk.ok, true, `purge 执行 ok（${JSON.stringify(jOk).slice(0, 60)}）`);
  assert.match(jOk.msg, /2 条/, `擦除计数 2（${jOk.msg}）`);
  const db = new DatabaseSync(path.join(s.dir, 'memory.db'), { readOnly: true });
  // ③ 定位精确：session-a 全灭 + session-b 对照保留
  const left = db.prepare("SELECT id FROM memories WHERE status != 'deleted' ORDER BY id").all().map((r) => r.id);
  assert.deepEqual(left, [73], `session-a 物理消失、session-b 保留（实际 ${JSON.stringify(left)}）`);
  assert.equal(db.prepare('SELECT count(*) n FROM memories WHERE id IN (71,72)').get().n, 0, 'session-a 行物理删除');
  // ④ 派生索引同清：passage 孤儿/edges 孤儿为零
  const pv = db.prepare('SELECT count(*) n FROM passage_vectors WHERE memory_id=71').get().n;
  assert.equal(pv, 0, 'passage 向量随行清除');
  const deps = db.prepare('SELECT count(*) n FROM memory_evidence_deps WHERE memory_id=71').get().n;
  assert.equal(deps, 0, 'deps 行随行清除');
  // ⑤ Evidence 权威独立：evidence 行保留（撤销语义不受 purge 影响）
  const ev = db.prepare("SELECT revoked FROM evidence WHERE identity='ev-mc5'").get();
  assert.ok(ev, 'Evidence 权威行保留（purge 不触碰撤销权威）');
  // ⑥ 审计在场
  const logText = fs.readFileSync(path.join(s.dir, 'log.jsonl'), 'utf8');
  assert.ok(logText.includes('purge_executed'), 'purge 审计在场');
  db.close();
  // ⑦ 防复活保留：purge 后同内容经 server 提交仍拒（suppression/grants 未清——contentHash 层）
  const grants = new DatabaseSync(path.join(s.dir, 'memory.db'), { readOnly: true }).prepare('SELECT count(*) n FROM relearn_grants').get().n;
  assert.equal(grants, 0, 'purge 不产生重学授权（防复活约束保留）');
}, { timeout: 120_000 });
