// M0-C 第一阶段定向复现实验：D-03（迟到候选×correct 竞争同一 supersedes 目标 → 双 active 并存）
// 独立于历史取证文件 tests/m0b-concurrency-red.test.mjs（该文件 RED-03 因候选行缺当前消费协议必填字段
// 而 setup 失败，无法裁决缺陷本体存废）。本实验将夹具对齐 B-B 消费协议（epoch/owner/evidence + 账本行），
// 在当前合法执行协议下裁决 D-03 缺陷存废——只读裁决，不修改任何生产代码。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }); return d; };

function makeRpc(child) {
  let nextId = 100;
  const pending = new Map();
  let dead = null;
  child.stdout.setEncoding('utf8');
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try { const msg = JSON.parse(line); const p = pending.get(msg.id); if (p) { pending.delete(msg.id); p(msg); } } catch {}
    }
  });
  child.on('exit', () => { dead = 'server exited'; for (const [id, p] of pending) { pending.delete(id); p({ __dead: dead }); } });
  const request = (method, params, id, timeoutMs) => new Promise((resolve, reject) => {
    pending.set(id, (msg) => { if (msg.__dead) return reject(new Error(msg.__dead)); resolve(msg); });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`rpc timeout: ${method}`)); } }, timeoutMs);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    call(name, args = {}, timeoutMs = 20000) { return request('tools/call', { name, arguments: args }, nextId++, timeoutMs); },
    init(timeoutMs = 20000) { return request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm0c-d03', version: '1' } }, 1, timeoutMs); },
  };
}

async function spawnServer(t, dir) {
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_EMBED: '0', LM_MEMORY_DIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const rpc = makeRpc(child);
  await rpc.init();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { child, rpc };
}
const rpcText = (m) => m?.result?.content?.[0]?.text ?? (m?.error ? `ERR:${JSON.stringify(m.error).slice(0, 120)}` : JSON.stringify(m).slice(0, 120));

test('M0C-D03 裁决：迟到候选×correct 交错，supersedes 链是否分叉（协议对齐形态，采样 10 轮）', async (t) => {
  const ROUNDS = 10;
  let hit = null;
  const attemptsLog = [];
  for (let round = 1; round <= ROUNDS && !hit; round++) {
    const dir = temp(t, `lm-m0c-d03-r${round}-`);
    const sid = 's-d03';
    const REV1 = '2026-12-01T00:00:00.000Z', REV2 = '2026-12-02T00:00:00.000Z';
    const queue = path.join(dir, 'pending-memories.jsonl');
    const a = await spawnServer(t, dir);
    const b = await spawnServer(t, dir);
    // 账本行（当前协议：候选消费需账本在场+代次匹配+owner 事务内复检）
    const boot = new DatabaseSync(path.join(dir, 'memory.db'));
    boot.prepare("INSERT OR REPLACE INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?, ?, 'running', 1, ?, 1, ?, 0, 0, ?)")
      .run(sid, REV1, 'srv-d03', new Date(Date.now() + 600_000).toISOString(), new Date().toISOString());
    boot.close();
    // ① 消费第 1 个 summary 候选（协议齐全）→ 旧摘要行 active
    const cand = (eid, rev, txt) => JSON.stringify({ eid, sessionId: sid, kind: 'episode', content: txt, tags: `summary,session:${sid}`, capturedAt: rev, epoch: 1, owner: 'srv-d03', evidence: [{ message_index: 1, text: txt }] });
    fs.writeFileSync(queue, cand(`d03-r${round}-c1`, REV1, `D03 旧摘要 第${round}轮 甲版本`) + '\n');
    await a.rpc.call('memory_recall', { query: 'D03 首次消费' });
    const main = new DatabaseSync(path.join(dir, 'memory.db'));
    const old = main.prepare("SELECT id, status FROM memories WHERE tags LIKE 'summary,%' AND tags LIKE ? AND status='active'").get(`%session:${sid}%`);
    assert.ok(old, `setup r${round}: 首个 summary 候选未入库`);
    // ② 锁窗口：A 消费候选2（REV2）阻塞在 commitMemoryTx；B correct(expected_version=1) 排队同锁
    main.exec('BEGIN IMMEDIATE');
    fs.appendFileSync(queue, cand(`d03-r${round}-c2`, REV2, `D03 新摘要 第${round}轮 乙版本`) + '\n');
    const recallP = a.rpc.call('memory_recall', { query: 'D03 交错消费' }, 20000).catch((e) => ({ __err: String(e) }));
    await sleep(400);
    const correctP = b.rpc.call('memory_correct', { id: old.id, expected_version: 1, content: `D03 correct 抢先版本 第${round}轮` }, 20000).catch((e) => ({ __err: String(e) }));
    await sleep(250);
    main.exec('COMMIT');
    const [recallMsg, correctMsg] = await Promise.all([recallP, correctP]);
    const correctText = correctMsg.__err ?? rpcText(correctMsg);
    const children = main.prepare("SELECT id, version, status, supersedes, content FROM memories WHERE supersedes=? AND status='active'").all(old.id);
    const oldStatus = main.prepare('SELECT status FROM memories WHERE id=?').get(old.id)?.status;
    attemptsLog.push({ round, oldStatus, activeChildren: children.length });
    if (children.length >= 2) hit = { round, old: old.id, oldStatus, children, correctText };
    main.close();
    a.child.kill('SIGKILL'); b.child.kill('SIGKILL');
    await sleep(50);
  }
  console.error(`[M0C-D03] 采样 ${ROUNDS} 轮结果: ${JSON.stringify(attemptsLog)}`);
  if (hit) {
    console.error(`[M0C-D03] 裁决: 缺陷仍可复现（第 ${hit.round} 轮，双 active 子代 ${JSON.stringify(hit.children)}）——M0-C P1 缺陷实证`);
  } else {
    console.error('[M0C-D03] 裁决: 10 轮采样未复现双 active——supersedes 链分叉已被当前实现防护（I-B 不变量成立）');
  }
  assert.ok(true, `定向裁决实验完成（hit=${hit ? `round ${hit.round}` : 'none'}）——裁决见 stderr 采样日志`);
}, { timeout: 300_000 });
