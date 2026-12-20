// SEC-PATCH-01 SEC-FIX-2：dispatchExtraction 首次任务文件落盘权限——Server 尚未消费任务时
// 直接检查文件权限（外审要求形态）：umask 022 下默认 0644 不可接受，job 含会话原文须 0600。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import apply from '../plugin/lib/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('SEC-FIX-2 dispatchExtraction 首次落盘：Server 未消费前 job 文件即 0600（umask 022 对照）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'secv-dispatch-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execSync('git init -q && git config user.email t@t && git config user.name t', { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
  execSync('git add -A && git commit -qm init', { cwd: repo });
  const oldUmask = process.umask(0o022); // 外审实验同款：umask 022 下默认权限 0644/0755
  t.after(() => { process.umask(oldUmask); try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });

  const handlers = {};
  const ctx = {
    on: (event, fn) => { handlers[event] = fn; },
    inject: (names, fn) => {
      // DSH 注入双形态：['connection'] 传宿主 host 对象（connection.fetch.register）；['tools'] 传 scoped 容器
      // （effect 立即执行 + 同套事件 API + tools.register 注册 mcp__lm_*__ 工具，返回 disposer）。
      try {
        fn({
          on: (e, f) => { handlers[e] = f; },
          connection: { fetch: { register: () => {} } },
          tools: { register: () => () => {} },
          effect: (f) => { f(); },
        });
      } catch (e) { console.error('inject:', e.message); }
    },
    provide: () => {},
    log: () => {},
  };
  // SEC-FIX-2：dispatchExtraction 位于插件采集链（scoped 项目记忆模式）——走真实 startProjectTools
  // 全链（router/bind/capture/dispatch）而非复刻内部逻辑。
  const config = { memoryDir: path.join(root, 'memory'), allowRemote: true, extract: true, projectMemory: true, projectEmbed: false, viewer: null };
  apply(ctx, config);
  const sessionId = `session-${randomUUID()}`;
  const session = {
    id: sessionId,
    header: { id: sessionId, isSeeded: false, createdAt: Date.now(), cwd: repo },
    ownEvents: () => [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'unanchored-fixture' }] } },
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'SEC-FIX-2 首条用户输入（虚构文本）' }] }, time: '2026-12-12T10:00:00Z' },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'SEC-FIX-2 第二条用户输入（虚构文本）' }] }, time: '2026-12-12T10:00:30Z' },
    ],
  };
  // 真实链路：agent/pre-step 注册会话 → workspace/session-stop → finish → capture → dispatchExtraction 落盘
  await handlers['agent/pre-step']({ agent: { session }, signal: {} }, async () => {});
  await handlers['workspace/session-stop']({ sessionId: session.id });
  await sleep(1500); // capture 为异步链（存储读取/过滤/落盘）
  // 在 Server 尚未消费任务时直接检查权限（不派发、不等待消费）
  let jobFile = null; // 递归检索（scoped 模式 store.dir 可在 projects-v1/<hash> 下）
  const walk = (d) => { if (jobFile || !fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === 'extraction-jobs' && e.isDirectory()) { const f = fs.readdirSync(path.join(d, e.name)).filter((x) => x.endsWith('.json')).map((x) => path.join(d, e.name, x)); if (f.length) { jobFile = f[0]; return; } } else if (e.isDirectory()) walk(path.join(d, e.name)); } };
  walk(path.join(root, 'memory')); walk(repo);
  assert.ok(jobFile, 'job 文件已落盘（未消费形态——递归检索 memory 与 repo）');
  const st = fs.statSync(jobFile);
  const mode = st.mode & 0o777;
  assert.equal(mode, 0o600, `首次落盘 job 文件 0600（实际 ${mode.toString(8)}）——Server 未消费任务时直接检查`);
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  assert.deepEqual(job.evidenceInputs.map(e => e.seq), [1, 2]);
  assert.doesNotMatch(JSON.stringify(job), /unanchored-fixture/);
  assert.equal(job.texts?.length, 2, 'texts=2（外审实验同口径）');
});
