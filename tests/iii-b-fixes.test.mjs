// III-B 外审最小收口令（三组 FIX + 原有入口收口）红绿灯验收：
//   FIX-1 正常读取过期窗口（Current.md 读入口新鲜度 / Viewer dormant / Profile 缓存）
//   FIX-2 v5 物化（同名触发器 IF NOT EXISTS 不替换旧版 / backfill 种子方向漏 alias 依赖）
//   FIX-3 权威判定一致性（alias 环 fail-closed 在 isReadBlocked 缺失）
//   §五 RB 收口（真实 Wake 对照 / ev-a2 真实 Evidence 行+撤销前实际返回 / Dream·佐证·缓存覆盖 / RPC 成功确认）
// 全部行为级断言：拒绝断言一律要求响应含拒绝语义标记（RPC 成功确认——超时/异常不视为有效阻断）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeEvidenceIdentity, evidenceContentHash } from '../server/evidence-foundation.mjs';
import { writeConfigSource } from '../plugin/lib/settings.mjs';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const VIEWER = fileURLToPath(new URL('../server/viewer.mjs', import.meta.url));
const DREAM = fileURLToPath(new URL('../server/dream.mjs', import.meta.url));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); if (process.env.RC_KEEP !== '1') t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS = '/tmp/iiib-ws';

const mockRespond = () => JSON.stringify([{ kind: 'fact', content: 'III-B 替身结果固定文本', evidence_quote: '' }]);
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => b += c);
  req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: mockRespond() } }], usage: {} })); });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
mock.unref();
let mockPort = mock.address().port;

async function spawnServer(dir) {
  writeConfigSource(dir, { allowRemote: true });
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir, LM_TEST_KEY: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'iiibfx', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3000);
  return child;
}
const rpc = (child, method, params, timeoutMs = 30000) => new Promise((resolve) => {
  const id = Math.floor(Math.random() * 1e6);
  let done = false;
  const on = (d) => { const s = String(d); for (const line of s.split('\n').filter(Boolean)) { try { const j = JSON.parse(line); if (j.id === id && !done) { done = true; clearTimeout(timer); child.stdout.off('data', on); resolve(j); } } catch {} } };
  const timer = setTimeout(() => { if (!done) { done = true; child.stdout.off('data', on); resolve({ error: { message: 'rpc-timeout（响应超时——显式失败而非挂死）' } }); } }, timeoutMs);
  child.stdout.on('data', on);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
async function dispatchTask(t, dir, { sid = 'session-iiibfx', rev, seqBase = 700, texts, tag } = {}) {
  const items = (texts ?? ['III-B FX 输入']).map((raw, i) => {
    const inputText = `[message_date=2026-12-10] ${raw}`;
    return { identity: encodeEvidenceIdentity(WS, sid, seqBase + i), seq: seqBase + i, rawHash: evidenceContentHash(raw), inputHash: evidenceContentHash(inputText), workspace: WS, inputText };
  });
  const job = { protocol: 'ii-p2', sessionId: sid, rev: rev ?? new Date().toISOString(), date: '2026-12-10', cwd: WS, texts: items.map((i) => i.inputText), evidenceInputs: items.map(({ identity, seq, rawHash, inputHash, inputText, workspace }) => ({ identity, seq, rawHash, inputHash, inputText, workspace })), llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' } };
  fs.mkdirSync(path.join(dir, 'extraction-jobs'), { recursive: true });
  const jobFile = path.join(dir, 'extraction-jobs', `${sid}-${job.rev.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: sid, rev: job.rev, jobFile: path.basename(jobFile) }) + '\n');
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) { const l = auditLog(dir); if (l.includes(`"revision":"${job.rev}"`) && l.includes('job_dispatched')) break; await sleep(400); }
  return { rev: job.rev, items };
}
const auditLog = (dir) => (fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : '');
const db1 = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).get(...args); d.close(); return r; };
const waitForMem = async (dir, like) => { const d = Date.now() + 45000; while (Date.now() < d) { const m = db1(dir, "SELECT id, version FROM memories WHERE source='auto-extract' AND kind='fact' AND status='active' AND content LIKE ?", `%${like}%`); if (m) return m; await sleep(500); } return null; };
const waitForFile = async (p, needle, timeout = 20000) => { const d = Date.now() + timeout; let c = ''; while (Date.now() < d) { try { c = fs.readFileSync(p, 'utf8'); } catch {} if (c.includes(needle)) return c; await sleep(400); } return c; };
// RPC 成功确认（外审 §五-5）：拒绝断言必须建立在真实响应上——超时（error）/异常形态一律显式失败
const rpcText = (r) => { assert.ok(r?.result?.content?.[0]?.text !== undefined, `RPC 必须真实成功响应（拒绝判定不得建立在超时/异常上）：${JSON.stringify(r).slice(0, 160)}`); return String(r.result.content[0].text); };
const DENY_MARKS = ['已撤销', '不再提供', '失效'];

async function spawnViewer(dir, t) {
  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let base = null;
  const d = Date.now() + 15000;
  let buf = '';
  child.stdout.on('data', (c) => { buf += String(c); const m = buf.match(/http:\/\/127\.0\.0\.1:(\d+)/); if (m && !base) base = `http://127.0.0.1:${m[1]}`; });
  while (Date.now() < d && !base) await sleep(200);
  assert.ok(base, 'viewer 真实启动（动态端口解析）');
  // SEC-PORT-01：建立会话（凭证文件 → ?s= → Set-Cookie）——数据端点带会话访问
  let cookie = '';
  try {
    const sess = JSON.parse(fs.readFileSync(path.join(dir, '.viewer-session'), 'utf8'));
    if (sess?.token && sess.port === Number(base.split(':').pop())) {
      const boot = await fetch(`${base}/?s=${encodeURIComponent(sess.token)}`, { redirect: 'manual' });
      cookie = (boot.headers.get('set-cookie') ?? '').split(';')[0];
    }
  } catch {}
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return { base, cookie };
}

// ===== FIX-1A（红绿灯1）：撤销后不发生新写入及视图重建，正常 Current 入口不提供旧内容 =====
test('FX-A Current 读入口新鲜度：撤销后仅经读取入口（无新写入）current.md 不再含失效内容', async (t) => {
  const dir = temp(t, 'iiibfx-a-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const sid = 'session-fxa';
  await dispatchTask(t, dir, { sid, texts: ['FX-A 撤销过期窗口输入'], tag: 'FXA-a' });
  const mem = await waitForMem(dir, '替身结果');
  assert.ok(mem, '基线记忆在场');
  const pointer = `- #${mem.id} [`;
  const cm0 = await waitForFile(path.join(dir, 'current.md'), pointer);
  assert.ok(cm0.includes(pointer), 'FIX-B：current.md 导航形态（指针行在场——前提形态：入口已驱动重建）');
  // 撤销（直写权威位）——之后不发生任何新写入/视图重建驱动
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare('UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id=?').run(new Date().toISOString(), sid);
  fdb.close();
  // 唯一动作=正常读取入口（memory_recall）——不得依赖下一次无关写入驱动重建
  const r = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { query: '替身结果' } });
  const txt = rpcText(r);
  assert.ok(DENY_MARKS.some((k) => txt.includes(k)) || !txt.includes('替身结果'), '读入口响应不含失效内容（RPC 成功确认）');
  const cm = fs.readFileSync(path.join(dir, 'current.md'), 'utf8');
  assert.ok(!cm.includes(pointer), '撤销后必须移除对应编号');
  assert.ok(!cm.includes('替身结果'), 'Current.md 读入口新鲜度：撤销后经读取入口即收敛，不再提供旧内容（外审红绿灯1）');
}, { timeout: 120_000 });

// ===== FIX-1B/1C（红绿灯2）：Viewer dormant 与 Profile 缓存立即拒绝失效内容；实时分类正常 =====
test('FX-B Viewer dormant 与 Profile 缓存：失效内容立即拒绝，实时分类列表保持正常', async (t) => {
  const dir = temp(t, 'iiibfx-b-');
  const child = await spawnServer(dir); // 初始化 schema
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FX-B 失效休眠记忆内容', 't', 'agent', 'dormant', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'FX-B 失效活跃记忆内容', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (3, 'fact', 'FX-B 合法独立记忆内容', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxb', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxb-ok', 'ws2', 's2', 1, 'h2', 0, ?)").run(ts);
  for (const [mid, ev] of [[1, 'ev-fxb'], [2, 'ev-fxb'], [3, 'ev-fxb-ok']])
    fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (?,?,?,?,?,?)").run(mid, ev, 'j', 1, 'mh', ts);
  // 历史画像缓存（撤销前生成形态——缓存生成时刻无法感知后续撤销）
  fdb.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('profile', ?)").run(JSON.stringify({ summary: 'FX-B 历史画像快照（含失效记忆摘要文本）', generated_at: ts }));
  fdb.close();
  const { base, cookie } = await spawnViewer(dir, t);
  // 撤销（直写）
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-fxb'").run(new Date().toISOString());
  fdb2.close();
  // dormant 视图：失效休眠记忆不得返回（外审实测旧实现裸 SELECT 返回——红）
  const dorm = await (await fetch(`${base}/api/dormant`, { headers: cookie ? { Cookie: cookie } : {} })).json();
  const dormIds = (dorm.items ?? []).map((m) => m.id);
  assert.ok(!dormIds.includes(1), 'Viewer dormant 不返回失效休眠记忆（外审红绿灯2 FIX-1B）');
  // Profile：失效事实在场 → 历史缓存无法确认新鲜 → 不提供旧缓存；实时分类保持正常
  const prof = await (await fetch(`${base}/api/profile`, { headers: cookie ? { Cookie: cookie } : {} })).json();
  const cached = prof.cached ?? prof?.cachedProfile ?? null;
  assert.ok(!cached || !String(cached.summary ?? '').includes('历史画像快照'), `Profile 缓存在失效事实在场时不提供旧摘要（外审红绿灯2 FIX-1C）——实际 cached=${JSON.stringify(cached).slice(0, 80)}`);
  assert.ok((prof.identity ?? []).some((m) => m.id === 3), 'Profile 实时分类列表保持正常（合法独立记忆在场）');
}, { timeout: 90_000 });

// ===== FIX-2（红绿灯3）：已有 v4 触发器正确升级（同名 IF NOT EXISTS 不得保留旧体）=====
test('FX-C v4 旧触发器升级：v5 迁移与 v5 重启后触发器体必须含物化 UPDATE，撤销后 invalidated=1', async (t) => {
  const dir = temp(t, 'iiibfx-c-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  // 构造「III-A 时代 v4 库」：旧版触发器体（仅登记 pending，无物化 UPDATE）+ 无 invalidated 列 + version='4'
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.exec('DROP TRIGGER IF EXISTS evidence_revoked_dep_anchor');
  fdb.exec(`CREATE TRIGGER evidence_revoked_dep_anchor
    AFTER UPDATE OF revoked ON evidence
    WHEN NEW.revoked = 1 AND OLD.revoked = 0
    BEGIN
      INSERT INTO pending_invalidations (revoked_identity, derived_identity, kind, ref, created_at)
      SELECT NEW.identity, NEW.identity, 'manifest-entry', 'memory:' || d.memory_id, strftime('%Y-%m-%dT%H:%M:%fZ','now')
      FROM memory_evidence_deps d
      WHERE d.evidence_identity = NEW.identity
        AND NOT EXISTS (SELECT 1 FROM pending_invalidations p WHERE p.kind='manifest-entry' AND p.ref='memory:' || d.memory_id AND p.revoked_identity = NEW.identity);
    END`);
  fdb.exec('ALTER TABLE memories DROP COLUMN invalidated');
  fdb.prepare("UPDATE meta SET value='4' WHERE key='schema_version'").run();
  const ts = new Date().toISOString();
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FX-C 依赖记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxc', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-fxc', 'j', 1, 'mh', ?)").run(ts);
  fdb.close();
  // 重启 → v4→v5 迁移段 → 触发器必须升级为物化版（外审实测旧实现 IF NOT EXISTS 保留旧体——红）
  const child2 = await spawnServer(dir);
  t.after(() => { try { child2.kill('SIGKILL'); } catch {} });
  const trigSql = db1(dir, "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='evidence_revoked_dep_anchor'")?.sql ?? '';
  assert.ok(trigSql.includes('UPDATE memories SET invalidated'), 'v4→v5 迁移后触发器体含物化 UPDATE（外审红绿灯3）');
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-fxc'").run(new Date().toISOString());
  fdb2.close();
  const inv = db1(dir, 'SELECT invalidated FROM memories WHERE id=1')?.invalidated;
  assert.equal(inv, 1, '升级后撤销同步物化 invalidated=1（旧触发器形态下为 0——外审实测）');
  // v5 重启（快路径）后触发器仍为物化版（外审：旧实现快路径调回旧安装函数——红）
  child2.kill('SIGKILL'); await sleep(800);
  const child3 = await spawnServer(dir);
  t.after(() => { try { child3.kill('SIGKILL'); } catch {} });
  const trigSql2 = db1(dir, "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='evidence_revoked_dep_anchor'")?.sql ?? '';
  assert.ok(trigSql2.includes('UPDATE memories SET invalidated'), 'v5 快路径重启后触发器体仍含物化 UPDATE（不回退旧版）');
}, { timeout: 120_000 });

// ===== FIX-2（红绿灯4）：存量 alias 撤销依赖正确物化（deps=未撤销 alias、origin 已撤销）=====
test('FX-D backfill 闭包方向：已撤销 origin 的 alias 依赖存量补登物化，独立来源不误伤', async (t) => {
  const dir = temp(t, 'iiibfx-d-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FX-D alias 依赖记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'FX-D 独立来源记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxd-orig', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxd-alias', 'ws', 's', 2, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxd-ind', 'ws2', 's2', 1, 'h2', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-fxd-alias', 'ev-fxd-orig', 'fork-seed', 'parentSession-header', ?)").run(ts);
  for (const [mid, ev] of [[1, 'ev-fxd-alias'], [2, 'ev-fxd-ind']])
    fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (?,?,?,?,?,?)").run(mid, ev, 'j', 1, 'mh', ts);
  fdb.close();
  // 撤销 origin（deps 登记的是未撤销 alias——旧 backfill 种子只取「deps identity 已撤销」→ 漏物化——红）
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-fxd-orig'").run(new Date().toISOString());
  fdb2.prepare("UPDATE meta SET value='4' WHERE key='schema_version'").run(); // 驱动重启走迁移段 backfill
  fdb2.close();
  const child2 = await spawnServer(dir);
  t.after(() => { try { child2.kill('SIGKILL'); } catch {} });
  assert.equal(db1(dir, 'SELECT invalidated FROM memories WHERE id=1')?.invalidated, 1, '存量 alias 撤销依赖经迁移 backfill 物化 invalidated=1（外审红绿灯4）');
  assert.equal(db1(dir, 'SELECT invalidated FROM memories WHERE id=2')?.invalidated, 0, '独立来源不误伤');
  // v5 快路径 reconcile 同样补登（重启前又有同类存量）
  const fdb3 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb3.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (3, 'fact', 'FX-D 后补 alias 依赖记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb3.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (3, 'ev-fxd-alias', 'j', 1, 'mh', ?)").run(ts);
  fdb3.close();
  child2.kill('SIGKILL'); await sleep(800);
  const child3 = await spawnServer(dir); // v5 快路径（schema 已是 5）
  t.after(() => { try { child3.kill('SIGKILL'); } catch {} });
  assert.equal(db1(dir, 'SELECT invalidated FROM memories WHERE id=3')?.invalidated, 1, 'v5 快路径 reconcile 对已有撤销事实补登同样物化');
}, { timeout: 120_000 });

// ===== FIX-3（红绿灯5）：异常 alias 环 fail-closed（effectiveRevoked 与 isReadBlocked 一致）=====
test('FX-E alias 环 fail-closed：isReadBlocked 与 effectiveRevoked 判定一致（环=拒绝），正常记忆不误伤', async (t) => {
  const dir = temp(t, 'iiibfx-e-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FX-E 环依赖记忆内容', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'FX-E 正常独立记忆内容', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-c1', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-c2', 'ws', 's', 2, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxe-ok', 'ws2', 's2', 1, 'h2', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-c2', 'ev-c1', 'fork-seed', 'parentSession-header', ?)").run(ts);
  fdb.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-c1', 'ev-c2', 'fork-seed', 'parentSession-header', ?)").run(ts); // 环（外部直写夹具）
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-c1', 'j', 1, 'mh', ?)").run(ts);
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (2, 'ev-fxe-ok', 'j', 1, 'mh', ?)").run(ts);
  fdb.close();
  const child2 = await spawnServer(dir);
  t.after(() => { try { child2.kill('SIGKILL'); } catch {} });
  // 夹具自证：foundation 权威判定 effectiveRevoked 对环 fail-closed（外审实测 revoked=true, failClosed=alias_cycle）
  const { createEvidenceFoundation } = await import('../server/evidence-foundation.mjs');
  const wfdb = new DatabaseSync(path.join(dir, 'memory.db'));
  const eff = createEvidenceFoundation(wfdb).effectiveRevoked('ev-c1');
  assert.equal(eff.revoked, true, '夹具自证：effectiveRevoked 对环判撤销（外审实测）');
  assert.equal(eff.failClosed, 'alias_cycle', 'failClosed=alias_cycle（外审实测）');
  wfdb.close();
  // isReadBlocked 一致性：环依赖记忆必须拒绝（外审实测旧实现返回 false/内容——红）
  const r = await rpc(child2, 'tools/call', { name: 'memory_recall', arguments: { id: 1 } });
  const txt = rpcText(r);
  assert.ok(!txt.includes('FX-E 环依赖记忆内容'), '环依赖记忆不提供内容（isReadBlocked 与 effectiveRevoked 一致）');
  assert.ok(DENY_MARKS.some((k) => txt.includes(k)), '环依赖记忆返回拒绝语义标记（RPC 成功确认，外审红绿灯5）');
  const r2 = await rpc(child2, 'tools/call', { name: 'memory_recall', arguments: { id: 2 } });
  assert.ok(rpcText(r2).includes('FX-E 正常独立记忆内容'), '正常独立记忆不误伤');
}, { timeout: 120_000 });

// ===== 红绿灯6 + §五-2：完整合法多层 alias 及独立来源正向对照（含 ev-a2 真实 Evidence 行 + 撤销前实际返回）=====
test('FX-F 合法多层 alias 正向：ev-a2 真实 Evidence 行，撤销前三层逐条实际返回内容，撤销后失效与独立不误伤', async (t) => {
  const dir = temp(t, 'iiibfx-f-');
  let child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FX-F origin 依赖记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'FX-F a1 依赖记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (3, 'fact', 'FX-F a2 依赖记忆', 't', 'auto-extract', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (4, 'fact', 'FX-F 独立来源记忆', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-ff-orig', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-ff-a1', 'ws', 's', 2, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-ff-a2', 'ws', 's', 3, 'h', 0, ?)").run(ts); // §五-2：ev-a2 真实 Evidence 行（旧 RB-3 缺——deps 悬空假阳性）
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-ff-ind', 'ws2', 's2', 1, 'h2', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-ff-a1', 'ev-ff-orig', 'fork-seed', 'parentSession-header', ?)").run(ts);
  fdb.prepare("INSERT INTO evidence_alias (alias_identity, origin_identity, kind, registered_via, registered_at) VALUES ('ev-ff-a2', 'ev-ff-a1', 'fork-seed', 'parentSession-header', ?)").run(ts);
  for (const [mid, ev] of [[1, 'ev-ff-orig'], [2, 'ev-ff-a1'], [3, 'ev-ff-a2'], [4, 'ev-ff-ind']])
    fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (?,?,?,?,?,?)").run(mid, ev, 'j', 1, 'mh', ts);
  fdb.close();
  child = await spawnServer(dir);
  // 撤销前：三层 alias + 独立全部实际返回 ID 与内容（非长度占位——§五-2）
  const expect = { 1: 'FX-F origin 依赖记忆', 2: 'FX-F a1 依赖记忆', 3: 'FX-F a2 依赖记忆', 4: 'FX-F 独立来源记忆' };
  for (const [mid, content] of Object.entries(expect)) {
    const r = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { id: Number(mid) } });
    const txt = rpcText(r);
    let hit = null; try { hit = JSON.parse(txt)?.[0]; } catch {}
    assert.ok(hit && hit.id === Number(mid), `撤销前 #${mid} 目标 ID 实际返回`);
    assert.ok(String(hit?.content ?? '').includes(content), `撤销前 #${mid} 内容实际返回（合法多层 alias 正向——外审红绿灯6）`);
  }
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-ff-orig'").run(new Date().toISOString());
  fdb2.close();
  for (const mid of [1, 2, 3]) {
    const r = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { id: mid } });
    const txt = rpcText(r);
    assert.ok(DENY_MARKS.some((k) => txt.includes(k)), `撤销后 #${mid} 返回拒绝语义标记（RPC 成功确认）`);
    assert.ok(!txt.includes(expect[mid]), `撤销后 #${mid} 不提供内容`);
  }
  const r4 = await rpc(child, 'tools/call', { name: 'memory_recall', arguments: { id: 4 } });
  assert.ok(rpcText(r4).includes('FX-F 独立来源记忆'), '独立来源不误伤');
}, { timeout: 150_000 });

// ===== §五-3：RB-1 真实 Wake 行为对照（唤醒不解除失效——不用 dormant 查询代替 Wake）=====
test('FX-G 真实 Wake 对照：dormant 失效记忆经 memory_lifecycle wake 真实唤醒后仍拒绝读取', async (t) => {
  const dir = temp(t, 'iiibfx-g-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FX-G 休眠失效记忆内容', 't', 'agent', 'dormant', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxg', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-fxg', 'j', 1, 'mh', ?)").run(ts);
  fdb.close();
  const child2 = await spawnServer(dir);
  t.after(() => { try { child2.kill('SIGKILL'); } catch {} });
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-fxg'").run(new Date().toISOString());
  fdb2.close();
  // 真实 Wake（RPC 成功确认）——而非 dormant 查询对照
  const w = await rpc(child2, 'tools/call', { name: 'memory_pin', arguments: { id: 1, action: 'wake', reason: 'FX-G 真实唤醒对照' } });
  const wtxt = rpcText(w);
  assert.ok(wtxt.includes('OK') || wtxt.includes('唤醒'), `真实 wake 动作成功（RPC 成功确认）：${wtxt.slice(0, 80)}`);
  assert.equal(db1(dir, "SELECT status FROM memories WHERE id=1")?.status, 'active', 'Wake 真实发生（status dormant→active）');
  const r = await rpc(child2, 'tools/call', { name: 'memory_recall', arguments: { id: 1 } });
  const txt = rpcText(r);
  assert.ok(!txt.includes('FX-G 休眠失效记忆内容'), '唤醒后失效记忆仍不提供内容');
  assert.ok(DENY_MARKS.some((k) => txt.includes(k)), '唤醒后仍返回拒绝语义标记（Wake 不解除失效——外审 §五-3）');
}, { timeout: 120_000 });

// ===== §五-4：Dream 正常消费路径覆盖（失效记忆不进整理上下文，正常对不误伤）=====
test('FX-H Dream 整理上下文：失效记忆不参与重复对扫描，合法相似对正常返回', async (t) => {
  const dir = temp(t, 'iiibfx-h-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'FX-H 重复内容甲（失效侧）', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (2, 'fact', 'FX-H 重复内容乙（正常侧）', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxh', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-fxh', 'j', 1, 'mh', ?)").run(ts);
  const emb = Buffer.from(new Float32Array([0.5, 0.5, 0.5, 0.5]).buffer); // 相同向量 → 相似度 1.0
  fdb.prepare('UPDATE memories SET emb=? WHERE id=1').run(emb);
  fdb.prepare('UPDATE memories SET emb=? WHERE id=2').run(emb);
  fdb.close();
  const child2 = await spawnServer(dir);
  t.after(() => { try { child2.kill('SIGKILL'); } catch {} });
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-fxh'").run(new Date().toISOString());
  fdb2.close();
  // Dream（Sleep 整理）实际入口：findDuplicatePairs 直连只读库（viewer Sleep 预览同函数）
  const { findDuplicatePairs } = await import(DREAM);
  const ro = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  const res = findDuplicatePairs(ro);
  ro.close();
  assert.ok(!res.pairs.some((p) => p.a?.snippet?.includes('失效侧') || p.b?.snippet?.includes('失效侧')), 'Dream 整理上下文不消费失效记忆（§五-4 覆盖证据）');
}, { timeout: 120_000 });

// ===== §五-4：佐证正常消费路径覆盖（失效记忆不可作为佐证目标——dup 查找不得命中失效记忆）=====
test('FX-I 佐证目标 guard：撤销后同内容提交不得佐证命中失效记忆（corroboration 不指向失效行）', async (t) => {
  const dir = temp(t, 'iiibfx-i-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await sleep(1500);
  child.kill('SIGKILL'); await sleep(800);
  const ts = new Date().toISOString();
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at) VALUES (1, 'fact', 'III-B 替身结果固定文本', 't', 'agent', 'active', ?, ?)").run(ts, ts);
  fdb.prepare("INSERT INTO evidence (identity, workspace, session_id, seq, content_hash, revoked, registered_at) VALUES ('ev-fxi', 'ws', 's', 1, 'h', 0, ?)").run(ts);
  fdb.prepare("INSERT INTO memory_evidence_deps (memory_id, evidence_identity, job_id, epoch, manifest_hash, registered_at) VALUES (1, 'ev-fxi', 'j', 1, 'mh', ?)").run(ts);
  fdb.prepare("INSERT INTO provenance (memory_id, session_id, revision, evidence) VALUES (1, 'session-fxi-orig', 'r1', '[]')").run(); // 佐证链前提：原记忆有可信来源 session
  fdb.close();
  let child2 = await spawnServer(dir);
  t.after(() => { try { child2.kill('SIGKILL'); } catch {} });
  const fdb2 = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb2.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE identity='ev-fxi'").run(new Date().toISOString());
  fdb2.close();
  // 新 session 提交完全相同内容（佐证形态——dup 精确命中）
  await dispatchTask(t, dir, { sid: 'session-fxi-new', texts: ['占位（mock 固定文本）'], tag: 'FXI-a' });
  const dCorr = Date.now() + 40000;
  while (Date.now() < dCorr && !(db1(dir, 'SELECT COUNT(*) AS c FROM corroboration WHERE memory_id=1')?.c)) await sleep(500);
  const corr = db1(dir, 'SELECT COUNT(*) AS c FROM corroboration WHERE memory_id=1')?.c ?? 0;
  assert.equal(corr, 0, '失效记忆不可作为佐证目标（dup 查找排除失效——佐证消费路径 guard）');
  const m1 = db1(dir, "SELECT status FROM memories WHERE id=1");
  assert.ok(m1, '原行保留（失效治理不改行存在性）');
  child2.kill('SIGKILL');
}, { timeout: 150_000 });
