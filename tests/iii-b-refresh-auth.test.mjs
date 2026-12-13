// III-B 任务 1（接口收口）：refresh 注入热流的读侧权威——失效记忆的 correct/wake 事件不得注入会话上下文。
// 真实泄漏形态：correct 事件 content=修正后内容（old_id/new_id）、wake 事件 content=唤醒内容——
// 事件发生后来源被撤销（记忆失效）→ 旧实现只按 op+eid 过滤 → 失效内容经注入通道进入上下文（红形态）。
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
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'iiib-rf', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(3000);
  return child;
}
const rpc = (child, method, params, timeoutMs = 30000) => new Promise((resolve) => {
  const id = Math.floor(Math.random() * 1e6);
  let done = false;
  const on = (d) => { const s = String(d); for (const line of s.split('\n').filter(Boolean)) { try { const j = JSON.parse(line); if (j.id === id && !done) { done = true; clearTimeout(timer); child.stdout.off('data', on); resolve(j); } } catch {} } };
  const timer = setTimeout(() => { if (!done) { done = true; child.stdout.off('data', on); resolve({ error: { message: 'rpc-timeout' } }); } }, timeoutMs);
  child.stdout.on('data', on);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
async function dispatchTask(t, dir, { sid = 'session-rf', rev, seqBase = 900, texts, tag } = {}) {
  const items = (texts ?? ['III-B RF 输入']).map((raw, i) => {
    const inputText = `[message_date=2026-12-13] ${raw}`;
    return { identity: encodeEvidenceIdentity(WS, sid, seqBase + i), seq: seqBase + i, rawHash: evidenceContentHash(raw), inputHash: evidenceContentHash(inputText), workspace: WS, inputText };
  });
  const job = { protocol: 'ii-p2', sessionId: sid, rev: rev ?? new Date().toISOString(), date: '2026-12-13', cwd: WS, texts: items.map((i) => i.inputText), evidenceInputs: items.map(({ identity, seq, rawHash, inputHash, inputText, workspace }) => ({ identity, seq, rawHash, inputHash, inputText, workspace })), llm: { baseURL: `http://127.0.0.1:${mockPort}`, apiKeyEnv: 'LM_TEST_KEY', model: 'mock' } };
  fs.mkdirSync(path.join(dir, 'extraction-jobs'), { recursive: true });
  const jobFile = path.join(dir, 'extraction-jobs', `${sid}-${job.rev.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'pending-jobs.jsonl'), JSON.stringify({ sessionId: sid, rev: job.rev, jobFile: path.basename(jobFile) }) + '\n');
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) { const l = fs.existsSync(path.join(dir, 'log.jsonl')) ? fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8') : ''; if (l.includes(`"revision":"${job.rev}"`) && l.includes('job_dispatched')) break; await sleep(400); }
  return { rev: job.rev, items };
}
const db1 = (dir, sql, ...args) => { const d = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true }); const r = d.prepare(sql).get(...args); d.close(); return r; };
const waitForMem = async (dir, like) => { const d = Date.now() + 45000; while (Date.now() < d) { const m = db1(dir, "SELECT id, version FROM memories WHERE source='auto-extract' AND kind='fact' AND status='active' AND content LIKE ?", `%${like}%`); if (m) return m; await sleep(500); } return null; };
const pluginApply = async (dir) => {
  const plugin = (await import('../plugin/lib/index.js')).default;
  const handlers = {};
  // 注意：apply 会实时重写 remote-policy.json 事实源——必须声明 allowRemote:true（否则覆盖为 false，后续派发被 M0-A 授权门拦截）
  plugin({ on: (name, fn) => { handlers[name] = fn; } }, { memoryDir: dir, refresh: true, allowRemote: true });
  const payload = { agent: { session: { id: 'rf-inject' } }, signal: { aborted: false } };
  const step = () => handlers['agent/pre-step'](payload, async () => ({ kind: 'enter', messages: [] }));
  await step(); // 首步建立 offset
  return step;
};

test('refresh 注入读侧权威：失效记忆的 correct 事件不注入（正常 correct 事件不回归）', async (t) => {
  const dir = temp(t, 'iiib-rf-');
  const child = await spawnServer(dir);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  // 两条提炼链记忆（带 Evidence deps）：victim（将撤销）与 normal（对照）
  // 时序：先让 victim 落地（热流文件存在）→ 再 pluginApply 建基线（基线=victim remember 之后）→ correct 事件 → 撤销 → 注入步
  const { rev: revV } = await dispatchTask(t, dir, { sid: 'session-rf-v', texts: ['RF 撤销受害者输入'], tag: 'RF-v' });
  const victim = await waitForMem(dir, '替身结果');
  assert.ok(victim, 'victim 提炼记忆在场');
  // 正向对照：直接写入记忆（无 deps——legacy 类 6 形态），correct 事件不依赖提炼链
  const rn = await rpc(child, 'tools/call', { name: 'memory_remember', arguments: { content: 'RF 正常对照原始内容', kind: 'fact' } });
  assert.ok(String(rn?.result?.content?.[0]?.text ?? '').includes('OK'), 'normal 直接写入成功');
  const normal = { id: Number(String(rn.result.content[0].text).match(/id=(\d+)/)[1]) };
  assert.ok(normal.id, 'normal 直接写入在场');

  // 对两条各做一次 correct（产生 correct 热流事件：content=修正后内容）
  const step = await pluginApply(dir);
  const cv = await rpc(child, 'tools/call', { name: 'memory_correct', arguments: { id: victim.id, expected_version: victim.version, content: 'RF 受害者修正内容（撤销后不得注入）', reason: 'RF 测试' } });
  assert.ok(String(cv?.result?.content?.[0]?.text ?? '').includes('OK'), 'victim correct 成功');

  // 撤销 victim 的全部证据（新版本继承 deps——III-A 语义，触发器物化失效位）
  const fdb = new DatabaseSync(path.join(dir, 'memory.db'));
  fdb.prepare("UPDATE evidence SET revoked=1, revoked_at=? WHERE session_id='session-rf-v'").run(new Date().toISOString());
  fdb.close();
  // 正向对照（撤销后写入——与 victim correct 同处热流增量窗口）
  const cn = await rpc(child, 'tools/call', { name: 'memory_correct', arguments: { id: normal.id, expected_version: 1, content: 'RF 正常对照修正内容（应照常注入）', reason: 'RF 测试' } });
  assert.ok(String(cn?.result?.content?.[0]?.text ?? '').includes('OK'), 'normal correct 成功');

  // 注入：victim 的 correct 事件（含修正内容）必须被过滤；normal 的 correct 事件照常注入
  const result = await step();
  const injected = result?.messages?.[0]?.content?.[0]?.text ?? '';
  fs.writeFileSync(path.join(dir, 'injected-dbg.txt'), 'LEN=' + injected.length + '\n' + injected + '\n===FULL RESULT===\n' + JSON.stringify(result, null, 1).slice(0, 1500) + '\n===CHANGES===\n' + fs.readFileSync(path.join(dir, 'changes.jsonl'), 'utf8').slice(0, 1200));
  assert.ok(!injected.includes('撤销后不得注入'), '失效记忆的 correct 事件内容不注入（读侧权威）');
  assert.ok(injected.includes('正常对照修正内容'), '正常 correct 事件照常注入（不回归）');
}, { timeout: 180_000 });
