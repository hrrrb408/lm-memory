// M0-A：提炼/复核 LLM provider 映射单一事实源 ——
// extract-helper（BASE/KEY_ENV 解析）与 memory-server（spawnHelperJob 的 keyEnv 解析）共用，防两份映射漂移。
export const PROVIDER_MAP = {
  "zai-coding-cn": { baseURL: "https://open.bigmodel.cn/api/coding/paas/v4", apiKeyEnv: "ZAI_CODING_CN_API_KEY" },
  "deepseek-official": { baseURL: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY" },
  "deepseek-api-key": { baseURL: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY" },
  "agnes": { baseURL: "https://apihub.agnes-ai.com/v1", apiKeyEnv: "AGNES_API_KEY" },
};

// job 的 keyEnv 解析优先级（与 helper 旧逻辑一致）：llm.apiKeyEnv 显式 > 会话 provider 映射 > 默认 ZAI。
export function resolveJobKeyEnv(job) {
  if (job?.llm?.apiKeyEnv) return String(job.llm.apiKeyEnv);
  if (job?.sessionModel && PROVIDER_MAP[job.sessionModel.provider]) return PROVIDER_MAP[job.sessionModel.provider].apiKeyEnv;
  return "ZAI_CODING_CN_API_KEY";
}

// ===== M0-A-R3（需求8 / 矩阵 M10）：凭据-端点绑定 =====
// 可信绑定表 = PROVIDER_MAP（provider → baseURL → apiKeyEnv 一一对应）。
// 一个凭据值只允许发往：
//   ① 其绑定的可信端点（trusted）；
//   ② 显式声明的 loopback（127.0.0.1 / localhost / [::1]）—— 测试 stub / 本机网关例外，端点来源
//      （job.llm.baseURL 或 LM_LLM_BASE env）本身就是显式声明，文档化于 docs/m0-a/05-credential-inventory §R3；
//   ③ 显式声明 allowCustomEndpoint:true 的自定义端点 + 自定义凭据（job.llm 来自 cordis config.llm 原样透传，
//      声明即用户显式责任）。
// 硬拒绝（无论是否声明）：可信 provider 凭据发往其绑定端点之外的非 loopback 端点（凭据-端点不匹配组合，
// 矩阵 M10）。job 里的变量名与端点本身不构成凭据使用授权（远程授权仍由分路径 gate 单独判定）；
// 本函数只约束「哪个凭据可以去哪个端点」。
const LOOPBACK_RE = /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?([/?#]|$)/i;

export function isLoopbackBaseURL(baseURL) {
  return LOOPBACK_RE.test(String(baseURL ?? ""));
}

export function resolveEndpointBinding({ baseURL, apiKeyEnv, allowCustomEndpoint = false }) {
  const base = String(baseURL ?? "");
  const keyEnv = String(apiKeyEnv ?? "");
  const trusted = Object.entries(PROVIDER_MAP).find(([, v]) => v.baseURL === base);
  if (trusted) {
    if (trusted[1].apiKeyEnv === keyEnv) return { ok: true, binding: "trusted", provider: trusted[0] };
    return { ok: false, binding: null, reason: "credential-endpoint-mismatch", provider: trusted[0] }; // 可信端点 + 不匹配凭据
  }
  if (isLoopbackBaseURL(base)) return { ok: true, binding: "loopback" }; // 显式声明（端点必须出现在配置/env 中才可能被解析）的测试例外
  const trustedKey = Object.values(PROVIDER_MAP).some(v => v.apiKeyEnv === keyEnv);
  if (trustedKey) return { ok: false, binding: null, reason: "credential-endpoint-mismatch" }; // 可信凭据 → 非绑定端点：一律拒绝
  if (allowCustomEndpoint === true) return { ok: true, binding: "declared-custom" }; // 显式声明的自定义端点 + 自定义凭据
  return { ok: false, binding: null, reason: "undeclared-custom-endpoint" };
}
