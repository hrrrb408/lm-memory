// Plugin-owned switches that the Settings page can change without editing YAML.
// The file wins over cordis config only when it exists, so an untouched install
// keeps behaving exactly like its declared config.
// M0-A (ADR-0001)：任何配置异常（缺失/损坏/读取失败/未知版本）→ 远程授权一律按禁止处理（fail-closed）。
// M0-A-R3 优先级契约（代码+文档双写：docs/m0-a/03-adr-0001 §R3 / 04-privacy-auth-matrix）：
//   ① 全局紧急禁远 LM_REMOTE_DISABLED=1 —— 只收紧，压倒一切分路径允许；
//   ② 当前配置分路径状态（settings.json 在场且合法：allowRemote / remoteAuthorizations 声明即接管）；
//   ③ YAML 显式授权（cordis config；子进程经 LM_REMOTE_PATHS 正向通道获知，仅 settings 正常不存在时生效，
//      settings 已在场时不得穿透）；
//   ④ 历史 env（LM_REMOTE_ALLOWED 已废除；LM_REMOTE_PATHS 降级为「仅收紧线索」——任何状态下绝不开启新路径）；
//   ⑤ 默认禁止（fail-closed：白名单外路径、配置异常、无显式授权一律拒绝）。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const SETTINGS_VERSION = 1;
const BOOLEANS = ['projectMemory', 'confirmedOutcomes', 'allowRemote'];
const SESSION_ID = /^[\x21-\x7e]{1,160}$/;
// M0-A (ADR-0001 §2)：授权来源枚举 —— grantedBy 标明 allowRemote:true 由谁授予。
// user-settings = 设置页勾选；legacy-settings = 旧版文件显式 true（迁移期继续有效）；explicit-config = cordis YAML 显式 true。
export const GRANTED_BY = ['user-settings', 'explicit-config', 'legacy-settings'];
// M0-A (R1-2)：分路径授权白名单 —— 与网络出口一一对应；白名单外路径一律拒绝（防新路径漏治理）。
export const REMOTE_PATHS = ['extract', 'conflictReview', 'profile', 'dream', 'embed', 'viewerRemote'];

export const defaults = () => ({ version: SETTINGS_VERSION, projectMemory: false, confirmedOutcomes: false, allowRemote: false, taskRecall: { enabled: false, sessionIds: [] } });

export const settingsPath = memoryDir => path.join(memoryDir, 'settings.json');

function validate(input) {
  const fields = {};
  const out = {};
  if (input == null || typeof input !== 'object' || Array.isArray(input)) return { fields: { $: '主体必须是对象' }, value: null };
  for (const key of BOOLEANS) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') { fields[key] = '必须是 true 或 false'; continue; }
    out[key] = input[key];
  }
  if (input.taskRecall !== undefined) {
    const value = input.taskRecall;
    if (value == null || typeof value !== 'object' || Array.isArray(value)) fields.taskRecall = '必须是对象';
    else {
      const next = {};
      if (value.enabled !== undefined) {
        if (typeof value.enabled !== 'boolean') fields['taskRecall.enabled'] = '必须是 true 或 false';
        else next.enabled = value.enabled;
      }
      if (value.sessionIds !== undefined) {
        if (!Array.isArray(value.sessionIds) || value.sessionIds.length > 32 || value.sessionIds.some(id => typeof id !== 'string' || !SESSION_ID.test(id)))
          fields['taskRecall.sessionIds'] = '最多 32 个会话 ID，每个 1–160 个可见字符';
        else next.sessionIds = [...new Set(value.sessionIds)];
      }
      if (!Object.keys(fields).some(key => key.startsWith('taskRecall'))) out.taskRecall = next;
    }
  }
  // M0-A (R1-2)：remoteAuthorizations —— 分路径显式授权。未知路径键按无效拒绝（fail-closed，防白名单外路径被写开）。
  if (input.remoteAuthorizations !== undefined) {
    const value = input.remoteAuthorizations;
    if (value == null || typeof value !== 'object' || Array.isArray(value)) fields.remoteAuthorizations = '必须是对象';
    else {
      const next = {};
      let bad = false;
      for (const [p, entry] of Object.entries(value)) {
        if (!REMOTE_PATHS.includes(p)) { fields[`remoteAuthorizations.${p}`] = `未知路径（允许：${REMOTE_PATHS.join('/')}）`; bad = true; continue; }
        if (entry == null || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.enabled !== 'boolean') { fields[`remoteAuthorizations.${p}`] = '必须是对象且 enabled 必须是 true 或 false'; bad = true; continue; }
        const e = { enabled: entry.enabled };
        if (entry.grantedAt !== undefined) {
          if (typeof entry.grantedAt !== 'string' || Number.isNaN(Date.parse(entry.grantedAt))) { fields[`remoteAuthorizations.${p}.grantedAt`] = '必须是 ISO 时间字符串'; bad = true; continue; }
          e.grantedAt = entry.grantedAt;
        }
        if (entry.note !== undefined) {
          if (typeof entry.note !== 'string' || entry.note.length > 200) { fields[`remoteAuthorizations.${p}.note`] = '必须是不超过 200 字的字符串'; bad = true; continue; }
          e.note = entry.note;
        }
        if (entry.grantedBy !== undefined) {
          if (!GRANTED_BY.includes(entry.grantedBy)) { fields[`remoteAuthorizations.${p}.grantedBy`] = `必须是 ${GRANTED_BY.join('/')}`; bad = true; continue; }
          e.grantedBy = entry.grantedBy;
        }
        next[p] = e;
      }
      if (!bad) out.remoteAuthorizations = next;
    }
  }
  return { fields, value: out };
}

export function readSettings(memoryDir) {
  const file = settingsPath(memoryDir);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return { present: false, degraded: false, revision: 0, settings: defaults(), grantedBy: null, error: null };
    // M0-A：读取异常（权限/EIO）按 degraded fail-closed：接管为默认值（全关）且 mergeConfig 强制 allowRemote:false，
    // 绝不回落 cordis config 隐式放行。revision=null 表示「无可用版本号」。
    return { present: true, degraded: true, revision: null, settings: defaults(), grantedBy: null, error: `无法读取 ${file}（已按默认值运行，远程默认禁止）` };
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  // M0-A-R3 (P0-02)：非法 JSON 三分支 fail-open 实锤整改 —— 一律 degraded:true（fail-closed），
  // 并不回退任何历史正向授权（LM_REMOTE_PATHS 快照在 degraded 态一并失效，见 resolveRuntimePolicy）。
  catch { return { present: true, degraded: true, revision: null, settings: defaults(), grantedBy: null, error: 'settings.json 不是合法 JSON，已按默认值运行（远程默认禁止）' }; }
  // M0-A：schema 版本校验 —— 缺失或 ≠SETTINGS_VERSION 一律按损坏处理（fail-closed，degraded），为未来迁移留显式分支。
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== SETTINGS_VERSION)
    return { present: true, degraded: true, revision: null, settings: defaults(), grantedBy: null, error: `settings.json schema 版本缺失或不受支持（需要 ${SETTINGS_VERSION}），已按默认值运行（远程默认禁止）` };
  const { fields, value } = validate(parsed);
  // M0-A-R3 (P0-02)：字段无效同样 degraded:true —— 异常配置的全部远程路径拒绝，不回退历史正向授权。
  if (Object.keys(fields).length) return { present: true, degraded: true, revision: null, settings: defaults(), grantedBy: null, error: `settings.json 字段无效：${Object.keys(fields).join('、')}（远程默认禁止）` };
  // M0-A-R3 (P0-03)：revision —— 配置事务单调版本号（每次落盘 +1；旧文件无该字段按 1 起算），供乐观并发检查。
  const revision = Number.isSafeInteger(parsed.revision) && parsed.revision > 0 ? parsed.revision : 1;
  // M0-A (ADR-0001 §2)：授权来源 grantedBy —— allowRemote:true 且无来源标记的旧文件按 legacy-settings 迁移（继续有效并保留字段）；
  // 设置页保存写 user-settings；cordis YAML 显式 true 在 settings 缺失时由 resolveRemotePolicy 判为 explicit-config。
  const grantedBy = value.allowRemote === true
    ? (typeof parsed.grantedBy === 'string' && GRANTED_BY.includes(parsed.grantedBy) ? parsed.grantedBy : 'legacy-settings')
    : null;
  return { present: true, degraded: false, revision, settings: { ...defaults(), ...value, ...(grantedBy ? { grantedBy } : {}) }, grantedBy, error: null };
}

// ===== M0-A-R3 (P0-03)：跨进程配置事务（迁移 / 设置保存 / 撤销共用同一临界区） =====
// 协议：文件锁（server/file-lock.mjs 的 SQLite BEGIN IMMEDIATE 跨进程互斥；锁持有者崩溃由 OS 释放锁，
// 无陈旧 PID/时间抢占）+ 锁内重读（决策基于临界区内的最新落盘状态，外部旧读不再覆盖新决策）
// + revision 单调递增（expectedRevision 乐观并发检查）+ 唯一 tmp 名 + 陈旧 tmp 清扫（残留 tmp 不复活为最新写入）。
// 边界（如实声明）：文件锁只约束「取锁的写者」；不取锁的野蛮写者仍可能交错——POSIX rename 无 CAS，
// 该威胁由「库内全部写路径统一走本事务」消解（迁移/保存/撤销/设置页保存与重置均经此入口）。
let _withFileLock = null;
try { ({ withFileLock: _withFileLock } = await import('../../server/file-lock.mjs')); }
catch { /* Host 无 node:sqlite：降级为无锁（仍保持锁内重读 + 唯一 tmp + 原子替换 + revision 递增） */ }

const STALE_TMP_MS = 60_000;
const freshTmpName = file => `${file}.${process.pid}.${randomUUID()}.tmp`; // 唯一 tmp：并发写者互不碰撞

function sweepStaleTmp(file) {
  // 锁内清扫崩溃残留的旧 tmp（mtime 超过 60s 的 settings.json.*.tmp）；活跃写者的 tmp（毫秒级）不受影响。
  try {
    const dir = path.dirname(file);
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(`${path.basename(file)}.`) || !name.endsWith('.tmp')) continue;
      const p = path.join(dir, name);
      try { if (Date.now() - fs.statSync(p).mtimeMs > STALE_TMP_MS) fs.rmSync(p, { force: true }); } catch {}
    }
  } catch {}
}

function writeSettingsAtomic(file, next) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = freshTmpName(file);
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file); // 原子替换：无撕裂窗口
}

// mutate(before) → { next, audit? }（落盘，audit 在写成功后恰调用一次）| { error, fields }（拒绝写）| null（无变更）。
// 返回 { ok, changed?, settings, revision } 或 { ok:false, error, fields? }。
export function mutateSettingsTx(memoryDir, mutate, { expectedRevision = null } = {}) {
  const file = settingsPath(memoryDir);
  const run = () => {
    sweepStaleTmp(file);
    const before = readSettings(memoryDir); // 锁内重读：撤销/迁移/保存交错时以落盘事实为准
    if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || (before.revision ?? 0) !== expectedRevision))
      return { ok: false, error: 'conflict', fields: {}, settings: before.settings, revision: before.revision ?? null };
    let outcome;
    try { outcome = mutate(before) ?? null; }
    catch (error) { return { ok: false, error: `配置事务回调失败：${String(error?.message ?? error).slice(0, 80)}`, fields: {} }; }
    if (outcome?.error) return { ok: false, error: outcome.error, fields: outcome.fields ?? {}, settings: before.settings, revision: before.revision ?? null };
    if (!outcome?.next) return { ok: true, changed: false, settings: before.settings, revision: before.revision ?? null };
    const next = { ...outcome.next, revision: (Number.isSafeInteger(before.revision) ? before.revision : 0) + 1 };
    try { writeSettingsAtomic(file, next); }
    catch (error) { return { ok: false, error: `无法写入设置：${error?.message ?? error}`, fields: {}, settings: before.settings, revision: before.revision ?? null }; }
    try { outcome.audit?.(); } catch {}
    return { ok: true, changed: true, settings: next, revision: next.revision };
  };
  if (_withFileLock) {
    try { return _withFileLock(file, run); }
    catch (error) { return { ok: false, error: `配置事务失败（锁忙）：${String(error?.message ?? error).slice(0, 80)}`, fields: {} }; }
  }
  return run();
}

// M0-A (T3)：旧授权迁移落盘 —— v0.19.8 旧文件 allowRemote:true 无来源标记 → grantedBy:'legacy-settings' 原子写回。
// M0-A-R3 (P0-03)：迁移升级为配置事务（文件锁 + 锁内重读 + revision 递增）——迁移的读改写整体在临界区内，
// rename 边界插入的并发撤销必然在锁内重读时可见 → 撤销胜，迁移绝不复活已撤销授权。
// 幂等（已带合法标记即跳过，重复调用零写盘零副作用）；可审计（auditSink 事件 remote_policy_migrated 恰一次）；
// 可重试（锁忙返回 lock-busy，不写盘，释放锁后重跑即可）；readSettings 保持只读（读时推断不落盘），迁移是显式动作：
// 损坏/未知版本/非 true 一律不迁移（不得把默认生成值洗白）。
export function migrateLegacyGrant(memoryDir, auditSink = null) {
  let outcome = null;
  const tx = mutateSettingsTx(memoryDir, (before) => {
    // 锁内重读后判定迁移条件：并发撤销（allowRemote→false 落盘）在此必然可见并胜出（P0-03）。
    if (!before.present || before.degraded) {
      const msg = String(before.error ?? '');
      outcome = { migrated: false, reason: msg.includes('不是合法 JSON') ? 'corrupt' : msg.includes('版本') ? 'schema-version-unsupported' : 'absent-or-unreadable' };
      return null;
    }
    // 读原始字节判定（readSettings 会把无标记旧文件推断为 grantedBy:'legacy-settings'，不能作为「已标记」依据）：
    // 仅 version 1 + allowRemote===true + 无合法来源标记的旧文件构成待迁移授权。
    let rawParsed;
    try { rawParsed = JSON.parse(fs.readFileSync(settingsPath(memoryDir), 'utf8')); }
    catch { outcome = { migrated: false, reason: 'corrupt' }; return null; }
    if (rawParsed == null || typeof rawParsed !== 'object' || Array.isArray(rawParsed) || rawParsed.version !== SETTINGS_VERSION) {
      outcome = { migrated: false, reason: 'schema-version-unsupported' };
      return null;
    }
    if (rawParsed.allowRemote !== true) { outcome = { migrated: false, reason: 'no-legacy-grant' }; return null; } // 默认生成值/显式 false 均不构成历史授权
    if (typeof rawParsed.grantedBy === 'string' && GRANTED_BY.includes(rawParsed.grantedBy)) { outcome = { migrated: false, reason: 'already-tagged' }; return null; }
    // 保留原文件全部字段（含 revision），只补来源标记与迁移时间
    const next = { ...rawParsed, grantedBy: 'legacy-settings', migratedAt: new Date().toISOString() };
    outcome = { migrated: true };
    return {
      next,
      audit: () => { try { auditSink?.('remote_policy_migrated', { grantedBy: 'legacy-settings', path: 'settings.json' }); } catch {} },
    };
  });
  if (tx.ok === false && typeof tx.error === 'string' && tx.error.startsWith('配置事务失败')) return { migrated: false, reason: 'lock-busy' }; // 锁忙：不写盘，可重试
  return outcome ?? { migrated: false, reason: 'absent-or-unreadable' };
}

export function saveSettings(memoryDir, input, opts = {}) {
  // M0-A-R3 (P0-03)：设置保存/撤销走同一配置事务 —— current 在锁内重读（旧版在锁外读，旧读可覆盖并发新决策）；
  // opts.expectedRevision 提供乐观并发检查（读到过期版本 → {ok:false, error:'conflict'}）。
  return mutateSettingsTx(memoryDir, (before) => {
    const current = before.settings;
    const { fields, value } = validate(input);
    if (Object.keys(fields).length) return { error: 'invalid', fields };
    const next = {
      version: SETTINGS_VERSION,
      ...BOOLEANS.reduce((acc, key) => ({ ...acc, [key]: value[key] ?? current[key] }), {}),
      taskRecall: {
        enabled: value.taskRecall?.enabled ?? current.taskRecall.enabled,
        sessionIds: value.taskRecall?.sessionIds ?? current.taskRecall.sessionIds,
      },
    };
    // M0-A：grantedBy 来源标记 —— 设置页本次勾选 = 用户显式授权（user-settings）；沿用旧授权保留原标记；关闭即清除。
    if (next.allowRemote === true)
      next.grantedBy = value.allowRemote === true ? 'user-settings' : (current.grantedBy ?? 'legacy-settings');
    // M0-A (R1-2)：分路径授权 —— 本次提供则以本次为准（设置页显式保存/撤销），未提供沿用现有；
    // 本次新开启且无来源标记的条目补 user-settings/grantedAt（不得把默认生成值自动洗白为授权）。
    const ra = value.remoteAuthorizations ?? current.remoteAuthorizations;
    if (ra !== undefined)
      next.remoteAuthorizations = Object.fromEntries(Object.entries(ra).map(([p, e]) => [
        p,
        e.enabled && !e.grantedBy ? { ...e, grantedBy: 'user-settings', grantedAt: e.grantedAt ?? new Date().toISOString() } : e,
      ]));
    return { next };
  }, { expectedRevision: opts.expectedRevision ?? null });
}

// Only the switches above are taken from the file; everything else (llm,
// viewer port, memoryDir…) stays exactly as configured.
export function mergeConfig(config, state) {
  if (!state.present) return config; // M0-A-R3：配置正常不存在 ≠ 配置异常——YAML 声明原样生效（可信 YAML 可授予 extract）
  // M0-A-R3 (P0-02/需求3)：配置异常（degraded）fail-closed —— 只强制远程相关开关关闭、收回分路径授权，
  // 绝不回退任何历史正向授权；同时不得把异常误读为「用户全关」去翻转模式开关：
  // projectMemory 等静默改写会让写入换库（settings 缺损不得使 projectMemory 错误退回 legacy 全局模式），
  // 因此模式开关沿用声明配置（YAML）原值。settings 是唯一声明源且损坏时，模式开关退回默认（legacy）——
  // 该残余边界在 docs/m0-a/06-compat-migration §R3 如实声明。
  if (state.degraded) {
    const merged = { ...config, allowRemote: false };
    delete merged.remoteAuthorizations; // 分路径授权一并收回（resolveRemotePolicy 对 degraded 亦全拒——双保险）
    return merged;
  }
  const merged = { ...config };
  for (const key of BOOLEANS) merged[key] = state.settings[key];
  merged.taskRecall = state.settings.taskRecall.enabled
    ? { enabled: true, sessionIds: state.settings.taskRecall.sessionIds }
    : undefined;
  // M0-A (R1-2)：分路径授权 —— settings 声明即接管 YAML；未声明（undefined）时 YAML 显式声明原样生效。
  const remoteAuthorizations = state.settings.remoteAuthorizations ?? config.remoteAuthorizations;
  if (remoteAuthorizations !== undefined) merged.remoteAuthorizations = remoteAuthorizations;
  // M0-A：degraded（settings 文件读取异常）强制收回远程授权 —— fail-closed 双保险（默认值本身已全关）。
  if (state.degraded) merged.allowRemote = false;
  return merged;
}

// M0-A (ADR-0001 §1/§4)：唯一远程授权判定入口 —— legacy / project 两模式共用一套语义，默认禁止（fail-closed）。
// 优先级契约（M0-A-R3，见文件头注释与 docs/m0-a/03-adr-0001 §R3）：
// ① 全局禁远 LM_REMOTE_DISABLED=1 优先于一切分路径允许（含 extract）；
// ② degraded（配置异常）一律禁止，且不回退历史正向授权；
// ③ extract 路径 = 旧字段 allowRemote===true 或 remoteAuthorizations.extract；
// ④ 其余白名单路径 = remoteAuthorizations.<path>.enabled（各路径独立，互不牵连，旧字段不映射）；
// ⑤ 白名单外路径一律拒绝（防未来新增路径漏治理）。
export function resolveRemotePolicy(config, state = null, path = 'extract') {
  if (process.env.LM_REMOTE_DISABLED === '1') return { allowed: false, grantedBy: null, reason: 'remote-disabled' };
  if (!REMOTE_PATHS.includes(path)) return { allowed: false, grantedBy: null, reason: 'unknown-path' };
  if (state?.degraded === true) return { allowed: false, grantedBy: null, reason: 'settings-degraded' };
  const fromState = state?.present && !state.degraded ? state.settings?.remoteAuthorizations?.[path] : null;
  const fromConfig = config?.remoteAuthorizations?.[path];
  if (path === 'extract' && config?.allowRemote !== true && fromState?.enabled !== true && fromConfig?.enabled !== true)
    return { allowed: false, grantedBy: null, reason: 'no-explicit-grant' };
  if (path !== 'extract' && fromState?.enabled !== true && fromConfig?.enabled !== true)
    return { allowed: false, grantedBy: null, reason: 'path-requires-remoteAuthorizations' };
  if (fromState?.enabled === true) return { allowed: true, grantedBy: fromState.grantedBy ?? 'user-settings', reason: 'authorized' };
  return { allowed: true, grantedBy: path === 'extract' && config?.allowRemote === true && !(state?.present && state.grantedBy) ? 'explicit-config' : (path === 'extract' ? (state?.grantedBy ?? 'explicit-config') : (fromConfig?.enabled === true ? 'explicit-config' : 'user-settings')), reason: 'authorized' };
}

// 插件侧合成：mergeConfig 后的 config × settings 状态 → 当前已授权路径清单（shim/viewer 正向通道的数据源）。
export function authorizedRemotePaths(config, state = null) {
  return REMOTE_PATHS.filter(p => resolveRemotePolicy(config, state, p).allowed);
}

// 子进程侧：LM_REMOTE_PATHS 正向通道解析（插件按 mergeConfig 接管语义合成的 YAML 快照清单）。
// M0-A-R3 (P0-01)：语义降级——本清单只是「插件代传的 YAML 快照线索」，仅在 settings.json 正常不存在时
// 承载 YAML 显式授权（见 resolveRuntimePolicy）；settings 在场时绝不开启任何路径（仅收紧线索）。
// 历史 LM_REMOTE_ALLOWED 已废除、永不消费（T5）。
export function envRemoteAuthorizations(env = process.env) {
  const paths = String(env.LM_REMOTE_PATHS || '').split(',').map(s => s.trim()).filter(p => REMOTE_PATHS.includes(p));
  const config = {};
  if (paths.includes('extract')) config.allowRemote = true;
  const others = paths.filter(p => p !== 'extract');
  if (others.length) config.remoteAuthorizations = Object.fromEntries(others.map(p => [p, { enabled: true }]));
  return Object.keys(config).length ? config : null;
}

// 子进程侧统一判定（server/viewer/extract-helper 消费）：settings.json 实时读（撤销即时生效）× LM_REMOTE_PATHS 正向通道。
// M0-A-R3 (P0-01)：LM_REMOTE_PATHS 仅在 settings.json 正常不存在时承载 YAML 显式授权（③层）；
// settings 在场（无论内容）→ 当前配置独家裁决（②层），env 绝不开启任何路径——撤销前注入的历史清单
// 因此无法复活已撤销授权（撤销真相源 = 当前配置 settings/YAML 合并结果，与插件侧 mergeConfig 同一契约）。
// M0-A-R3 (P0-02)：任何配置异常（degraded：非法 JSON/未知 schema/字段无效/读取失败）→ 全部远程路径拒绝，
// 且绝不回退历史正向授权（env 快照一并失效）。
export function resolveRuntimePolicy(memoryDir, path, env = process.env) {
  if (env.LM_REMOTE_DISABLED === '1') return { allowed: false, grantedBy: null, reason: 'remote-disabled' }; // ①层：全局禁远只收紧
  if (!REMOTE_PATHS.includes(path)) return { allowed: false, grantedBy: null, reason: 'unknown-path' }; // ⑤层：白名单外拒绝
  let state;
  try { state = readSettings(memoryDir); } catch { return { allowed: false, grantedBy: null, reason: 'settings-unreadable' }; }
  if (state.degraded === true) return { allowed: false, grantedBy: null, reason: 'settings-degraded' }; // ⑤层：异常配置全拒
  if (!state.present) return resolveRemotePolicy(envRemoteAuthorizations(env) ?? {}, state, path); // ③层：正常不存在 → YAML 通道生效
  // ②层：settings 在场且合法 → 当前配置接管（allowRemote 独占，YAML allowRemote 不穿透；
  // remoteAuthorizations 声明即接管、未声明沿用 YAML 通道——与插件侧 mergeConfig 逐字段对齐）。
  const config = { allowRemote: state.settings.allowRemote === true };
  const remoteAuthorizations = state.settings.remoteAuthorizations ?? envRemoteAuthorizations(env)?.remoteAuthorizations;
  if (remoteAuthorizations !== undefined) config.remoteAuthorizations = remoteAuthorizations;
  return resolveRemotePolicy(config, state, path);
}
