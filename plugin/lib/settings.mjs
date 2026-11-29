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
  // M0-A：degraded（settings 文件读取异常）强制收回远程授权 —— fail-closed 双保险（默认值本身已全关）。
  if (state.degraded) merged.allowRemote = false;
  return merged;
}

// M0-A (ADR-0001 §1/§4)：唯一远程授权判定入口 —— legacy / project 两模式共用一套语义，默认禁止（fail-closed）。
// 显式授权 = config.allowRemote === true（settings.json 接管后含 grantedBy 来源；cordis YAML 显式 true 判为 explicit-config）。
// 配置异常（degraded）→ 一律禁止；其余路径（conflictReview/profile/dream/embed/viewerRemote）
// 旧字段不映射，需 remoteAuthorizations 显式开启（本版未开放）——白名单外路径一律拒绝，防新路径漏治理。
export function resolveRemotePolicy(config, state = null, path = 'extract') {
  if (path !== 'extract') return { allowed: false, grantedBy: null, reason: 'path-requires-remoteAuthorizations' };
  if (state?.degraded === true) return { allowed: false, grantedBy: null, reason: 'settings-degraded' };
  if (config?.allowRemote !== true) return { allowed: false, grantedBy: null, reason: 'no-explicit-grant' };
  return { allowed: true, grantedBy: state?.present && state.grantedBy ? state.grantedBy : 'explicit-config', reason: 'authorized' };
}
