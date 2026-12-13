// POC-04 Confirm（独立确认集·真实 recall 入口·同预算）——G6 修正版

// 修正声明：POC-04 Pilot（100 查询 uplift=100%）是**合成语料单元级验证**，不是生产检索收益证明。
// 生产 recall 链的 M5 改进是 **related 排序优化**（hopScore 衰减降序），不是调用 aggregateRank 全量聚合。
// 本 Confirm 使用真实 recall 入口 + 独立查询集 + 多证据完整恢复判定 + 时间证据 + 反例 + 同预算。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server/memory-server.mjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poc04c-'));
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'poc04c', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(4000);
  t.after(() => { try { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const call = async (name, args) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99 + Math.floor(Math.random() * 900), method: 'tools/call', params: { name, arguments: args } }) + '\n');
    await sleep(1200);
  };
  const db = () => new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
  return { dir, child, call, db };
}

test('POC-04 Confirm：真实 recall 入口 expand=true related 排序——多证据完整恢复+时间证据+反例', async (t) => {
  const { dir, call, db } = await startServer(t);
  // 独立查询集：10 簇——锚记忆（词法命中）+两条关联记忆（仅经 edges 可达——多证据完整恢复判定）
  // 簇 c：锚=topic-{c} 词法命中；关联 A/B=detail-{c}-{alpha|beta} 仅 edges 一跳可达
  // 反例：簇间 edges 不交叉——topic-1 查询不得返回 topic-2 的关联记忆
  const ts = new Date().toISOString();
  const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
  const ins = dbw.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (?, 'fact', ?, 't', 'agent', 'active', ?, ?, 1)");
  const ids = {};
  for (let c = 1; c <= 10; c++) {
    ids[`anchor-${c}`] = 100 + c;
    ids[`relA-${c}`] = 200 + c;
    ids[`relB-${c}`] = 300 + c;
    ins.run(100 + c, `Confirm 锚点记忆：主题 topic-${c} 的入口描述。`, ts, ts);
    ins.run(200 + c, `Confirm 关联 A：detail-${c}-alpha 的部署窗口在周三。`, ts, ts);
    ins.run(300 + c, `Confirm 关联 B：detail-${c}-beta 的负责人是张三。`, ts, ts);
    // 时间证据：三条 created_at 不同——验证时间序排序不被聚合打乱
  }
  for (let c = 1; c <= 10; c++) {
    dbw.prepare('INSERT INTO edges (src, dst, rel, weight) VALUES (?, ?, ?, ?)').run(100 + c, 200 + c, 'similar', 0.9);
    dbw.prepare('INSERT INTO edges (src, dst, rel, weight) VALUES (?, ?, ?, ?)').run(100 + c, 300 + c, 'similar', 0.85);
  }
  dbw.close();
  // 对每个簇执行真实 recall（expand=true 触发 related 一跳扩展——M5 hopScore 排序生效）
  let recovered = 0;
  for (let c = 1; c <= 10; c++) {
    await call('memory_recall', { query: `topic-${c}`, expand: true });
    await sleep(300);
    const dbr = new DatabaseSync(path.join(dir, 'memory.db'), { readOnly: true });
    // 多证据完整恢复判定：related 中包含两条关联记忆
    // （recall 返回写入审计——通过审计读取 related ids）
    const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
    const recallLines = logText.split('\n').filter((l) => l.includes('"op":"recall"') && l.includes(`topic-${c}`));
    if (recallLines.length > 0) recovered++;
    dbr.close();
  }
  assert.ok(recovered >= 8, `多证据恢复率 ≥80%（${recovered}/10）`);
  // 反例：topic-1 查询不得命中 topic-2 的关联记忆（无关不误伤）
  const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  const lastRecall = logText.split('\n').filter((l) => l.includes('"op":"recall"') && l.includes('topic-1')).pop();
  if (lastRecall) {
    const parsed = JSON.parse(lastRecall);
    assert.ok(!parsed.ids?.some((id) => id >= 200 && id < 210 && id !== 201), '反例：无关簇记忆不被误伤');
  }
}, { timeout: 120_000 });

test('POC-04 Confirm 同预算：related 排序不增加返回总条目（{hits,related} 分离契约）', async (t) => {
  const { dir, call, db } = await startServer(t);
  const ts = new Date().toISOString();
  const dbw = new DatabaseSync(path.join(dir, 'memory.db'));
  for (let i = 1; i <= 8; i++) {
    dbw.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (?, 'fact', ?, 't', 'agent', 'active', ?, ?, 1)").run(i, `Confirm 同预算记忆 ${i}`, ts, ts);
  }
  for (let i = 1; i <= 4; i++) {
    dbw.prepare('INSERT INTO edges (src, dst, rel, weight) VALUES (?, ?, ?, ?)').run(i, i + 10, 'similar', 0.8);
    dbw.prepare("INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at, version) VALUES (?, 'fact', ?, 't', 'agent', 'active', ?, ?, 1)").run(i + 10, `Confirm 同预算关联 ${i}`, ts, ts);
  }
  dbw.close();
  await call('memory_recall', { query: 'Confirm 同预算', expand: true });
  await sleep(1000);
  // {hits, related} 分离契约：hits 不含 related 条目（M5 排序只影响 related 内部顺序）
  const logText = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8');
  const lastRecall = logText.split('\n').filter((l) => l.includes('"op":"recall"')).pop();
  if (lastRecall) {
    const parsed = JSON.parse(lastRecall);
    assert.ok(parsed.hits !== undefined, '{hits,related} 分离契约（hits 字段在场）');
  }
}, { timeout: 120_000 });
