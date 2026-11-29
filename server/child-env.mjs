// M0-A (R2-3, ADR-0001 §3)：子进程最小环境白名单 —— 单一事实源。
// projectServerEnv（插件→项目 server）、spawnHelperJob（server→提炼 helper）、
// viewer→server spawn 全部经此构造；白名单外变量一律剥离（含 HOME/USERPROFILE 与一切 *_KEY）。
// 必留：PATH（可执行解析）、SystemRoot（Windows CRT/网络栈）、LM_EMBED_CACHE（模型缓存锚点）、
//       LM_LLM_BASE / LM_LLM_MODEL（显式 LLM 覆盖，无凭据）。
// 调用方注入：LM_MEMORY_DIR / LM_JOB_OWNER / LM_VIEWER_STARTUP_KEY 等（set）。
// 条件留：keyEnv —— 仅 allowRemote 且键名合法且宿主进程自身未禁远时按名转发值。
// fail-closed：不允许远程 → 显式注入 LM_REMOTE_DISABLED=1；宿主自身被禁远 → 子进程必被禁远、凭据一律不透传。
const KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BASE_KEYS = ["PATH", "SystemRoot", "LM_EMBED_CACHE", "LM_LLM_BASE", "LM_LLM_MODEL"];

export function childEnv(processEnv, { allowRemote = false, keyEnv, embed, forward = [], set = {} } = {}) {
  const env = {};
  for (const key of [...BASE_KEYS, ...forward])
    if (typeof processEnv[key] === "string") env[key] = processEnv[key];
  for (const [key, value] of Object.entries(set))
    if (value !== undefined) env[key] = value;
  if (embed !== undefined) env.LM_EMBED = embed ? "1" : "0"; // 显式开关覆盖继承值（嵌入关即 0，不猜宿主任意值）
  const disabled = !allowRemote || processEnv.LM_REMOTE_DISABLED === "1";
  if (disabled) {
    env.LM_REMOTE_DISABLED = "1";
  } else if (typeof keyEnv === "string" && KEY_ENV_RE.test(keyEnv) && typeof processEnv[keyEnv] === "string") {
    env[keyEnv] = processEnv[keyEnv]; // 仅按显式声明的变量名转发值；凭据值不进任何日志/审计
  }
  return env;
}
