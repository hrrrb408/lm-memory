#!/usr/bin/env node
// Every legacy suite receives its own temporary directory; never reuse caller's LM_MEMORY_DIR.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-suite-'));
const suites = ['sleep-e2e','dream-e2e','graph-e2e','current-md-e2e','refresh-e2e','viewer-e2e','e2e-test','recall-eval','conflict-e2e','lifecycle-e2e','candidates-e2e','locomo-smoke','extract-jobs-e2e'];
const results = [];
for (const suite of ['contracts', ...suites, 'fixed-regression']) {
  const args = suite === 'contracts' ? ['--test', ...fs.readdirSync(path.join(root,'tests')).filter(f => f.endsWith('.test.mjs') && f !== 'm0b-concurrency-red.test.mjs').map(f => `tests/${f}`)]
    // M0-B：m0b-concurrency-red.test.mjs 是红灯取证文件（缺陷复现证明），修复后其 fail = 缺陷消除证据，
    // 不进常规套件（否则 contracts 恒 FAIL）；取证时显式运行：node --test tests/m0b-concurrency-red.test.mjs
    : suite === 'fixed-regression' ? ['scripts/eval/recall-regression.mjs']
    : suite === 'locomo-smoke' ? ['scripts/eval/locomo-smoke.mjs'] : [`server/${suite}.mjs`];
  const start = performance.now();
  const env = {...process.env, LM_EMBED:'0', LM_MEMORY_DIR:path.join(runDir,suite)};
  delete env.NODE_OPTIONS; // No inherited model doubles or external loaders.
  const suiteTimeout = suite === 'contracts' ? 900000 : 180000; // B-C：心跳/恢复/迁移/故障矩阵含真实节拍等待（10s 级）与真实接管链路（mtime 窗），contracts 总时限 900s（II-P3 增补 iip3-realchain 12 项真实链路验收 ~7 分钟——600s 窗实测撞顶）
  const r = spawnSync(process.execPath, args, {cwd:root, env, encoding:'utf8',timeout:suiteTimeout,maxBuffer:10*1024*1024});
  const output = (r.stdout ?? '') + (r.stderr ?? '');
  const log = path.join(runDir, `${suite}.log`); fs.writeFileSync(log, output);
  const passed = r.status === 0 && !r.error && !/❌|\b[1-9]\d* failed\b|✗/.test(output);
  results.push({suite, passed, exit_code:r.status, duration_ms:performance.now()-start, log, error:r.error?.message,
    evidence:output.split('\n').filter(line => /passed|failed|SUMMARY|SUMMARY:|全部|通过|✅|✓/.test(line)).slice(-3)});
  console.log(`${passed ? 'PASS':'FAIL'} ${suite} (${((performance.now()-start)/1000).toFixed(2)}s) ${log}`);
}
const summary = {node:process.version, created_at:new Date().toISOString(), results};
fs.writeFileSync(path.join(runDir,'summary.json'),JSON.stringify(summary,null,2));
console.log(`Summary: ${path.join(runDir,'summary.json')}`);
if (results.some(r => !r.passed)) process.exitCode=1;
