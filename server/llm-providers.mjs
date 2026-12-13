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

// ===== M0-A-R3（需求8 / 矩阵 M10）+ R4（P1-04, 不变量 I2/I6）：凭据-端点绑定 =====
// 可信绑定表 = PROVIDER_MAP（provider → baseURL → apiKeyEnv 一一对应）。
// 一个凭据值只允许发往：
//   ① 其绑定的可信端点（trusted）；
//   ② 显式 loopback（127.0.0.1 / localhost / [::1]，标准 URL 解析）—— 测试 stub / 本机网关例外，端点来源
//      （job.llm.baseURL 或 LM_LLM_BASE env）本身就是显式声明，文档化于 docs/m0-a/05-credential-inventory §R3；
//   ③ 「当前可信配置」（事实源 remote-policy.json 的 llm 声明）显式 allowCustomEndpoint:true 的自定义端点
//      + 匹配的自定义凭据 —— M0-A-R4：声明只能来自当前可信配置；job 内声明/历史 env 绝不构成授权
//     （旧 Job 不得借历史声明创建新授权，I2）。
// 硬拒绝（无论是否声明）：
//   · 可信 provider 凭据发往其绑定端点之外的非 loopback 端点（凭据-端点不匹配组合，矩阵 M10）；
//   · 非 loopback 自定义端点使用 http（P1-04：默认必须 HTTPS，标准 URL 解析判定）；
//   · 端点不是合法 http(s) URL。
// 本函数只约束「哪个凭据可以去哪个端点」；远程授权仍由分路径 gate 单独判定（I6）。
export function isLoopbackBaseURL(baseURL) {
  let u;
  try { u = new URL(String(baseURL ?? "")); } catch { return false; }
  return (u.protocol === "http:" || u.protocol === "https:") && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(u.hostname);
}

export function resolveEndpointBinding({ baseURL, apiKeyEnv, configLlm = null }) {
  const base = String(baseURL ?? "");
  const keyEnv = String(apiKeyEnv ?? "");
  let u;
  try { u = new URL(base); } catch { return { ok: false, binding: null, reason: "endpoint-url-invalid" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, binding: null, reason: "endpoint-protocol-unsupported" };
  const trusted = Object.entries(PROVIDER_MAP).find(([, v]) => v.baseURL === base);
  if (trusted) {
    if (trusted[1].apiKeyEnv === keyEnv) return { ok: true, binding: "trusted", provider: trusted[0] };
    return { ok: false, binding: null, reason: "credential-endpoint-mismatch", provider: trusted[0] }; // 可信端点 + 不匹配凭据
  }
  if (isLoopbackBaseURL(base)) return { ok: true, binding: "loopback" }; // 显式声明（端点必须出现在配置/env 中才可能被解析）的测试例外
  const trustedKey = Object.values(PROVIDER_MAP).some(v => v.apiKeyEnv === keyEnv);
  if (trustedKey) return { ok: false, binding: null, reason: "credential-endpoint-mismatch" }; // M10 核心：可信凭据 → 非绑定端点：一律拒绝（声明也不得导向）
  // 自定义端点：以「当前可信配置」声明为准（configLlm = 事实源 llm 块）。P1-04：非 loopback 默认 HTTPS。
  const declared = configLlm != null && typeof configLlm === "object"
    && configLlm.allowCustomEndpoint === true && configLlm.baseURL === base;
  if (!declared) return { ok: false, binding: null, reason: "undeclared-custom-endpoint" }; // job/历史声明不再构成授权（I2）
  if (u.protocol !== "https:") return { ok: false, binding: null, reason: "custom-endpoint-insecure" }; // 默认 HTTPS
  // M0-A-R5 (P1-03, I2/I6)：绑定 = 当前可信配置的 endpoint + keyEnv 成对声明 —— 缺失字段拒绝，
  // 绝不从历史 Job 的自选凭据补足（旧 Job 不得借缺失声明把任意凭据带进声明端点）。
  if (typeof configLlm.apiKeyEnv !== "string" || !configLlm.apiKeyEnv)
    return { ok: false, binding: null, reason: "custom-endpoint-keyenv-missing" };
  if (configLlm.apiKeyEnv !== keyEnv)
    return { ok: false, binding: null, reason: "credential-endpoint-mismatch" }; // 声明端点 + 不匹配凭据
  return { ok: true, binding: "declared-custom" };
}
