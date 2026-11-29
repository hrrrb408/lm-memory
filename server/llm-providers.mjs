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
