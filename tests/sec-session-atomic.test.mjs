// SEC-PATCH-01 微调 2：SESSION_FILE 原子 0600 替换——高频抓拍验证「写入期间宽松权限窗口」不存在。
// 判定：任何一次抓拍若读到旧内容（预置 0644 形态），权限必须是旧 0644；一旦内容变成新凭证，权限必须已是 0600。
// 「新内容 + 宽松权限」的组合 = 失败（写入窗口泄漏）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VIEWER = fileURLToPath(new URL('../server/viewer.mjs', import.meta.url));

test('SEC-FIX-1 原子替换：预置 0644 凭证文件，启动重写期间高频抓拍无「新内容+宽松权限」组合', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secv-atomic-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const sessionFile = path.join(dir, '.viewer-session');
  const OLD = JSON.stringify({ port: 9999, token: 'old-token-simulated-legacy-wide-permission', hostToken: 'old-host-simulated', url: 'http://127.0.0.1:9999/' });
  fs.writeFileSync(sessionFile, OLD, { mode: 0o644 }); // 预置 0644 旧凭证（外审问题形态）
  fs.chmodSync(sessionFile, 0o644); // 仅模拟旧文件，避免严格 umask 改变测试前提
  assert.equal(fs.statSync(sessionFile).mode & 0o777, 0o644, '预置 0644 前提成立');

  const child = spawn(process.execPath, [VIEWER, '0'], { env: { ...process.env, LM_MEMORY_DIR: dir, LM_EMBED: '0' }, stdio: ['ignore', 'ignore', 'ignore'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });

  // 高频抓拍 2.5s（写入窗口毫秒级——5ms 轮询覆盖）
  let violations = 0, sawNew0600 = false, sawOld0644 = false, samples = 0;
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try {
      const st = fs.statSync(sessionFile);
      const mode = st.mode & 0o777;
      const raw = fs.readFileSync(sessionFile, 'utf8');
      const isNew = !raw.includes('old-token-simulated');
      samples++;
      if (isNew && mode !== 0o600) violations++; // 新内容+宽松权限 = 泄漏
      if (!isNew && mode !== 0o644) violations++; // 旧内容+非 0644 = 预置被无谓改动（实现过当）
      if (isNew && mode === 0o600) sawNew0600 = true;
      if (!isNew && mode === 0o644) sawOld0644 = true;
    } catch { /* ENOENT（rename 瞬间）——原子语义下可接受 */ }
    await new Promise((r) => setTimeout(r, 5));
  }
  const finalMode = fs.statSync(sessionFile).mode & 0o777;
  assert.equal(finalMode, 0o600, '最终凭证文件 0600');
  assert.equal(violations, 0, `高频抓拍 ${samples} 次：零「新内容+宽松权限」组合（violations=${violations}）`);
  assert.ok(sawOld0644 || sawNew0600, '抓拍覆盖写入前后形态（sawOld0644=' + sawOld0644 + ' sawNew0600=' + sawNew0600 + '）');
  const sess = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  assert.ok(sess?.token && sess.token !== 'old-token-simulated-legacy-wide-permission', '新凭证已写入（旧凭证被原子替换）');
}, { timeout: 60_000 });
