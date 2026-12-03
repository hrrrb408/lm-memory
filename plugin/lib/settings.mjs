// Plugin-owned switches that the Settings page can change without editing YAML.
// The file wins over cordis config only when it exists, so an untouched install
// keeps behaving exactly like its declared config.
// M0-A (ADR-0001)：任何配置异常（缺失/损坏/读取失败/未知版本）→ 远程授权一律按禁止处理（fail-closed）。
// M0-A-R3 优先级契约（代码+文档双写：docs/m0-a/03-adr-0001 §R3 / 04-privacy-auth-matrix）：
//   ① 全局紧急禁远 LM_REMOTE_DISABLED=1 —— 只收紧，压倒一切分路径允许；
//   ② 当前配置分路径状态（settings.json 在场且合法：allowRemote / remoteAuthorizations 声明即接管）；
//   ③ YAML 显式授权（cordis config；子进程经实时事实源 remote-policy.json 获知——M0-A-R4 (P0-01)：
//      env 快照 LM_REMOTE_PATHS 的独立授权能力已废除，授权内容必须逐次实时读取可信事实源确认）；
//   ④ 历史 env（LM_REMOTE_ALLOWED / LM_REMOTE_PATHS 均已废除、永不消费——env 不构成授权，R4 不变量 I1）；
//   ⑤ 默认禁止（fail-closed：白名单外路径、配置异常、事实源不可确认、无显式授权一律拒绝）。
// M0-A-R4 权限不变量 I1–I7 契约冻结：docs/m0-a/10-permission-invariants.md（行为级测试
// tests/permission-invariants.test.mjs 逐条映射）。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const SETTINGS_VERSION = 1;
// M0-A-R4 (P0-01)：YAML 授权事实源版本 —— 插件每次 apply 实时重写，子进程逐次实时读取确认。
export const CONFIG_SOURCE_VERSION = 1;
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

// ===== M0-A-R3 (P0-03)：跨进程配置事务（迁移 / 设置保存 / 撤销 / 重置共用同一临界区） =====
// 协议：文件锁（server/file-lock.mjs 的 SQLite BEGIN IMMEDIATE 跨进程互斥；锁持有者崩溃由 OS 释放锁，
// 无陈旧 PID/时间抢占）+ 锁内重读（决策基于临界区内的最新落盘状态，外部旧读不再覆盖新决策）
// + revision 单调递增（expectedRevision 乐观并发检查）+ 唯一 tmp 名 + 陈旧 tmp 清扫（残留 tmp 不复活为最新写入）。
// 边界（如实声明）：文件锁只约束「取锁的写者」；不取锁的野蛮写者仍可能交错——POSIX rename 无 CAS，
// 该威胁由「库内全部写路径统一走本事务」消解（迁移/保存/撤销/设置页保存与重置均经此入口）。
// M0-A-R4 (P0-03, 不变量 I4)：锁基础设施不可用（模块加载失败 / Host 无 node:sqlite / SQLite 不可用）
// → 配置事务整体 fail-closed 拒绝授权变更，**绝不降级为无锁写入**（旧版的无锁降级路径已删除）。
// 读路径不受限（fail-closed 只约束写）。
let _withFileLock = null;
let _lockFailure = null;
try { ({ withFileLock: _withFileLock } = await import('../../server/file-lock.mjs')); }
catch (error) { _lockFailure = String(error?.message ?? error).slice(0, 120); }
export const LOCK_UNAVAILABLE = 'lock-unavailable'; // I4：锁不可用时的拒绝原因（可观测、可断言）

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
  // M0-A-R4 (P0-03, I4)：锁基础设施不可用 → 拒绝授权变更（零写盘），不降级无锁写。
  if (!_withFileLock)
    return { ok: false, error: `配置事务不可用（文件锁基础设施加载失败：${_lockFailure ?? 'unknown'}）；fail-closed 拒绝授权变更`, fields: {}, reason: LOCK_UNAVAILABLE };
  const file = settingsPath(memoryDir);
  const run = () => {
    sweepStaleTmp(file);
    const before = readSettings(memoryDir); // 锁内重读：撤销/迁移/保存交错时以落盘事实为准
    if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || (before.revision ?? 0) !== expectedRevision))
      return { ok: false, error: 'conflict', fields: {}, settings: before.settings, revision: before.revision ?? null, reason: 'conflict' };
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
  try { return _withFileLock(file, run); }
  catch (error) { return { ok: false, error: `配置事务失败（锁忙）：${String(error?.message ?? error).slice(0, 80)}`, fields: {}, reason: 'lock-busy' }; }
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
  if (tx.ok === false && tx.reason === 'lock-busy') return { migrated: false, reason: 'lock-busy' }; // 锁忙：不写盘，可重试
  if (tx.ok === false && tx.reason === LOCK_UNAVAILABLE) return { migrated: false, reason: LOCK_UNAVAILABLE }; // I4：锁不可用：拒绝迁移（不洗白旧授权）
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
// 优先级契约（M0-A-R4，见文件头注释与 docs/m0-a/10-permission-invariants.md 不变量 I2）：
// ① 全局禁远 LM_REMOTE_DISABLED=1 优先于一切分路径允许（含 extract）；
// ② degraded（配置异常）一律禁止，且不回退历史正向授权；
// ③ 当前明确拒绝优先（不变量 I2）：settings 对该路径的显式决策（enabled true/false 都是决策）独家裁决；
//    enabled:false 即「明确拒绝」，压倒下方一切允许语义；
// ④ 事实源（YAML）对该路径的显式决策次之（enabled:false 同样构成明确拒绝）；
// ⑤ 旧字段兼容：allowRemote===true 仅对 extract 路径、且仅在不存在任何新式 extract 路径决策
//    （settings 与 config 均未声明 extract 条目）时，作为兼容授权继续有效；
// ⑥ 白名单外路径一律拒绝（防未来新增路径漏治理）。
export function resolveRemotePolicy(config, state = null, path = 'extract') {
  if (process.env.LM_REMOTE_DISABLED === '1') return { allowed: false, grantedBy: null, reason: 'remote-disabled' };
  if (!REMOTE_PATHS.includes(path)) return { allowed: false, grantedBy: null, reason: 'unknown-path' };
  if (state?.degraded === true) return { allowed: false, grantedBy: null, reason: 'settings-degraded' };
  const fromState = state?.present && !state.degraded ? state.settings?.remoteAuthorizations?.[path] : null;
  const fromConfig = config?.remoteAuthorizations?.[path];
  // I2（P0-02 反例②）：settings 显式决策（在场即裁决，true/false 都是决策）独家优先——
  // enabled:false 的明确拒绝压倒 config 层的任何允许声明。
  if (fromState)
    return fromState.enabled === true
      ? { allowed: true, grantedBy: fromState.grantedBy ?? 'user-settings', reason: 'authorized' }
      : { allowed: false, grantedBy: null, reason: 'explicit-denied' };
  // I2（P0-02 反例①）：config（YAML/事实源）显式决策次之——enabled:false 压倒旧字段 allowRemote:true。
  if (fromConfig)
    return fromConfig.enabled === true
      ? { allowed: true, grantedBy: 'explicit-config', reason: 'authorized' }
      : { allowed: false, grantedBy: null, reason: 'explicit-denied' };
  // 旧字段兼容授权：仅 extract 且不存在任何新式 extract 路径决策时生效（有决策即失效）；
  // settings 在场且显式 allowRemote:false（声明即接管）→ 旧字段一律不得穿透（P0-02 接管语义闭环）。
  const settingsOverrideOff = state?.present === true && state.degraded !== true && state.settings?.allowRemote === false;
  if (path === 'extract' && config?.allowRemote === true && !settingsOverrideOff)
    return { allowed: true, grantedBy: state?.present && state.grantedBy ? state.grantedBy : 'explicit-config', reason: 'authorized' };
  return { allowed: false, grantedBy: null, reason: path === 'extract' ? 'no-explicit-grant' : 'path-requires-remoteAuthorizations' };
}

// 插件侧合成：mergeConfig 后的 config × settings 状态 → 当前已授权路径清单（shim/viewer 正向通道的数据源）。
export function authorizedRemotePaths(config, state = null) {
  return REMOTE_PATHS.filter(p => resolveRemotePolicy(config, state, p).allowed);
}

// ===== M0-A-R4 (P0-01, 不变量 I1/I3)：YAML 授权的实时可信事实源 =====
// remote-policy.json 由插件在每次 apply 时以「当前 cordis config 的远程授权声明」实时重写
//（原子替换）；子进程在每次授权判定时实时读取该文件确认 YAML 层决策。授权内容永不经 env 传递：
// LM_REMOTE_PATHS（一次性快照）的独立授权能力已废除，任何代码路径不再读取它。
// LM_POLICY_SOURCE 仅携带事实源文件的位置（部署信息，非授权内容）；缺席时按库目录默认路径解析。
// I3：文件缺失 / JSON 非法 / schema 未知版本 / 字段非法 → 「无法确认 YAML 层决策」→ 相关路径拒绝。

export const configSourcePath = memoryDir => path.join(memoryDir, 'remote-policy.json');

function normalizeConfigSource(input) {
  // 写侧规范化：allowRemote 归一为 boolean（未声明=false）；remoteAuthorizations 未声明 → null（显式无声明），
  // 声明了则仅保留白名单路径 + boolean enabled 的条目（非法条目丢弃 = 拒绝语义）；llm 声明仅保留
  // 非敏感三字段（baseURL / apiKeyEnv 名 / allowCustomEndpoint），凭据值绝不入文件。
  const out = { allowRemote: input?.allowRemote === true, remoteAuthorizations: null, llm: null };
  const ra = input?.remoteAuthorizations;
  if (ra != null && typeof ra === 'object' && !Array.isArray(ra)) {
    const next = {};
    for (const [p, e] of Object.entries(ra)) {
      if (!REMOTE_PATHS.includes(p) || e == null || typeof e !== 'object' || Array.isArray(e) || typeof e.enabled !== 'boolean') continue;
      next[p] = { enabled: e.enabled };
    }
    out.remoteAuthorizations = next;
  }
  const llm = input?.llm;
  if (llm != null && typeof llm === 'object' && !Array.isArray(llm)) {
    const next = {};
    if (typeof llm.baseURL === 'string' && llm.baseURL) next.baseURL = llm.baseURL;
    if (typeof llm.apiKeyEnv === 'string' && llm.apiKeyEnv) next.apiKeyEnv = llm.apiKeyEnv;
    if (typeof llm.allowCustomEndpoint === 'boolean') next.allowCustomEndpoint = llm.allowCustomEndpoint;
    out.llm = next;
  }
  return out;
}

// 插件侧：apply 时实时重写事实源（原子替换）。返回 { ok, error? }；失败由调用方留痕，绝不抛出。
// M0-A-R5 (P0-01, I3 扩展)：撤销/收紧写入失败 → 「授权不可确认」态 ——
// 外审反例：renameSync EIO 注入 → 重写失败 → 旧事实源残留仍允许 → 子进程按残留放行。
// 语义：①审计流留痕 remote_policy_write_failed（目标路径 + 失败原因类别，调用方落盘）；
// ②持久标记文件 remote-policy.pending-revocation（紧邻事实源）→ resolveRuntimePolicy 对
//   「决策只能来自事实源」的路径一律拒绝（reason=policy-write-failed），直到重写成功清除标记；
// ③设置页 state.policyWriteFailed:true + console.error（宿主与用户可见）。
// 边界（如实声明）：已发出的网络请求不可撤回——本机制只阻断「此后」的授权判定；
// 非收紧（新增授权）写入失败不置标记：旧事实源最多维持原状（更严格方向），安全侧不劣化。
export const pendingRevocationPath = memoryDir => path.join(memoryDir, 'remote-policy.pending-revocation');
export const pendingRevocationForSource = sourceFile => path.join(path.dirname(sourceFile), 'remote-policy.pending-revocation');
// M0-A-R6 (B)：进程内授权写入失效态（模块级标志）——外审反例：事实源 rename EIO + 标记落盘 EIO
// 双写失败 → 盘上无 marker，旧实现「只以 marker 是否存在判断故障」→ 陈旧事实源继续放行。
// 语义：一旦本进程发生授权收紧写入失败（含标记自身写失败），本进程内事实源承载的路径视为不可确认
// → resolveRuntimePolicy 与持久标记同判拒绝，直到一次成功写入清除。宿主可见性（复用 R5 机制）：
// 审计流 remote_policy_write_failed + console.error + 设置页 policyWriteFailed。
// 边界（如实声明）：已发出的网络请求不可撤回——本机制只阻断「此后」的授权判定；跨进程传播仍依赖
// 持久标记（子进程无法感知宿主进程的内存态）；不对任意 OS 级故障提供无限保证（见 14-r6 报告边界节）。
let inProcessPolicyWriteFailure = false;
export const policyWriteFailureActive = () => inProcessPolicyWriteFailure; // 宿主设置页/审计复用
// 不可确认态判定 = 持久标记在场 ‖ 进程内授权写入失效态（B：不得仅以 marker 是否存在判断故障）。
const revocationUnconfirmed = (sourceFile) => {
  try { if (fs.existsSync(pendingRevocationForSource(sourceFile))) return true; } catch {}
  return inProcessPolicyWriteFailure;
};
// resolveRuntimePolicy 的 path 形参遮蔽 node:path —— 目录运算一律经模块级助手（防逐字踩坑）。
const dirOf = file => path.dirname(file);
const sameDir = (a, b) => path.resolve(a) === path.resolve(b);

// M0-A-R6 (A)：有效权限计算复用真实裁决规则 resolveRemotePolicy（settings 层缺席 = 纯事实源语义）。
// 全局禁远（LM_REMOTE_DISABLED）是运行时刹车，与「配置内容收紧与否」无关——比较期间临时摘除再恢复，
// 保证宿主带禁远 env 时收紧判定不被整体清零掩盖。
function effectiveAllowedPaths(body) {
  const config = { allowRemote: body?.allowRemote === true };
  const ra = body?.remoteAuthorizations;
  if (ra != null && typeof ra === 'object' && !Array.isArray(ra) && Object.keys(ra).length) config.remoteAuthorizations = ra;
  const allowed = new Set();
  const saved = process.env.LM_REMOTE_DISABLED;
  delete process.env.LM_REMOTE_DISABLED;
  try { for (const p of REMOTE_PATHS) if (resolveRemotePolicy(config, null, p).allowed) allowed.add(p); }
  finally { if (saved !== undefined) process.env.LM_REMOTE_DISABLED = saved; }
  return allowed;
}

export function writeConfigSource(memoryDir, yamlConfig) {
  const file = configSourcePath(memoryDir);
  const marker = pendingRevocationPath(memoryDir);
  const nextBody = normalizeConfigSource(yamlConfig);
  // M0-A-R6 (A)：收紧识别复用真实有效权限裁决规则（resolveRemotePolicy 语义）——
  // 比较「旧事实源解析出的各路径有效权限」与「新声明将产生的有效权限」，任何路径 允许→不允许 即收紧。
  // 外审反例：旧 allowRemote:true → 新 allowRemote:true + remoteAuthorizations.extract.enabled:false
  // （新式明确拒绝），旧实现按 declaredAllowedPaths 只数 enabled:true 条目 → tightening:false →
  // 撤销写入失败不置不可确认态 → 陈旧事实源继续放行。
  const before = readConfigSource(memoryDir);
  const beforeAllowed = before.valid ? effectiveAllowedPaths(before) : new Set();
  const afterAllowed = effectiveAllowedPaths(nextBody);
  const deniedPaths = [...beforeAllowed].filter((p) => !afterAllowed.has(p));
  const tightening = deniedPaths.length > 0;
  try {
    const body = { version: CONFIG_SOURCE_VERSION, generatedAt: new Date().toISOString(), ...nextBody };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file); // 原子替换：无撕裂窗口
    try { if (fs.existsSync(marker)) fs.rmSync(marker, { force: true }); } catch {} // 重写成功 → 清除不可确认态
    inProcessPolicyWriteFailure = false; // M0-A-R6 (B)：一次成功写入清除进程内授权失效态
    return { ok: true, tightening, deniedPaths, clearedPendingRevocation: true };
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 160);
    const category = String(error?.code ?? 'unknown');
    let pendingRevocation = false;
    if (tightening) {
      // M0-A-R6 (B)：收紧写入失败 → 同时置进程内授权失效态（先置位：即便标记落盘成功，
      // 本进程后续判定也走不可确认态直至成功写入——与「直到一次成功写入清除」语义一致）。
      inProcessPolicyWriteFailure = true;
      // 收紧写入失败：持久化「授权不可确认」标记（fail-closed；标记自身写失败也如实上报，绝不假装安全）
      try {
        fs.writeFileSync(marker, JSON.stringify({
          version: 1, pendingSince: new Date().toISOString(), target: file, category, deniedPaths, error: message,
        }) + '\n', { mode: 0o600 });
        pendingRevocation = true;
      } catch (markerError) {
        try { fs.appendFileSync(path.join(path.dirname(marker), 'log.jsonl'), JSON.stringify({ ts: new Date().toISOString(), op: 'remote_policy_write_failed', by: 'plugin:lm-memory', target: file, category: 'marker-write-failed', error: String(markerError?.message ?? markerError).slice(0, 120) }) + '\n'); } catch {}
      }
    }
    return { ok: false, error: message, category, tightening, deniedPaths, pendingRevocation };
  }
}

function validConfigSourceBody(parsed) {
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== CONFIG_SOURCE_VERSION) return false;
  if (typeof parsed.allowRemote !== 'boolean') return false;
  const ra = parsed.remoteAuthorizations;
  if (ra !== null && (ra == null || typeof ra !== 'object' || Array.isArray(ra))) return false;
  if (ra != null) {
    for (const [p, e] of Object.entries(ra)) {
      if (!REMOTE_PATHS.includes(p) || e == null || typeof e !== 'object' || Array.isArray(e) || typeof e.enabled !== 'boolean' || Object.keys(e).length !== 1) return false;
    }
  }
  const llm = parsed.llm;
  if (llm !== null && (llm == null || typeof llm !== 'object' || Array.isArray(llm))) return false;
  if (llm != null) {
    for (const [k, v] of Object.entries(llm)) {
      const ok = (k === 'baseURL' || k === 'apiKeyEnv') ? typeof v === 'string' && v.length > 0 : k === 'allowCustomEndpoint' && typeof v === 'boolean';
      if (!ok) return false;
    }
  }
  return true;
}

// 子进程侧：实时读取事实源。任何异常 → { valid:false }（调用方按 I3 fail-closed 处理，绝不缓存旧值）。
export function readConfigSource(memoryDir, env = process.env) {
  const file = typeof env.LM_POLICY_SOURCE === 'string' && path.isAbsolute(env.LM_POLICY_SOURCE)
    ? env.LM_POLICY_SOURCE : configSourcePath(memoryDir);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    return { valid: false, present: false, file, allowRemote: false, remoteAuthorizations: null, llm: null, error: `配置事实源不可读（${error?.code ?? error?.message ?? 'unknown'}）` };
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { return { valid: false, present: true, file, allowRemote: false, remoteAuthorizations: null, llm: null, error: '配置事实源不是合法 JSON' }; }
  if (!validConfigSourceBody(parsed))
    return { valid: false, present: true, file, allowRemote: false, remoteAuthorizations: null, llm: null, error: `配置事实源 schema 版本缺失、不受支持或字段非法（需要 ${CONFIG_SOURCE_VERSION}）` };
  return { valid: true, present: true, file, allowRemote: parsed.allowRemote, remoteAuthorizations: parsed.remoteAuthorizations, llm: parsed.llm ?? null, error: null };
}

// 子进程侧统一判定（server/viewer/extract-helper 消费）：settings.json 实时读 × 事实源实时读。
// M0-A-R4 (P0-01)：YAML 显式授权必须经可实时确认的可信事实源传递 —— settings 正常不存在时由
// 事实源承载 YAML 授权（③层）；settings 在场时按接管语义合并（声明即接管、未声明沿用事实源）。
// 历史 env（LM_REMOTE_PATHS / LM_REMOTE_ALLOWED）永不解释为当前 YAML（I1）。
// M0-A-R3 (P0-02)：任何配置异常（degraded）→ 全部远程路径拒绝，且绝不回退历史正向授权。
// M0-A-R5 (P0-02, I2 继承层)：项目 backend（LM_POLICY_SOURCE 指向主库）继承授权的关系事实源 = 主库——
// 判定必须**实时合并主库 settings 的明确决策**：项目独立决策（true/false 都是决策）独家裁决 →
// 主库 settings 明确决策（撤销/degraded → 继承路径拒绝；主库 YAML 允许 + 主 settings 未声明 → 沿用）→
// 主库 YAML（事实源）。项目独立 remoteAuthorizations 只覆盖自己声明的路径；未声明路径逐条继承。
// 主库目录 = 事实源文件所在目录（legacy 模式两者同库，走原语义，行为不变）。
// 继承拒绝/允许使用可区分 reason：authorized-inherited / inherited-denied / inherited-unconfirmed——
// 「主库撤销继承权限」与「项目独立授权」在审计流中不混淆。
// M0-A-R6 (C)：继承基线复用主库同一 resolveRemotePolicy 裁决（主事实源显式决策先于旧字段兼容层，
// 不在继承逻辑里重新实现旧字段放行规则）；(B)：不可确认态 = 持久标记 ‖ 进程内授权写入失效态。
export function resolveRuntimePolicy(memoryDir, path, env = process.env) {
  if (env.LM_REMOTE_DISABLED === '1') return { allowed: false, grantedBy: null, reason: 'remote-disabled' }; // ①层：全局禁远只收紧
  if (!REMOTE_PATHS.includes(path)) return { allowed: false, grantedBy: null, reason: 'unknown-path' }; // ⑥层：白名单外拒绝
  let state;
  try { state = readSettings(memoryDir); } catch { return { allowed: false, grantedBy: null, reason: 'settings-unreadable' }; }
  if (state.degraded === true) return { allowed: false, grantedBy: null, reason: 'settings-degraded' }; // ②层：异常配置全拒
  // I3：YAML 层决策必须实时确认 —— 事实源不可读/异常时，「正常不存在」态无法确认授权 → 拒绝。
  const source = readConfigSource(memoryDir, env);
  const sameVault = sameDir(dirOf(source.file), memoryDir);
  if (!sameVault) {
    // ===== R5 (P0-02)：项目 backend 继承裁决 =====
    // 项目独立 remoteAuthorizations（在场即裁决，true/false 都是决策）——只覆盖自己声明的路径。
    const projectDecision = state.present ? state.settings?.remoteAuthorizations?.[path] : null;
    if (projectDecision)
      return projectDecision.enabled === true
        ? { allowed: true, grantedBy: projectDecision.grantedBy ?? 'user-settings', reason: 'authorized' }
        : { allowed: false, grantedBy: null, reason: 'explicit-denied' };
    // 主库 settings 实时读（与事实源同目录；degraded/unreadable → 继承授权失效，fail-closed）
    let mainState = null;
    try { mainState = readSettings(dirOf(source.file)); }
    catch { mainState = { present: true, degraded: true, revision: null, settings: defaults(), grantedBy: null, error: 'unreadable' }; }
    if (mainState.degraded === true)
      return { allowed: false, grantedBy: null, reason: 'inherited-unconfirmed' };
    if (mainState.present === true) {
      const mainDecision = mainState.settings?.remoteAuthorizations?.[path];
      if (mainDecision)
        return mainDecision.enabled === true
          ? { allowed: true, grantedBy: mainDecision.grantedBy ?? 'user-settings', reason: 'authorized-inherited' }
          : { allowed: false, grantedBy: null, reason: 'inherited-denied' };
      if (path === 'extract') {
        // M0-A-R6 (C)：继承基线复用主库同一 resolveRemotePolicy 裁决（主 settings × 主事实源逐层合并）——
        // 主事实源 extract 显式决策（enabled:true/false 都是决策）先于旧字段 allowRemote 兼容层，
        // 不在继承逻辑里重新实现旧字段放行规则。外审反例：主 settings allowRemote:true（旧字段）+
        // 主 YAML remoteAuthorizations.extract.enabled:false → 主库自身 resolveRemotePolicy=explicit-denied，
        // 旧实现跳过事实源显式决策层、直接按旧字段放行 → authorized-inherited（裁决不一致）。
        // 主 settings 未声明本路径时旧字段接管语义保持：显式 false 仍拒绝（settingsOverrideOff）。
        const mainOnly = { allowRemote: mainState.settings.allowRemote === true };
        if (mainState.settings.remoteAuthorizations !== undefined) mainOnly.remoteAuthorizations = mainState.settings.remoteAuthorizations;
        const sourceExtract = source.valid ? source.remoteAuthorizations?.extract : null;
        const baseline = sourceExtract ? { allowRemote: mainOnly.allowRemote, remoteAuthorizations: { extract: sourceExtract } } : mainOnly;
        const inherited = resolveRemotePolicy(baseline, mainState, path);
        if (inherited.allowed)
          return { allowed: true, grantedBy: inherited.grantedBy, reason: inherited.grantedBy === 'explicit-config' ? 'authorized' : 'authorized-inherited' };
        // M0-A-R6 (B)：不可确认态（持久标记 ‖ 进程内授权写入失效态）——主 settings 自身可实时复现的
        // 允许已在上方放行，其余事实源承载决策一律拒绝（与主库自身 marker 语义一致）。
        if (revocationUnconfirmed(source.file))
          return { allowed: false, grantedBy: null, reason: 'policy-write-failed' };
        return { allowed: false, grantedBy: null, reason: 'inherited-denied' };
      }
    }
    // R5 (P0-01)/R6 (B)：授权不可确认态（撤销写入失败的持久标记 ‖ 进程内授权写入失效态）——
    // 事实源承载的路径一律拒绝（B：不得仅以 marker 是否存在判断故障）。
    if (revocationUnconfirmed(source.file))
      return { allowed: false, grantedBy: null, reason: 'policy-write-failed' };
    // 沿用主库 YAML（事实源逐路径决策 + allowRemote 兼容授予仅 extract；项目未声明时 YAML 允许即沿用）
    if (!source.valid && !state.present)
      return { allowed: false, grantedBy: null, reason: source.present ? 'config-source-invalid' : 'config-source-unavailable' };
    const config = { allowRemote: state.present ? state.settings.allowRemote === true : source.allowRemote };
    const raEntry = (state.present ? state.settings?.remoteAuthorizations?.[path] : undefined) ?? source.remoteAuthorizations?.[path];
    if (raEntry) config.remoteAuthorizations = { [path]: raEntry };
    return resolveRemotePolicy(config, state, path);
  }
  // ===== 主库自身 / legacy（同一库：settings 与事实源同目录）——R4 语义原样保留 =====
  // R5 (P0-01, I3 扩展)/R6 (B)：授权不可确认态 —— pending-revocation 标记在场或进程内授权写入
  // 失效态置位（撤销写入失败）→ 「决策只能来自事实源（陈旧）」的路径一律拒绝；
  // settings 自身可实时复现同一允许则不受影响。
  if (revocationUnconfirmed(source.file)) {
    const settingsOnly = { allowRemote: state.present ? state.settings.allowRemote === true : false };
    if (state.present && state.settings.remoteAuthorizations !== undefined) settingsOnly.remoteAuthorizations = state.settings.remoteAuthorizations;
    if (!resolveRemotePolicy(settingsOnly, state, path).allowed)
      return { allowed: false, grantedBy: null, reason: 'policy-write-failed' };
  }
  if (!source.valid && !state.present)
    return { allowed: false, grantedBy: null, reason: source.present ? 'config-source-invalid' : 'config-source-unavailable' };
  // ②层 × ③层合并（与插件侧 mergeConfig 逐字段对齐）：settings 在场 → allowRemote 独占（YAML 不穿透）；
  // remoteAuthorizations 声明即接管（含空对象）、未声明沿用事实源声明。
  const config = { allowRemote: state.present ? state.settings.allowRemote === true : source.allowRemote };
  const remoteAuthorizations = state.settings.remoteAuthorizations ?? (source.remoteAuthorizations ?? undefined);
  if (remoteAuthorizations !== undefined) config.remoteAuthorizations = remoteAuthorizations;
  return resolveRemotePolicy(config, state, path);
}
