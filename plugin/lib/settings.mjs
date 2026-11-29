// Plugin-owned switches that the Settings page can change without editing YAML.
// The file wins over cordis config only when it exists, so an untouched install
// keeps behaving exactly like its declared config.
// M0-A (ADR-0001)：任何配置异常（缺失/损坏/读取失败/未知版本）→ 远程授权一律按禁止处理（fail-closed）。
import fs from 'node:fs';
import path from 'node:path';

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
    if (error.code === 'ENOENT') return { present: false, degraded: false, settings: defaults(), grantedBy: null, error: null };
    // M0-A：读取异常（权限/EIO）原是唯一 fail-open 分支（design-material §3 实锤）——现按 degraded fail-closed：
    // 接管为默认值（全关）且 mergeConfig 强制 allowRemote:false，绝不回落 cordis config 隐式放行。
    return { present: true, degraded: true, settings: defaults(), grantedBy: null, error: `无法读取 ${file}（已按默认值运行，远程默认禁止）` };
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { return { present: true, degraded: false, settings: defaults(), grantedBy: null, error: 'settings.json 不是合法 JSON，已按默认值运行' }; }
  // M0-A：schema 版本校验 —— 缺失或 ≠SETTINGS_VERSION 一律按损坏处理（fail-closed），为未来迁移留显式分支。
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== SETTINGS_VERSION)
    return { present: true, degraded: false, settings: defaults(), grantedBy: null, error: `settings.json schema 版本缺失或不受支持（需要 ${SETTINGS_VERSION}），已按默认值运行` };
  const { fields, value } = validate(parsed);
  if (Object.keys(fields).length) return { present: true, degraded: false, settings: defaults(), grantedBy: null, error: `settings.json 字段无效：${Object.keys(fields).join('、')}` };
  // M0-A (ADR-0001 §2)：授权来源 grantedBy —— allowRemote:true 且无来源标记的旧文件按 legacy-settings 迁移（继续有效并保留字段）；
  // 设置页保存写 user-settings；cordis YAML 显式 true 在 settings 缺失时由 resolveRemotePolicy 判为 explicit-config。
  const grantedBy = value.allowRemote === true
    ? (typeof parsed.grantedBy === 'string' && GRANTED_BY.includes(parsed.grantedBy) ? parsed.grantedBy : 'legacy-settings')
    : null;
  return { present: true, degraded: false, settings: { ...defaults(), ...value, ...(grantedBy ? { grantedBy } : {}) }, grantedBy, error: null };
}

// M0-A (T3)：旧授权迁移落盘 —— v0.19.8 旧文件 allowRemote:true 无来源标记 → grantedBy:'legacy-settings' 原子写回。
// 原子写（tmp+rename）；幂等（已带合法标记即跳过，重复调用零写盘零副作用）；可审计（auditSink 事件 remote_policy_migrated）。
// readSettings 保持只读（读时推断不落盘），迁移是显式动作：损坏/未知版本/非 true 一律不迁移（不得把默认生成值洗白）。
export function migrateLegacyGrant(memoryDir, auditSink = null) {
  const file = settingsPath(memoryDir);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { migrated: false, reason: 'absent-or-unreadable' }; }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { migrated: false, reason: 'corrupt' }; }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== SETTINGS_VERSION)
    return { migrated: false, reason: 'schema-version-unsupported' };
  if (parsed.allowRemote !== true) return { migrated: false, reason: 'no-legacy-grant' }; // 默认生成值/显式 false 均不构成历史授权
  if (typeof parsed.grantedBy === 'string' && GRANTED_BY.includes(parsed.grantedBy)) return { migrated: false, reason: 'already-tagged' };
  const next = { ...parsed, grantedBy: 'legacy-settings', migratedAt: new Date().toISOString() };
  try {
    fs.mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file); // 原子替换：无撕裂窗口
  } catch (error) { return { migrated: false, reason: `write-failed:${String(error?.message ?? error).slice(0, 60)}` }; }
  try { auditSink?.('remote_policy_migrated', { grantedBy: 'legacy-settings', path: 'settings.json' }); } catch {}
  return { migrated: true };
}

export function saveSettings(memoryDir, input) {
  const current = readSettings(memoryDir).settings;
  const { fields, value } = validate(input);
  if (Object.keys(fields).length) return { ok: false, error: 'invalid', fields };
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
  // M0-A (R1-2)：分路径授权 —— 本次提供则以本次为准（设置页显式保存），未提供沿用现有；
  // 本次新开启且无来源标记的条目补 user-settings/grantedAt（不得把默认生成值自动洗白为授权）。
  const ra = value.remoteAuthorizations ?? current.remoteAuthorizations;
  if (ra !== undefined)
    next.remoteAuthorizations = Object.fromEntries(Object.entries(ra).map(([p, e]) => [
      p,
      e.enabled && !e.grantedBy ? { ...e, grantedBy: 'user-settings', grantedAt: e.grantedAt ?? new Date().toISOString() } : e,
    ]));
  try {
    fs.mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
    const file = settingsPath(memoryDir);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) { return { ok: false, error: `无法写入设置：${error?.message ?? error}`, fields: {} }; }
  return { ok: true, settings: next };
}

// Only the switches above are taken from the file; everything else (llm,
// viewer port, memoryDir…) stays exactly as configured.
export function mergeConfig(config, state) {
  if (!state.present) return config;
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
// 优先级（T1 六条）：① 全局禁远 LM_REMOTE_DISABLED=1 优先于一切分路径允许（含 extract）；
// ② degraded 一律禁止；③ extract 路径 = 旧字段 allowRemote===true 或 remoteAuthorizations.extract；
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

// 子进程侧（server/viewer）：插件经 LM_REMOTE_PATHS 传递的显式授权正向通道（YAML 声明，插件已按 settings 接管语义合成）。
// 无 LM_REMOTE_PATHS 或为空 → 无 YAML 侧授权（settings.json 仍可独立授予，见 resolveRuntimePolicy）。
export function envRemoteAuthorizations(env = process.env) {
  const paths = String(env.LM_REMOTE_PATHS || '').split(',').map(s => s.trim()).filter(p => REMOTE_PATHS.includes(p));
  const config = {};
  if (paths.includes('extract')) config.allowRemote = true;
  const others = paths.filter(p => p !== 'extract');
  if (others.length) config.remoteAuthorizations = Object.fromEntries(others.map(p => [p, { enabled: true }]));
  return Object.keys(config).length ? config : null;
}

// 子进程侧统一判定（server/viewer 消费）：settings.json 实时读（撤销即时生效）× LM_REMOTE_PATHS 正向通道合成。
// 不消费历史 LM_REMOTE_ALLOWED——env 残留不构成放行（T5）。
export function resolveRuntimePolicy(memoryDir, path, env = process.env) {
  if (env.LM_REMOTE_DISABLED === '1') return { allowed: false, grantedBy: null, reason: 'remote-disabled' };
  let state;
  try { state = readSettings(memoryDir); } catch { return { allowed: false, grantedBy: null, reason: 'settings-unreadable' }; }
  if (state.degraded === true) return { allowed: false, grantedBy: null, reason: 'settings-degraded' };
  const config = { ...(envRemoteAuthorizations(env) ?? {}) };
  if (state.present && state.settings.allowRemote === true) config.allowRemote = true;
  if (state.settings.remoteAuthorizations) config.remoteAuthorizations = { ...state.settings.remoteAuthorizations, ...(config.remoteAuthorizations ?? {}) };
  return resolveRemotePolicy(config, state, path);
}
