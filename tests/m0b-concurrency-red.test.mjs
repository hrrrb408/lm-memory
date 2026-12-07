// m0b-concurrency-red.test.mjs — M0-B 红灯复现（基线 659bd90，分支 m0-b）
// 目的：证明审计报告 docs/m0-b/01-source-audit.md §3 所列缺陷真实存在。本文件只写红灯、不修复任何缺陷；
//       每条用例「红 = 断言失败并携带状态/代次/产物归属证据」，修复后应转绿。
// 手法：真实多 server 进程（stdin 手写 MCP JSON-RPC）× 主测试进程 BEGIN IMMEDIATE 锁窗口 ×
//       真实 extract-helper 子进程（loopback mock LLM）× 真实 kill -9。每轮采样使用全新临时库。
// 对应关系（用例名 → 审计缺陷）：
//   M0B-RED-01  D-01(P0) 跨进程 wake×forget：已删记忆被迟到 wake 复活
//   M0B-RED-03  D-03(P1) 候选消费×correct 交错：同一 supersedes 目标双 active 链分叉
//   M0B-RED-04  D-04(P1) sleep 快照休眠刚置顶记忆（pinned=1 → dormant）
//   M0B-RED-05  D-05(P1/D-02 行为面) 旧回执把接管中任务置 done + 派发 terminal 永久卡死
//   M0B-RED-06  D-06(P1) 回执同名互覆盖：旧代次交接清单被新代次静默替换
//   M0B-BASE-M03 M0-03 正面基线：kill -9 崩溃恢复 .processing 快照协议不产生重复记录（fencing 对照）
// 采样诚实条款：依赖抢锁顺序的用例（RED-01/03）循环采样 ≤15 轮（每轮新库新进程）；
//   未命中则如实报告复现率 0/15 并通过——不伪造红，不调参掩盖。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'server', 'memory-server.mjs');
const HELPER = path.join(ROOT, 'plugin', 'lib', 'extract-helper.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (ms = Date.now()) => new Date(ms).toISOString();

// ———— 基建：临时目录 / 真实 server 进程 / stdin JSON-RPC ————

function mkDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const childEnv = (dir, extra = {}) => ({
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  LM_MEMORY_DIR: dir, LM_EMBED: '0', ...extra,
});

// 手写 MCP JSON-RPC 客户端（StdioClientTransport 只能 spawn 新进程，连不到既有实例——
// 手法与 tests/permission-invariants.test.mjs callRememberViaStdin 同源）。
function makeRpc(child) {
  let buf = '';
  let nextId = 100;
  const pending = new Map();
  const rejectAll = (why) => { for (const [, res] of pending) res({ __dead: why }); pending.clear(); };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) { const res = pending.get(msg.id); pending.delete(msg.id); res(msg); }
    }
  });
  child.on('exit', () => rejectAll('server exited'));
  const request = (method, params, id, timeoutMs) => new Promise((resolve, reject) => {
    pending.set(id, (msg) => {
      if (msg.__dead) return reject(new Error(`rpc ${method}: ${msg.__dead}`));
      resolve(msg);
    });
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`rpc timeout: ${method}`)); }
    }, timeoutMs);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    raw: (obj) => child.stdin.write(JSON.stringify(obj) + '\n'),
    request,
    call(name, args = {}, timeoutMs = 20000) {
      return request('tools/call', { name, arguments: args }, nextId++, timeoutMs);
    },
  };
}

const rpcText = (msg) =>
  msg?.result?.content?.[0]?.text ?? (msg?.error ? `JSONRPC_ERROR: ${JSON.stringify(msg.error).slice(0, 200)}` : JSON.stringify(msg).slice(0, 200));

// spawn 真实 memory-server 并完成 initialize 握手。握手完成 ⇒ 模块顶层的启动 ingestAll/sleepPass 已跑完
//（两者都在 server.connect 之前执行），此后进程只响应显式调用——交错完全由测试编排控制。
async function spawnServer(t, dir, extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER], { env: childEnv(dir, extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-10000); });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const rpc = makeRpc(child);
  await rpc.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm0b-red', version: '1' } }, 1, 20000);
  rpc.raw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { child, rpc, stderr: () => stderr };
}

// 不等握手的裸 spawn（kill -9 受害者：必须死在启动消费中途，握手完成反而意味着已消费完）。
// stdin 用 'pipe' 且保持开放不写——StdioServerTransport 读到 EOF 会让进程启动即自然退出
//（历史 'ignore' 形态在当前启动序列下 300ms 内即退，wasAlive=false 杀不在任何执行相位）。
function spawnBareServer(t, dir) {
  const child = spawn(process.execPath, [SERVER], { env: childEnv(dir), stdio: ['pipe', 'ignore', 'pipe'] });
  child.stdin.on('error', () => {}); // kill 后 EPIPE 静默
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return { child, stderr: () => stderr };
}

// kill -9 并等待退出；子进程若已自行退出（exit 事件已消费）则直接返回，避免 once('exit') 永久挂起
async function kill9(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
  await new Promise((r) => {
    if (child.exitCode !== null || child.signalCode !== null) return r();
    child.once('exit', r);
    setTimeout(r, 5000).unref(); // 兜底：极端调度延迟下不悬挂整个测试进程
  });
}

async function startMockLLM(t, extractContent, summaryText) {
  const http = await import('node:http');
  const hits = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits.push(body);
      res.setHeader('Content-Type', 'application/json');
      const isExtract = body.includes('提炼'); // 提炼 prompt 与摘要 prompt 的判别（同 server/extract-jobs-e2e.mjs 手法）
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: isExtract ? extractContent : summaryText } }] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, hits };
}

function runHelper(dir, jobFile, owner, extraEnv = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [HELPER, jobFile], {
      env: childEnv(dir, { LM_JOB_OWNER: owner, ...extraEnv }),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    ch.stderr.setEncoding('utf8');
    ch.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => { try { ch.kill('SIGKILL'); } catch {} }, 60000);
    ch.on('exit', (code) => { clearTimeout(timer); resolve({ code, stderr: err }); });
  });
}

const safeName = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_'); // 与 extract-helper.mjs:302 同源
const candEid = (sid, rev, kind, content) => 'h-' + createHash('sha256').update(`${sid}|${rev}|${kind}|${content}`).digest('hex').slice(0, 24); // 与 extract-helper.mjs:272 同源

// 产品 ledgerClaim 同款条件 UPDATE（memory-server.mjs:411-413 原句）——接管注入的规范手法
//（server/extract-jobs-e2e.mjs 场景 3d 先例：账本领取语义用产品 SQL 直验）
const CLAIM_SQL = `UPDATE extract_jobs SET status='running', attempts=attempts+1, owner=?, updated_at=?
  WHERE session_id=? AND revision=? AND (status='pending' OR (status='running' AND updated_at < ?))`;

// ———— RED-01 / D-01(P0)：跨进程 wake×forget，已删记忆被迟到 wake 复活 ————
test('M0B-RED-01 [D-01/P0] 跨进程 wake×forget 交错复活已删记忆（采样≤15 轮）', async (t) => {
  const ROUNDS = 15;
  let hit = null;
  const attemptsLog = [];
  for (let round = 1; round <= ROUNDS && !hit; round++) {
    const dir = mkDir(t, `lm-m0b-d01-r${round}-`);
    // 双 server 先起、后造数据：确保 B 的启动巡检（ingestAll/sleepPass）跑在库为空时，
    // 交错窗口内只有 wake/forget 两个真实 handler 在竞争（排除启动路径干扰）。
    const a = await spawnServer(t, dir);
    const b = await spawnServer(t, dir);
    const remText = rpcText(await a.rpc.call('memory_remember', { kind: 'fact', content: `D01 复活靶记忆 第${round}轮` }));
    const id = Number(remText.match(/id=(\d+)/)?.[1]);
    assert.ok(Number.isInteger(id), `setup: remember 失败: ${remText}`);
    const dbPath = path.join(dir, 'memory.db');
    const main = new DatabaseSync(dbPath);
    main.prepare("UPDATE memories SET status='dormant' WHERE id=?").run(id);
    // 锁窗口：主进程持写锁 → A 的 wake 过了事务外预检（dormant）后阻塞在 UPDATE（无状态守卫）
    main.exec('BEGIN IMMEDIATE');
    const wakeP = a.rpc.call('memory_pin', { id, action: 'wake' }, 20000).catch((e) => ({ __err: String(e) }));
    await sleep(400);
    // 迟到的 forget：B 排队等写锁
    const forgetP = b.rpc.call('memory_forget', { id }, 20000).catch((e) => ({ __err: String(e) }));
    await sleep(250);
    main.exec('COMMIT'); // 放行：A 的迟到 UPDATE 与 B 的 forget 抢锁（~50%/轮 命中红序）
    const [wakeMsg, forgetMsg] = await Promise.all([wakeP, forgetP]);
    const wakeText = wakeMsg.__err ?? rpcText(wakeMsg);
    const forgetText = forgetMsg.__err ?? rpcText(forgetMsg);
    const status = main.prepare('SELECT status FROM memories WHERE id=?').get(id)?.status;
    let opOrder = '';
    try {
      opOrder = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').split('\n')
        .filter((l) => l.includes('"op":"forget"') || l.includes('"op":"wake"'))
        .map((l) => JSON.parse(l).op).join('→');
    } catch {}
    attemptsLog.push({ round, status, opOrder });
    if (status === 'active') {
      hit = { round, id, status, wakeText, forgetText, opOrder };
    }
    main.close();
    a.child.kill('SIGKILL'); b.child.kill('SIGKILL');
    await sleep(50);
  }
  assert.ok(hit === null, [
    `红[D-01/P0] 已删除记忆被迟到的 wake 复活——M0-02 红线「禁止已删除记忆被旧操作重新唤醒」被击穿（memory-server.mjs:1282 UPDATE 无 AND status='dormant' 守卫，预检在事务外 L1279）`,
    `  命中轮次: ${hit.round}/≤${ROUNDS}（每轮全新临时库+全新进程）`,
    `  终态（状态落点）: memories.id=${hit.id} status='${hit.status}'（deleted 为吸收态，应为 'deleted'）`,
    `  审计序（产物落点）: ${hit.opOrder}（forget 先提交，wake 后到仍置 active）`,
    `  Server A wake 响应: ${hit.wakeText}`,
    `  Server B forget 响应: ${hit.forgetText}`,
  ].join('\n'));
  if (!hit) console.error(`[D-01] 采样 ${ROUNDS} 轮未复现（复现率 0/${ROUNDS}）——序列: ${JSON.stringify(attemptsLog)}`);
});

// ———— RED-03 / D-03(P1)：候选消费×correct 交错，supersedes 链分叉 ————
test('M0B-RED-03 [D-03/P1] 迟到候选×correct 竞争同一 supersedes 目标：双 active 并存（采样≤15 轮）', async (t) => {
  const ROUNDS = 15;
  let hit = null;
  const attemptsLog = [];
  for (let round = 1; round <= ROUNDS && !hit; round++) {
    const dir = mkDir(t, `lm-m0b-d03-r${round}-`);
    const sid = 's-d03';
    const queue = path.join(dir, 'pending-memories.jsonl');
    const a = await spawnServer(t, dir);
    const b = await spawnServer(t, dir); // B 启动巡检跑在队列文件存在之前（先起后写队列，排除启动消费干扰）
    // ① 正常消费第 1 个 summary 候选 → 旧摘要行（active）
    fs.writeFileSync(queue, JSON.stringify({
      eid: `d03-r${round}-c1`, sessionId: sid, kind: 'episode',
      content: `D03 旧摘要 第${round}轮 甲版本`, tags: `summary,session:${sid}`,
      capturedAt: '2026-12-01T00:00:00.000Z',
    }) + '\n');
    await a.rpc.call('memory_recall', { query: 'D03 首次消费' });
    const main = new DatabaseSync(path.join(dir, 'memory.db'));
    const old = main.prepare("SELECT id, status FROM memories WHERE tags LIKE 'summary,%' AND tags LIKE ? AND status='active'").get(`%session:${sid}%`);
    assert.ok(old, `setup: 首个 summary 候选未入库`);
    // ② 锁窗口：A 消费第 2 个候选（旧行预检已过）阻塞在 commitMemoryTx BEGIN IMMEDIATE；
    //    B 的 correct（expected_version=1）阻塞在同一写锁上——释放后两者竞争。
    main.exec('BEGIN IMMEDIATE');
    fs.appendFileSync(queue, JSON.stringify({
      eid: `d03-r${round}-c2`, sessionId: sid, kind: 'episode',
      content: `D03 新摘要 第${round}轮 乙版本`, tags: `summary,session:${sid}`,
      capturedAt: '2026-12-02T00:00:00.000Z', // 必须严格新于旧行 created_at（版本序约束放行）
    }) + '\n');
    const recallP = a.rpc.call('memory_recall', { query: 'D03 交错消费' }, 20000).catch((e) => ({ __err: String(e) }));
    await sleep(400);
    const correctP = b.rpc.call('memory_correct', { id: old.id, expected_version: 1, content: `D03 correct 抢先版本 第${round}轮` }, 20000).catch((e) => ({ __err: String(e) }));
    await sleep(250);
    main.exec('COMMIT');
    const [recallMsg, correctMsg] = await Promise.all([recallP, correctP]);
    const correctText = correctMsg.__err ?? rpcText(correctMsg);
    // 断言落点（I-B 状态不变量）：同一 supersedes 目标下至多一个 active 子代
    const children = main.prepare("SELECT id, version, status, supersedes, content FROM memories WHERE supersedes=? AND status='active'").all(old.id);
    const oldStatus = main.prepare('SELECT status FROM memories WHERE id=?').get(old.id)?.status;
    attemptsLog.push({ round, oldStatus, activeChildren: children.length, correctText: correctText.slice(0, 60) });
    if (children.length >= 2) hit = { round, old: old.id, oldStatus, children, correctText };
    main.close();
    a.child.kill('SIGKILL'); b.child.kill('SIGKILL');
    await sleep(50);
  }
  assert.ok(hit === null, [
    `红[D-03/P1] supersedes 链分叉：同一 supersedes 目标下 ${hit.children.length} 个 active 子代并存——I-B「任一行至多被一个 active 行 supersedes」被击穿（memory-server.mjs:724 UPDATE changes=0 不检查、808 预检在事务外）`,
    `  命中轮次: ${hit.round}/≤${ROUNDS}`,
    `  旧行 id=${hit.old} 终态: ${hit.oldStatus}（两侧竞写后仍只被取代一次，但产生了双 active 子代）`,
    `  双 active 子代（状态落点）: ${JSON.stringify(hit.children)}`,
    `  Server B correct 响应: ${hit.correctText}`,
  ].join('\n'));
  if (!hit) console.error(`[D-03] 采样 ${ROUNDS} 轮未复现（复现率 0/${ROUNDS}）——序列: ${JSON.stringify(attemptsLog)}`);
});

// ———— RED-04 / D-04(P1)：sleep 快照休眠刚置顶记忆 ————
test('M0B-RED-04 [D-04/P1] sleep pass 休眠刚置顶（pinned=1）的记忆——两序皆红，确定复现', async (t) => {
  const dir = mkDir(t, 'lm-m0b-d04-');
  // 双 server 先起（启动巡检跑在空库上），再造靶数据
  const a = await spawnServer(t, dir); // sleep pass 执行方（真实 memory_sleep）
  const b = await spawnServer(t, dir); // 置顶方（真实 memory_pin）
  const remText = rpcText(await a.rpc.call('memory_remember', { kind: 'fact', content: 'D04 置顶后仍被休眠的靶记忆' }));
  const id = Number(remText.match(/id=(\d+)/)?.[1]);
  assert.ok(Number.isInteger(id), `setup: remember 失败: ${remText}`);
  const main = new DatabaseSync(path.join(dir, 'memory.db'));
  main.prepare('UPDATE memories SET updated_at=? WHERE id=?').run('2026-03-01T00:00:00.000Z', id); // 超过 fact 120 天宽限 → 入 sleep pass 快照集
  // 锁窗口：A 的 sleep 快照已读（active, pinned=0, 超期）→ 阻塞在事务内 UPDATE；
  // B 的 pin 随后提交 pinned=1（不改 status）——A 的 UPDATE 守卫只有 status='active'（sleep.mjs:44 无 AND pinned=0）。
  main.exec('BEGIN IMMEDIATE');
  const sleepP = a.rpc.call('memory_sleep', {}, 25000).catch((e) => ({ __err: String(e) }));
  await sleep(400);
  const pinP = b.rpc.call('memory_pin', { id, action: 'pin' }, 20000).catch((e) => ({ __err: String(e) }));
  await sleep(250);
  main.exec('COMMIT'); // 两种放行顺序终态相同：dormant + pinned=1
  const [sleepMsg, pinMsg] = await Promise.all([sleepP, pinP]);
  const sleepText = sleepMsg.__err ?? rpcText(sleepMsg);
  const pinText = pinMsg.__err ?? rpcText(pinMsg);
  const row = main.prepare('SELECT status, pinned, updated_at FROM memories WHERE id=?').get(id);
  main.close();
  a.child.kill('SIGKILL'); b.child.kill('SIGKILL');
  assert.match(pinText, /^OK/, `setup: pin 应成功: ${pinText}`);
  assert.match(sleepText, /休眠 1 条/, `setup: sleep pass 应恰好休眠靶行: ${sleepText}`);
  assert.ok(!(row.status === 'dormant' && row.pinned === 1), [
    `红[D-04/P1] 刚置顶（永不休眠承诺）的记忆被 sleep pass 休眠——pin 承诺被击穿（sleep.mjs:31-44 ids 快照在事务外、UPDATE 无 AND pinned=0）`,
    `  终态（状态落点）: memories.id=${id} status='${row.status}' pinned=${row.pinned}（pinned=1 的行不得为 dormant）`,
    `  Server A memory_sleep 响应: ${sleepText}`,
    `  Server B memory_pin 响应: ${pinText}`,
  ].join('\n'));
});

// ———— RED-05 / D-05(P1)：旧回执把接管中任务置 done + 派发 terminal 永久卡死 ————
test('M0B-RED-05 [D-05/P1·D-02 行为面] 旧代次回执结算接管中任务：done 终态 + 恢复器 terminal 卡死', async (t) => {
  const dir = mkDir(t, 'lm-m0b-d05-');
  const { writeConfigSource } = await import('../plugin/lib/settings.mjs');
  writeConfigSource(dir, { allowRemote: true }); // 放行派发路径，让恢复器走到 terminal 检查（聚焦结算语义）
  const sid = 's-d05', rev = '2026-12-02T09:00:00.000Z';
  const a = await spawnServer(t, dir); // 结算方（真实 settleLedger 经 memory_recall→ingestAll 内联触发）
  const main = new DatabaseSync(path.join(dir, 'memory.db'));
  // ① W1 首轮领取后的真实账本态（running, owner=W1）
  main.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, updated_at) VALUES (?,?, 'running', 1, 'w1-old-owner', ?)").run(sid, rev, iso());
  // ② W1 写回执后崩溃的真实残留态：回执在盘（零候选 → settleLedger allDone 直通）、job 文件滞留
  const receiptsDir = path.join(dir, 'extraction-jobs', 'receipts');
  fs.mkdirSync(receiptsDir, { recursive: true });
  const receiptPath = path.join(receiptsDir, 'w1-crash-receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify({ sessionId: sid, revision: rev, eids: [], at: iso(Date.now() - 15 * 60 * 1000) }));
  const jobsDir = path.join(dir, 'extraction-jobs');
  const jobPath = path.join(jobsDir, 's-d05-job.json');
  fs.writeFileSync(jobPath, JSON.stringify({ sessionId: sid, rev, date: '2026-12-02', texts: ['D05 W2 正在执行的任务输入'] }), { mode: 0o600 });
  // ③ 真实接管：租约过期（拨回 11 分钟前）→ 产品 ledgerClaim 同款 SQL 领取成功 → owner 整体替换为 W2
  main.prepare('UPDATE extract_jobs SET updated_at=? WHERE session_id=? AND revision=?').run(iso(Date.now() - 11 * 60 * 1000), sid, rev);
  const claim = main.prepare(CLAIM_SQL).run('w2-takeover', iso(), sid, rev, iso(Date.now() - 10 * 60 * 1000));
  assert.equal(claim.changes, 1, 'setup: 接管领取应成功');
  const midRow = main.prepare('SELECT status, owner, attempts, updated_at FROM extract_jobs WHERE session_id=? AND revision=?').get(sid, rev);
  assert.equal(midRow.owner, 'w2-takeover', 'setup: 接管后 owner 应为 W2');
  // ④ settleLedger 真实触发：W1 的旧回执在场 → 无租约/代次校验直接置 done 并删回执
  await a.rpc.call('memory_recall', { query: 'D05 触发结算' });
  const afterRow = main.prepare('SELECT status, owner, attempts, updated_at, last_note FROM extract_jobs WHERE session_id=? AND revision=?').get(sid, rev);
  const receiptGone = !fs.existsSync(receiptPath);
  // ⑤ 永久卡死证据：重启 server（启动恢复器）→ dispatchJob 见 prior.status='done' 返回 terminal →
  //    job 文件永不重派、永不归档，attempts 冻结（失败任务卡死在 done，每 30 分钟被空扫）
  const oldM = new Date(Date.now() - 3 * 60 * 1000);
  fs.utimesSync(jobPath, oldM, oldM);
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: sid, rev, jobFile: path.basename(jobPath) }) + '\n');
  const r = await spawnServer(t, dir); // 启动即 ingestAll→ingestPendingJobs→dispatchJob + respawnOldJobs
  await sleep(2500);
  const stuckRow = main.prepare('SELECT status, attempts, owner FROM extract_jobs WHERE session_id=? AND revision=?').get(sid, rev);
  const jobStillThere = fs.existsSync(jobPath);
  main.close();
  a.child.kill('SIGKILL'); r.child.kill('SIGKILL');
  // 红（状态+代次+产物落点一并收集后断言，修复后两点全消 → 绿）
  const redPoints = [];
  if (afterRow.status === 'done' && afterRow.owner === 'w2-takeover')
    redPoints.push(`① 旧代次回执把接管中（running, owner=W2）的任务置 done——M0-03「过期 Worker 不得影响当前有效任务状态」被击穿（memory-server.mjs:433 UPDATE 条件仅 status!='failed'，无租约/owner/代次校验）: 对照=${JSON.stringify(midRow)} → 结算后=${JSON.stringify(afterRow)}；W1 旧回执被结算销毁=${receiptGone}（产物落点 ${receiptPath}）；job 仍在盘（W2 未完成）=${fs.existsSync(jobPath)}`);
  if (afterRow.status === 'done' && jobStillThere && stuckRow.attempts === afterRow.attempts)
    redPoints.push(`② 失败任务永久卡死在 done：重启恢复器后 dispatchJob 返回 terminal——job 滞留=${jobStillThere}、attempts 冻结于 ${stuckRow.attempts}（${JSON.stringify(stuckRow)}），正确行为应是可重新领取执行`);
  assert.deepEqual(redPoints, [], [`红[D-05/P1·D-02 行为面] 接管中任务被旧代次回执结算：`, ...redPoints].join('\n'));
});

// ———— RED-06 / D-06(P1)：回执同名互覆盖（无 owner/epoch 命名） ————
test('M0B-RED-06 [D-06/P1] 同 (sid,rev) 双代次 helper：旧代次回执被新代次同名静默覆盖', async (t) => {
  const dir = mkDir(t, 'lm-m0b-d06-');
  const { writeConfigSource } = await import('../plugin/lib/settings.mjs');
  writeConfigSource(dir, { allowRemote: true });
  const sid = 's-d06', rev = '2026-12-02T10:00:00.000Z';
  // bootstrap server 仅建 schema（多进程部署形态的库由 server 迁移），建完即杀
  const boot = await spawnServer(t, dir);
  boot.child.kill('SIGKILL');
  await sleep(100);
  const main = new DatabaseSync(path.join(dir, 'memory.db'));
  main.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, updated_at) VALUES (?,?, 'running', 1, 'w1-old-owner', ?)").run(sid, rev, iso());
  const jobsDir = path.join(dir, 'extraction-jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobPath = path.join(jobsDir, 's-d06-job.json');
  const mock1 = await startMockLLM(t, '[{"kind":"fact","content":"D06 W1 旧代次独有产出事实甲"}]', 'D06 W1 代次摘要');
  const mock2 = await startMockLLM(t, '[{"kind":"fact","content":"D06 W2 新代次独有产出事实乙"}]', 'D06 W2 代次摘要');
  const jobPayload = (mockUrl, texts) => JSON.stringify({ sessionId: sid, rev, date: '2026-12-02', texts, llm: { model: 'mock', baseURL: mockUrl, apiKeyEnv: 'LM_M0B_KEY' } });
  // ① W1（旧代次）真实运行 → 回执落盘
  fs.writeFileSync(jobPath, jobPayload(mock1.url, ['D06 W1 输入消息甲', 'D06 W1 输入消息乙']), { mode: 0o600 });
  const w1 = await runHelper(dir, jobPath, 'w1-old-owner', { LM_M0B_KEY: 'm0b-synthetic' });
  assert.equal(w1.code, 0, `setup: W1 helper 应成功: ${w1.stderr.slice(-300)}`);
  const receiptPath = path.join(dir, 'extraction-jobs', 'receipts', `${safeName(sid)}-${safeName(rev)}.json`);
  const receipt1 = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const w1FactEid = candEid(sid, rev, 'fact', 'D06 W1 旧代次独有产出事实甲');
  assert.ok(receipt1.eids.includes(w1FactEid), `setup: W1 回执应含可复算 eid: ${JSON.stringify(receipt1)}`);
  // ② 真实接管：租约过期 → 产品 claim 同款 SQL → owner=W2；job 文件按接管语义同名重放
  main.prepare('UPDATE extract_jobs SET updated_at=? WHERE session_id=? AND revision=?').run(iso(Date.now() - 11 * 60 * 1000), sid, rev);
  const claim = main.prepare(CLAIM_SQL).run('w2-new-owner', iso(), sid, rev, iso(Date.now() - 10 * 60 * 1000));
  assert.equal(claim.changes, 1, 'setup: 接管领取应成功');
  fs.writeFileSync(jobPath, jobPayload(mock2.url, ['D06 W2 输入消息甲', 'D06 W2 输入消息乙']), { mode: 0o600 });
  // ③ W2（新代次）真实运行 → 写同一回执路径
  const w2 = await runHelper(dir, jobPath, 'w2-new-owner', { LM_M0B_KEY: 'm0b-synthetic' });
  assert.equal(w2.code, 0, `setup: W2 helper 应成功: ${w2.stderr.slice(-300)}`);
  const receiptsDir = path.join(dir, 'extraction-jobs', 'receipts');
  const files = fs.readdirSync(receiptsDir).filter((f) => f.endsWith('.json'));
  const receipt2 = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const w2FactEid = candEid(sid, rev, 'fact', 'D06 W2 新代次独有产出事实乙');
  main.close();
  // 红（产物归属落点）：两个代次只有 1 份回执文件（命名无 owner/epoch），在场者=最后写者，
  // W1 的交接清单无迹可查——若按代次存档，W1 回执应仍在场可追溯。
  assert.ok(files.length >= 2, [
    `红[D-06/P1] 回执同名互覆盖：同 (sid,rev) 两个 worker 代次仅 1 份回执文件，旧代次交接清单被静默替换——产物归属不可追溯（extract-helper.mjs:307 文件名无 owner/epoch、writeFileSync 无锁非原子）`,
    `  回执目录内容（产物落点）: ${JSON.stringify({ files, samePath: receiptPath })}`,
    `  W1（旧代次）回执: ${JSON.stringify(receipt1)}（含可复算 eid=${w1FactEid}）`,
    `  W2（新代次）回执: ${JSON.stringify(receipt2)}（含可复算 eid=${w2FactEid}，同一路径覆盖写入）`,
    `  W1 交接清单现状: 已被覆盖丢失（files.length=${files.length}，无按代次区分的存档）`,
  ].join('\n'));
  assert.ok(!receipt2.eids.includes(w1FactEid) && receipt2.eids.includes(w2FactEid),
    `红[D-06/P1·归属证明] 在场回执已完全是 W2 代次内容（W1 eid=${w1FactEid} 消失）——覆盖归属由可复算 eid 实证`);
});

// ———— BASE-M03 / M0-03 正面基线：kill -9 崩溃恢复恰好一次 ————
test('M0B-BASE-M03 [正面基线] kill -9 消费中途崩溃 → .processing 快照恢复不产生重复记录', async (t) => {
  const N = 800;
  const results = [];
  // 夹具协议对齐（2026-12-08 外审令）：当前消费协议三重校验（epoch 整数 / 账本行在场 / 代次匹配，
  // 消费事务 jobFence 携带 owner 事务内复检）——候选行必须带 capturedAt/epoch/owner/evidence，
  // 账本行必须先于 victim 消费预插（bootstrap 建 schema + running 代次行）。数量断言与三轮 kill -9
  // 采样设计不变，原始失败记录保留于 reg-concurrency-red-evidence.log / reg-full-suite.log。
  const REV = '2026-12-06T00:00:00.000Z', OWNER = 'srv-m03';
  for (const delay of [300, 800, 1500]) {
    const dir = mkDir(t, `lm-m0b-m03-${delay}-`);
    const tag = `m03-${delay}`;
    // bootstrap：建 schema（含迁移）→ 预插 running 代次行（victim 消费需查账本比对代次）→ 杀
    const boot = await spawnServer(t, dir);
    const bootDb = new DatabaseSync(path.join(dir, 'memory.db'));
    bootDb.prepare("INSERT INTO extract_jobs (session_id, revision, status, attempts, owner, lease_epoch, lease_until, hb_seq, legacy_fenced, updated_at) VALUES (?, ?, 'running', 1, ?, 1, ?, 0, 0, ?)")
      .run('s-crash', REV, OWNER, new Date(Date.now() + 300_000).toISOString(), new Date().toISOString());
    bootDb.close();
    boot.child.kill('SIGKILL');
    await sleep(120);
    const queue = path.join(dir, 'pending-memories.jsonl');
    const lines = Array.from({ length: N }, (_, k) =>
      JSON.stringify({ eid: `${tag}-${k}`, kind: 'fact', content: `M0BM03 恢复唯一性 条目${delay} 号${k} 正文`, sessionId: 's-crash', date: '2026-12-06', tags: 'auto,session:s-crash', capturedAt: REV, epoch: 1, owner: OWNER, evidence: [{ message_index: 1, text: `M0BM03 恢复唯一性 条目${delay} 号${k} 正文` }] }));
    fs.writeFileSync(queue, lines.join('\n') + '\n');
    const victim = spawnBareServer(t, dir);
    await sleep(delay);
    const wasAlive = victim.child.exitCode === null && victim.child.signalCode === null;
    await kill9(victim.child); // 幂等强杀 + 安全等待退出（子进程已自行退出时不悬挂）
    const procSnapshot = fs.existsSync(queue + '.processing'); // true = 确实杀在消费中途（快照协议接管）
    // 重启恢复：握手完成 ⇒ 启动 ingestAll（含 .processing 并回协议）已执行完
    const rec = await spawnServer(t, dir);
    await rec.rpc.call('memory_recall', { query: 'M0BM03 触发恢复后补消费' });
    const main = new DatabaseSync(path.join(dir, 'memory.db'));
    const prefix = `M0BM03 恢复唯一性 条目${delay} 号%`;
    const total = main.prepare("SELECT COUNT(*) n FROM memories WHERE content LIKE ?").get(prefix).n;
    const dup = main.prepare("SELECT COUNT(*) n FROM (SELECT content FROM memories WHERE content LIKE ? GROUP BY content HAVING COUNT(*) > 1)").get(prefix).n;
    const metaN = main.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE ?").get(`cand:${tag}-%`).n;
    const sleepLoss = main.prepare("SELECT COUNT(*) n FROM memories WHERE status!='active' AND content LIKE ?").get(prefix).n;
    main.close();
    rec.child.kill('SIGKILL');
    results.push({ delay, wasAlive, procSnapshot, total, dup, metaN, sleepLoss });
    // 断言落点（产物归属 = 恰好一次）：每个 eid 在 meta 恰好 1 条 + 每条正文恰好 1 行 + 零误休眠
    assert.equal(total, N, `基线破坏 delay=${delay}: 应有 ${N} 条，实得 ${total}（wasAlive=${wasAlive} procSnapshot=${procSnapshot}）`);
    assert.equal(dup, 0, `基线破坏 delay=${delay}: 重复正文 ${dup} 条（wasAlive=${wasAlive} procSnapshot=${procSnapshot}）`);
    assert.equal(metaN, N, `基线破坏 delay=${delay}: meta cand:eid 应恰好 ${N} 条，实得 ${metaN}（wasAlive=${wasAlive} procSnapshot=${procSnapshot}）`);
    assert.equal(sleepLoss, 0, `基线破坏 delay=${delay}: 靶条目被误休眠/删除 ${sleepLoss} 条`);
  }
  console.error(`[M0B-BASE-M03] 三轮 kill -9 采样结果（正面协议验证，fencing 对照）: ${JSON.stringify(results)}`);
});
