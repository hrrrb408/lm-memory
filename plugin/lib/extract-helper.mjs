#!/usr/bin/env node
// dsh-lm-capture 提炼助手 v0.15：独立进程，读任务文件 → LLM 提炼 → 产出候选 → 删任务。
// v0.15 结构性变更（外审 §5）：本进程不再拥有任何数据库写权限——
// 旧版直连 SQLite INSERT（旧 schema、无凭据拦截、无嵌入/current.md/热流/图谱），
// 与 MCP 写入口行为不一致。现在只把候选追加到 pending-memories.jsonl，
// 由 lm-memory server 的统一提交入口（commitMemoryTx）消费：凭据拦截、查重、
// 嵌入、索引、图谱、热流全部同路径。
// job.json: { sessionId, date, cwd, texts: [用户原始发言...], llm?, sessionModel? }
import fs from "node:fs";
import { assertLease } from "../../server/job-lease.mjs";
import { encodeJobKey } from "../../server/recall-utils.mjs"; // FIX-3：结构化任务键
import { appendQueue } from "../../server/file-lock.mjs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createEvidenceFoundation, evidenceContentHash } from "../../server/evidence-foundation.mjs"; // II-P2 P2-FIX-1：只读连接上的权威读函数（effectiveRevoked/getEvidence）+ 同源输入哈希公式
let rFound = null; // 权威读函数实例（消费校验时初始化；每次模型请求前的撤销复核复用）
import { checkSecret, filterTextsForLLM } from "../../server/guards.mjs";

const jobPath = process.argv[2];
if (!jobPath || !fs.existsSync(jobPath)) { console.error("usage: extract-helper.mjs <job.json>"); process.exit(1); }
const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
const MEM_DIR = process.env.LM_MEMORY_DIR || path.join(os.homedir(), ".lm-memory");
// M0-B B-B（I-D）：spawn 快照绑定代次——LM_JOB_EPOCH 由 server claim 后注入；NaN → undefined → 候选无 epoch 字段 → 消费端隔离（R-1），不直通。
// II-P2 最终纠偏③：解析上移至消费校验之前——消费前验证 owner/epoch/有效租约（外审纠偏令 §三）需要本值。
const JOB_EPOCH = Number.parseInt(process.env.LM_JOB_EPOCH, 10);
const LOG = path.join(MEM_DIR, "log.jsonl");
const CANDIDATES = path.join(MEM_DIR, "pending-memories.jsonl");
const audit = (op, data = {}) => {
  try { fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), op, by: "extract-helper", ...data }) + "\n"); } catch {}
};

// ---------- II-P2 P2-G3 消费端校验（P2-FIX-1 权威绑定深化 + P2-FIX-2 协议版本判定） ----------
// 协议判定（P2-FIX-2）：'ii-p2' 缺 inputSnapshot = 损坏 fail-closed；inputSnapshot 在场但 protocol 非 ii-p2 = 形态不一致拒；
// 无 protocol 且无 inputSnapshot = 真正历史旧协议任务（既有行为跳过）。
if (job.protocol === 'ii-p2' && !job.inputSnapshot) {
  audit("helper_input_rejected", { sessionId: job.sessionId, reason: "protocol_ii_p2_missing_input_snapshot" });
  console.error(`[extract] ${job.sessionId}: ii-p2 任务缺输入快照标记（损坏），拒绝提炼（job 保留）`);
  process.exit(3);
}
if (job.inputSnapshot && job.protocol !== 'ii-p2') {
  audit("helper_input_rejected", { sessionId: job.sessionId, reason: "protocol_shape_inconsistent" });
  console.error(`[extract] ${job.sessionId}: 快照标记与协议版本形态不一致，拒绝提炼（job 保留）`);
  process.exit(3);
}
if (job.inputSnapshot && typeof job.inputSnapshot === "object") {
  // ①实际输入字节哈希（含 previousMemories 绑定——与 Server 公式一致，P2-FIX-1.7）：非最终 prompt 字节哈希（LLM prompt 由 filter/窗口规则在消费时确定性构造，转换哈希另见 helper_input_transformed 审计）
  const calc = createHash("sha256").update(`lm-inputs-v1\u0000${JSON.stringify(job.texts ?? [])}`, "utf8").digest("hex"); // P2-FIX-1.7 最终裁决：ii-p2 不提供 previousMemories（公式与 Server 同源）
  if (calc !== job.inputSnapshot.inputsHash) {
    audit("helper_input_rejected", { sessionId: job.sessionId, reason: "inputs_hash_mismatch", declared: String(job.inputSnapshot.inputsHash).slice(0, 12), computed: calc.slice(0, 12) });
    console.error(`[extract] ${job.sessionId}: 接收输入字节与快照声明不一致（tamper 或损坏），拒绝提炼（job 保留）`);
    process.exit(3);
  }
  // ②完整权威 manifest 行校验（P2-FIX-1.1/1.2：不只 manifest_hash——task/epoch/snapshot 绑定逐一验证）
  try {
    const rdb = new DatabaseSync(path.join(MEM_DIR, "memory.db"), { readOnly: true });
    const jobKey = encodeJobKey(String(job.sessionId), String(job.rev)); // 结构化任务键单一事实源（与 Server 同源）
    const man = rdb.prepare("SELECT job_id, epoch, snapshot_id, scope, entries, manifest_hash FROM trusted_manifests WHERE job_id=? AND epoch=?").get(jobKey, Number(job.inputSnapshot.epoch ?? -1));
    if (!man || man.manifest_hash !== job.inputSnapshot.manifestHash) {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "manifest_missing_or_mismatch" });
      console.error(`[extract] ${job.sessionId}: 权威 manifest 缺失或不匹配，拒绝提炼（job 保留）`);
      process.exit(3);
    }
    // ②a 外审微调 B.2：manifest epoch 必须与可信 JOB_EPOCH 一致——跨代次自洽伪装（快照 epoch/manifest_hash
    // 抄伪造行）不得放行：manifest 行自身 epoch 绑定执行身份代次（LM_JOB_EPOCH 由 server claim 注入为可信值）。
    if (Number(man.epoch) !== (Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : NaN)) {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "manifest_epoch_mismatch", manifestEpoch: Number(man.epoch), jobEpoch: Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : null });
      console.error(`[extract] ${job.sessionId}: 权威 manifest epoch 与可信 JOB_EPOCH 不一致（跨代次伪装），拒绝提炼（job 保留）`);
      process.exit(3);
    }
    if (man.snapshot_id !== job.inputSnapshot.snapshotId) {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "snapshot_mismatch", declared: String(job.inputSnapshot.snapshotId).slice(0, 12), authority: String(man.snapshot_id).slice(0, 12) });
      console.error(`[extract] ${job.sessionId}: 快照身份与权威记录不一致，拒绝提炼（job 保留）`);
      process.exit(3);
    }
    // ②b 可信协议登记的 scope 与执行身份验证（外审纠偏令 §三）：scope 双端一致且为可信登记值；
    // 消费前验证 owner/epoch/有效租约（BCR-1 统一租约权威——租约过期/被接管/历史隔离代次不得消费输入）。
    if (String(man.scope) !== String(job.inputSnapshot.scope ?? "") || String(man.scope) !== "extract") {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "manifest_scope_mismatch", authority: String(man.scope), declared: String(job.inputSnapshot.scope ?? "") });
      console.error(`[extract] ${job.sessionId}: 权威 manifest scope 与任务声明不一致，拒绝提炼（job 保留）`);
      process.exit(3);
    }
    try {
      // 外审 TD-P2-02：ii-p2 必须具备完整可信执行身份——assertLease 的 standalone 无 owner 例外
      //（历史已冻结 job-lease.mjs，不重开 M0-B）不适用于新协议：owner/epoch 缺失即拒绝（fail-closed）。
      // 旧协议不经过本块（消费校验仅在 inputSnapshot 配对在场时执行）——恢复行为不变。
      if (!process.env.LM_JOB_OWNER || !Number.isInteger(JOB_EPOCH)) {
        audit("helper_input_rejected", { sessionId: job.sessionId, reason: "ii_p2_execution_identity_missing", owner: String(process.env.LM_JOB_OWNER ?? "").slice(0, 12), epoch: Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : null });
        console.error(`[extract] ${job.sessionId}: ii-p2 执行身份不完整（owner/epoch 缺失），拒绝提炼（job 保留）`);
        process.exit(3);
      }
      assertLease(path.join(MEM_DIR, "memory.db"), String(job.sessionId), String(job.rev), process.env.LM_JOB_OWNER ?? null, Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : undefined);
    } catch (leaseErr) {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "lease_invalid_at_consume", owner: String(process.env.LM_JOB_OWNER ?? "").slice(0, 12), epoch: Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : null, error: String(leaseErr.message || leaseErr).slice(0, 80) });
      console.error(`[extract] ${job.sessionId}: 消费前租约验证失败（owner/epoch/租约有效性），拒绝提炼（job 保留）`);
      process.exit(3);
    }
    // ③P2-FIX-1.3 + 外审纠偏令 §一：实际冻结输入（job.texts）与权威 input_hash 的对账采用「权威 position 映射」——
    // manifest entries 规范编码按 identity 升序，与 job.texts 发言顺序解耦；旧实现按数组下标逐位对齐，
    // 两序相反时必然错配（外审真实 SQLite 实验：不同文本规范排序相反 → exit 3）。
    // 现校验 position 完整性/唯一性/边界后按 entry.position 对账发言顺序下标；job.texts 不重排（保持原发言顺序）。
    rFound = createEvidenceFoundation(rdb); // 只读连接上的读函数（effectiveRevoked/getEvidence；写函数不会被调用）
    const manEntries = JSON.parse(man.entries);
    const jobInputHashes = (job.texts ?? []).map((t) => evidenceContentHash(t)); // 与 capture 端同源公式（纯 sha256，单一事实源）
    if (manEntries.length !== jobInputHashes.length) {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "entries_count_mismatch", authority: manEntries.length, received: jobInputHashes.length });
      process.exit(3);
    }
    const seenPositions = new Set();
    for (const en of manEntries) {
      const pos = en.position;
      if (!Number.isInteger(pos) || pos < 0 || pos >= jobInputHashes.length) {
        audit("helper_input_rejected", { sessionId: job.sessionId, reason: "position_out_of_range", position: String(pos), entries: manEntries.length, texts: jobInputHashes.length });
        console.error(`[extract] ${job.sessionId}: 权威 position 越界或缺失（完整性/边界校验），拒绝提炼（job 保留）`);
        process.exit(3);
      }
      if (seenPositions.has(pos)) {
        audit("helper_input_rejected", { sessionId: job.sessionId, reason: "position_duplicate", position: pos });
        console.error(`[extract] ${job.sessionId}: 权威 position 重复（唯一性校验），拒绝提炼（job 保留）`);
        process.exit(3);
      }
      seenPositions.add(pos);
      if (en.input_hash !== jobInputHashes[pos]) {
        audit("helper_input_rejected", { sessionId: job.sessionId, reason: "input_hash_position_mismatch", position: pos, identity: String(en.identity).slice(0, 12) });
        console.error(`[extract] ${job.sessionId}: 输入哈希按权威 position 对账不一致，拒绝提炼（job 保留）`);
        process.exit(3);
      }
      const row = rFound.getEvidence(en.identity);
      if (!row || row.content_hash !== en.content_hash) {
        audit("helper_input_rejected", { sessionId: job.sessionId, reason: "content_binding_mismatch", position: pos, identity: String(en.identity).slice(0, 12) });
        process.exit(3);
      }
      const eff = rFound.effectiveRevoked(en.identity);
      if (eff.revoked) { // P2-FIX-1⑥：manifest 建立后来源撤销（含 alias 继承）→ 消费端拒绝
        audit("helper_input_rejected", { sessionId: job.sessionId, reason: "evidence_revoked", position: pos, identity: String(en.identity).slice(0, 12), via: String(eff.via ?? "").slice(0, 12) });
        console.error(`[extract] ${job.sessionId}: 权威输入已撤销（含继承），拒绝提炼（job 保留）`);
        process.exit(3);
      }
    }
    if (seenPositions.size !== manEntries.length) { // 双射防御（唯一性+边界+数量相等已蕴涵；显式断言防未来演化）
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "position_incomplete", covered: seenPositions.size, entries: manEntries.length });
      process.exit(3);
    }
    rdb.close();
    audit("helper_input_consumed", { sessionId: job.sessionId, inputsHash: String(job.inputSnapshot.inputsHash).slice(0, 16), snapshotId: String(job.inputSnapshot.snapshotId).slice(0, 12), manifestHash: String(man.manifest_hash).slice(0, 12), entries: manEntries.length, texts: (job.texts || []).length, note: "inputsHash=冻结任务输入绑定，非最终 prompt 字节哈希" }); // 模型替身/真实链路共用的接收字节记录
  } catch (e) {
    audit("helper_input_rejected", { sessionId: job.sessionId, reason: "manifest_check_failed", error: String(e.message || e).slice(0, 80) });
    process.exit(3);
  }
} // 模型替身/真实链路共用的接收字节记录（inputsHash=冻结任务输入绑定，非最终 prompt 字节哈希）

// 外审 TD-P2-01：协议登记三态收口——confirmed legacy（查询成功且无登记：旧协议兼容放行）/
// confirmed ii-p2（登记或快照在场：权威路径）/ unknown（查询异常：权威状态无法确认——不得获得
// 旧协议自动放行资格，fail-closed 拒绝；故障解除后 job 保留可重跑）。真实合法历史旧任务兼容保留
//（正常生产环境权威表存在且无登记行）。
if (!job.inputSnapshot) {
  let rdbDg = null;
  try {
    rdbDg = new DatabaseSync(path.join(MEM_DIR, "memory.db"), { readOnly: true });
    const jobKeyDg = encodeJobKey(String(job.sessionId), String(job.rev));
    // P3-FIX-2（外审源码审查项）：Helper 与 Server 对 extract_jobs.protocol 的权威判断统一——
    // 账本登记 protocol='ii-p2' 但 manifest 行缺失 → 不得当作合法历史旧协议放行（fail-closed）。
    const protoRowDg = rdbDg.prepare("SELECT protocol FROM extract_jobs WHERE session_id=? AND revision=?").get(String(job.sessionId), String(job.rev));
    if (protoRowDg && protoRowDg.protocol === 'ii-p2') {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "protocol_authority_ii_p2_missing_manifest", jobKey: String(jobKeyDg).slice(0, 12) });
      console.error(`[extract] ${job.sessionId}: 账本登记 ii-p2 但 manifest 缺失——不得按旧协议放行（与 Server 判定统一），拒绝提炼（job 保留）`);
      process.exit(3);
    }
    const gateRow = rdbDg.prepare("SELECT 1 FROM trusted_manifests WHERE job_id=? LIMIT 1").get(jobKeyDg);
    if (gateRow) {
      audit("helper_input_rejected", { sessionId: job.sessionId, reason: "protocol_downgrade_rejected", jobKey: String(jobKeyDg).slice(0, 12) });
      console.error(`[extract] ${job.sessionId}: 权威登记在场但协议字段缺失——不得降级为历史旧协议，拒绝提炼（job 保留）`);
      process.exit(3);
    }
    // 查询成功且无登记、账本协议非 ii-p2 = confirmed legacy（既有放行路径继续）
  } catch (e) {
    // TD-P2-01：查询异常（库/表缺失或损坏）= unknown——权威状态无法确认，拒绝放行（job 保留重试）。
    audit("helper_input_rejected", { sessionId: job.sessionId, reason: "protocol_authority_unknown", error: String(e.message || e).slice(0, 80) });
    console.error(`[extract] ${job.sessionId}: 协议权威状态无法确认（unknown），拒绝按旧协议放行（job 保留）`);
    process.exit(3);
  } finally { try { rdbDg?.close(); } catch {} }
}

// LLM 选择优先级：llm 块显式 model（用户接管） > 会话真实模型（provider 可映射时整体跟随） > env > 默认 glm-5.3-flash
// M0-A：PROVIDER_MAP / keyEnv 解析收敛到 server/llm-providers.mjs（与 server spawnHelperJob 单一事实源，防两份映射漂移）
import { PROVIDER_MAP, resolveJobKeyEnv, resolveEndpointBinding } from "../../server/llm-providers.mjs";
import { readConfigSource, resolveRuntimePolicy } from "./settings.mjs"; // M0-A-R4：事实源实时读（授权 + llm 端点声明）
const SESS = job.sessionModel && PROVIDER_MAP[job.sessionModel.provider] ? job.sessionModel : null;
let BASE, MODEL, MODEL_SRC;
if (job.llm?.model) {
  MODEL = job.llm.model; MODEL_SRC = "config";
  BASE = job.llm.baseURL || process.env.LM_LLM_BASE || PROVIDER_MAP["zai-coding-cn"].baseURL;
} else if (SESS) {
  MODEL = SESS.model; MODEL_SRC = `session(${SESS.provider})`;
  BASE = PROVIDER_MAP[SESS.provider].baseURL;
} else {
  MODEL = process.env.LM_LLM_MODEL || "glm-5.3-flash"; MODEL_SRC = job.sessionModel ? `default(session provider ${job.sessionModel.provider} 不可映射)` : "default";
  BASE = process.env.LM_LLM_BASE || PROVIDER_MAP["zai-coding-cn"].baseURL;
}
// —— BC-1 心跳通道（helper 不写生产库；心跳写文件，由 server 10s 节拍消费续租）——

// —— BC-1 心跳通道（helper 不写生产库；心跳写文件，由 server 10s 节拍消费续租）——
const HB_DIR = path.join(MEM_DIR, "extraction-jobs", "heartbeat");
let HB_SEQ = 0;
let HB_TIMER = null;
function startHeartbeat(sid, rev, owner, epoch) {
  if (!owner || !Number.isInteger(epoch)) return; // standalone 哨兵路径（无身份）不写心跳
  try {
    fs.mkdirSync(HB_DIR, { recursive: true });
    const key = encodeJobKey(sid, rev); // FIX-3：结构化编码
    const fp = path.join(HB_DIR, `${key}-e${epoch}.json`);
    const beat = () => {
      HB_SEQ += 1;
      const tmp = `${fp}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ sessionId: sid, revision: rev, owner, epoch, seq: HB_SEQ, pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 }); // BCR-4：pid 供真实死亡实验定位
      fs.renameSync(tmp, fp); // 原子写（server 读到半写文件的唯一形态是 rename 前的旧版/无文件）
    };
    beat();
    HB_TIMER = setInterval(beat, 30_000); // 心跳 30s（任务书 B-C 顺序值）；进程退出自然终止
    HB_TIMER.unref?.();
  } catch (e) { console.error("[helper] heartbeat start:", e.message); }
}
function stopHeartbeat() { if (HB_TIMER) { clearInterval(HB_TIMER); HB_TIMER = null; } }
const KEY_ENV = resolveJobKeyEnv(job); // M0-A: 单一事实源（job.llm.apiKeyEnv > 会话 provider 映射 > 默认 ZAI）
console.error(`[extract] LLM: ${MODEL} @ ${BASE.replace(/^https?:\/\//, "").split("/")[0]} (来源: ${MODEL_SRC})`);
// v0.16.4（第十一轮复核实锤：无 key 的提前返回在禁外发检查之前 → 禁外发+无 key 时 job 被删）：
// 授权检查必须排在所有可能删除任务的提前返回之前——保留 job，恢复远程后可重跑。
// M0-A-R3（需求5 + 矩阵 M5/M6）：helper 不再仅凭 LM_REMOTE_DISABLED 判定——统一走 resolveRuntimePolicy
//（settings.json × remote-policy.json 事实源实时读；全局禁远仍是最外层刹车）。旧 env 残留不放行。
const EXTRACT_POLICY = resolveRuntimePolicy(MEM_DIR, "extract");
if (!EXTRACT_POLICY.allowed) {
  // reason=remote-disabled（系统级刹车）沿用既有审计名；其余拒绝（撤销/异常/无授权）用新审计名，job 一律保留。
  const op = EXTRACT_POLICY.reason === "remote-disabled" ? "extract_skipped_remote_disabled" : "extract_blocked_unauthorized";
  audit(op, { sessionId: job.sessionId, model: MODEL, reason: EXTRACT_POLICY.reason });
  console.error(`[extract] ${job.sessionId}: extract 路径未获授权（${EXTRACT_POLICY.reason}），跳过外呼（job 保留）`);
  process.exit(0);
}
// M0-A-R3（需求8 + 矩阵 M10）+ R4（P1-04, I2）：凭据-端点绑定 —— job 里的变量名/端点/allowCustomEndpoint
// 声明不构成凭据使用授权；可信凭据只发往其绑定端点；loopback 为显式测试例外；自定义端点必须由
// 「当前可信配置」（事实源 remote-policy.json 的 llm 声明）显式声明且默认 HTTPS。
const CONFIG_SOURCE = readConfigSource(MEM_DIR);
const BINDING = resolveEndpointBinding({ baseURL: BASE, apiKeyEnv: KEY_ENV, configLlm: CONFIG_SOURCE.llm });
if (!BINDING.ok) {
  audit("extract_endpoint_binding_rejected", { sessionId: job.sessionId, model: MODEL, keyEnv: KEY_ENV, reason: BINDING.reason, bindingBase: BASE.replace(/\/\/.*@/, "//") });
  console.error(`[extract] ${job.sessionId}: 凭据-端点绑定被拒（${BINDING.reason}），不外呼（job 保留）`);
  process.exit(1);
}
// M0-A (R2-1/2)：~/.dsh/.credentials.yaml 隐式兜底直读已关闭 —— 凭据默认仅 env 来源
//（credentialSources 显式开启属后续里程碑）；env 无 key = 无凭据 → 走下方保留 job 分支，
// 授权/凭据恢复后可重跑，绝不静默外发。
let KEY = process.env[KEY_ENV];
if (!KEY) {
  audit("extract_skipped_no_key", { sessionId: job.sessionId, model: MODEL, keyEnv: KEY_ENV });
  // Missing credentials are recoverable; retain the last durable input.
  console.error(`[extract] ${job.sessionId}: 无 ${KEY_ENV}（env；M0-A 起不再兜底读 credentials.yaml），跳过 LLM 提炼，任务保留`);
  process.exit(1);
}
// v0.16.3 网络入口防守（第十轮复核实锤：禁外发开关曾被通知入口绕过）：任何 spawn 路径拉起的 helper
// 都在这里兜底——禁外发时不外呼、保留 job（恢复远程后可重跑），绝不因上游漏检而发请求。
// （v0.16.4：本检查已前移到无 key 等提前返回之前，此处保留注释说明语义。）

// II-P2 最终纠偏③（外审纠偏令 §三）：每次实际发送（提炼/摘要/重试/同源重定向每一跳）前复检「权威 manifest 依赖」——
// 重开只读连接重查 trusted_manifests 权威 entries（不重新信任任务文件自报 inputSnapshot.entries），
// 逐条 effectiveRevoked（含 alias 继承）；任一撤销或权威缺失 → exit 3（job 保留，与消费校验同语义）。
// 每次复核实时新开只读连接（不复用已关闭连接实例——"database is not open" 教训）。
function authorityRecheck(stage) {
  if (!job.inputSnapshot) return; // 旧协议任务无输入快照（既有行为跳过——断言 E 原行为保持）
  // 外审微调 B.3：后续实际请求前执行身份仍有效（M0-B 账本/租约权威复用，BCR-1 同一检查）——
  // 接管（owner/epoch 变化）/租约过期/历史隔离代次不得继续外发。不新建任务管理系统。
  try {
    assertLease(path.join(MEM_DIR, "memory.db"), String(job.sessionId), String(job.rev), process.env.LM_JOB_OWNER ?? null, Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : undefined);
  } catch (leaseErr) {
    audit("extract_lease_lost_before_request", { sessionId: job.sessionId, stage, owner: String(process.env.LM_JOB_OWNER ?? "").slice(0, 12), epoch: Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : null, error: String(leaseErr.message || leaseErr).slice(0, 80) });
    console.error(`[extract] ${job.sessionId}: 执行权威已变化（接管/租约失效），${stage} 实际发送前拒绝（job 保留）`);
    process.exit(3);
  }
  let rdbLive = null;
  try {
    // 外审微调 B.2 纵深：快照自报 epoch 与可信 JOB_EPOCH 的等价性在初始消费已强制（manifest_epoch_mismatch），
    // 此处快速断言防御内存对象中途篡改的窗口。
    if (Number(job.inputSnapshot.epoch ?? NaN) !== (Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : NaN)) {
      audit("extract_authority_recheck_failed", { sessionId: job.sessionId, stage, reason: "epoch_mismatch" });
      process.exit(3);
    }
    rdbLive = new DatabaseSync(path.join(MEM_DIR, "memory.db"), { readOnly: true });
    const jobKey = encodeJobKey(String(job.sessionId), String(job.rev)); // 结构化任务键单一事实源（与 Server/消费校验同源）
    const man = rdbLive.prepare("SELECT entries FROM trusted_manifests WHERE job_id=? AND epoch=?").get(jobKey, Number(job.inputSnapshot.epoch ?? -1));
    if (!man) {
      audit("extract_authority_recheck_failed", { sessionId: job.sessionId, stage, reason: "manifest_missing" });
      console.error(`[extract] ${job.sessionId}: 权威 manifest 缺失（${stage}），拒绝外呼（job 保留）`);
      process.exit(3);
    }
    const fLive = createEvidenceFoundation(rdbLive);
    for (const en of JSON.parse(man.entries)) {
      const eff = fLive.effectiveRevoked(en.identity);
      if (eff.revoked) {
        audit("extract_revoked_evidence_before_request", { sessionId: job.sessionId, stage, identity: String(en.identity).slice(0, 12), via: String(eff.via ?? "").slice(0, 12), failClosed: eff.failClosed ?? "" });
        console.error(`[extract] ${job.sessionId}: 权威输入已撤销（${eff.via || eff.failClosed || "self"}），${stage} 实际发送前拒绝（job 保留）`);
        process.exit(3);
      }
    }
  } finally { try { rdbLive?.close(); } catch {} }
}

async function llm(prompt) {
  // v0.16 失败感知（第七轮外审实锤：LLM 连续失败返回空串 → items=[] → exit 0 删任务 = 永久漏记）：
  // 失败返回 null（与「成功返回空内容」严格区分），调用方必须将 null 视为任务失败保留重跑。
  // v0.16.1（第八轮复核实锤：HTTP 200 + finish_reason=length + 截断 JSON 被当成功）：
  // finish_reason=length 的输出对纯 JSON 提炼是坏输出 → 同样按失败处理（重试后仍坏 → null）。
  for (let i = 0; i < 3; i++) {
    // M0-A-R3（需求5 + 矩阵 M6）：每次外呼（含重试）前实时重验 extract 授权——
    // 第一次 fetch 失败后撤销 → 重试在出口处被拒（job 保留，恢复授权后可重跑）。
    const attempt = resolveRuntimePolicy(MEM_DIR, "extract");
    if (!attempt.allowed) {
      audit("extract_revoked_mid_run", { sessionId: job.sessionId, stage: "llm-attempt", attempt: i + 1, reason: attempt.reason });
      console.error(`[extract] ${job.sessionId}: 重试前授权复核被拒（${attempt.reason}），终止外呼（job 保留）`);
      return null;
    }
    // M0-A-R4 (P1-04, I6)：每次尝试（含重试）前重读事实源重校验凭据-端点绑定 —— 当前可信配置决定绑定。
    const rebinding = resolveEndpointBinding({ baseURL: BASE, apiKeyEnv: KEY_ENV, configLlm: readConfigSource(MEM_DIR).llm });
    if (!rebinding.ok) {
      audit("extract_endpoint_binding_rejected", { sessionId: job.sessionId, stage: "llm-attempt", attempt: i + 1, reason: rebinding.reason });
      console.error(`[extract] ${job.sessionId}: 重试前绑定复核被拒（${rebinding.reason}），终止外呼（job 保留）`);
      return null;
    }
    try {
      // P2-FIX-1⑥ + 外审纠偏令 §三：每次新的模型请求/重试之前复检权威——重查权威 manifest entries
      //（不信任任务自报 entries）；摘要请求走同一 llm() 路径自动覆盖。
      authorityRecheck(`llm-attempt-${i + 1}`);
      const r = await postWithBoundRedirects(new URL(`${BASE}/chat/completions`), {
        model: MODEL, messages: [{ role: "user", content: prompt }], max_tokens: 2500, temperature: 0,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const ch = j?.choices?.[0];
      if (!ch) throw new Error("no choices");
      if (ch.finish_reason === "length") throw new Error("finish_reason=length (truncated)"); // 截断输出不可信
      if (typeof ch.message?.content === "string") return ch.message.content; // 空串也是合法响应（模型判空）
      throw new Error("no content");
    } catch (e) { audit("extract_llm_attempt_error", { sessionId: job.sessionId, attempt: i + 1, error: String(e.message || e).slice(0, 120) }); } // P2-FIX-3：不再静默吞错（外审 §四——LLM 失败原因可定位）
    await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  return null; // 3 次重试后仍失败
}

// M0-A-R4 (P1-04, 不变量 I6)：带绑定校验的 POST —— 重定向不得绕过凭据-端点绑定。
// redirect:'manual' 手动跟随；只允许「同源重定向」（origin = scheme+host+port 与绑定端点一致，
// 凭据发往的仍是已通过绑定校验的服务器）；跨源重定向一律拒绝（凭据不跟随、不二次授权）。
// M0-A-R5 (P1-02, I6)：每一跳重发前实时重验授权与绑定 —— 首跳后撤销（settings/事实源）→
// 后续重定向不外发（外审反例：旧实现跳间不重验，同源重定向链整段发出）。
async function postWithBoundRedirects(url, bodyObj, maxHops = 2) {
  const baseOrigin = url.origin;
  let current = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (hop > 0) {
      const hopPolicy = resolveRuntimePolicy(MEM_DIR, "extract");
      if (!hopPolicy.allowed) {
        audit("extract_revoked_mid_run", { sessionId: job.sessionId, stage: "redirect-hop", hop, reason: hopPolicy.reason });
        console.error(`[extract] ${job.sessionId}: 重定向第 ${hop} 跳前授权复核被拒（${hopPolicy.reason}），终止外呼（job 保留）`);
        throw new Error("redirect hop unauthorized");
      }
      const hopBinding = resolveEndpointBinding({ baseURL: BASE, apiKeyEnv: KEY_ENV, configLlm: readConfigSource(MEM_DIR).llm });
      if (!hopBinding.ok) {
        audit("extract_endpoint_binding_rejected", { sessionId: job.sessionId, stage: "redirect-hop", hop, reason: hopBinding.reason });
        console.error(`[extract] ${job.sessionId}: 重定向第 ${hop} 跳前绑定复核被拒（${hopBinding.reason}），终止外呼（job 保留）`);
        throw new Error("redirect hop binding rejected");
      }
      authorityRecheck(`redirect-hop-${hop}`); // 外审纠偏令 §三：同源重定向每一跳实际重发前复检权威（同位语义）
    }
    const r = await fetch(current, {
      method: "POST",
      signal: AbortSignal.timeout(45000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
      body: JSON.stringify(bodyObj),
      redirect: "manual", // 凭据绑定：不信任自动跟随
    });
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.get("location");
      let next;
      try { next = loc ? new URL(loc, current) : null; } catch { next = null; }
      if (!next || next.origin !== baseOrigin) {
        audit("extract_redirect_cross_origin_rejected", { sessionId: job.sessionId, status: r.status,
          sameOrigin: false, target: next ? next.origin : null });
        console.error(`[extract] ${job.sessionId}: 跨源重定向被拒（凭据-端点绑定不跟随）`);
        throw new Error("cross-origin redirect rejected");
      }
      current = next; // 同源重定向：绑定端点未变，凭据保留
      continue;
    }
    return r;
  }
  throw new Error("too many redirects");
}
// 任务失败：保留 job 文件（server 孤儿回收会重跑；幂等由候选 eid 保证）+ 非零退出。
// 覆盖：LLM 调用失败 / rev 写回失败 / 候选入队失败——绝不把「没提炼成」伪装成「成功跑完」（第七轮外审 §4）。
const failJob = (op, detail) => { stopHeartbeat(); stopHeartbeat();
  audit(op, { sessionId: job.sessionId, ...detail });
  console.error(`[extract] ${job.sessionId}: ${op} ${JSON.stringify(detail)} —— job 保留待重跑`);
  process.exit(1);
};

// —— v0.15 外发前防线（单一事实源 server/guards.mjs）：剔除「别记」消息、脱敏疑似凭据消息。
// 修复外审实锤：「原始文本先写 job → 直接进远程 prompt，SECRET 正则只查输出」。
const filt = filterTextsForLLM(job.texts || [], (op, d) => audit(op, d));
const texts = filt.texts;
// P2-FIX-1.5：确定性转换对账——freeze 输入（inputsHash）→ filter 后实际进入 prompt 组装的文本（filteredInputsHash）。
// filterTextsForLLM 为纯函数：外部以同输入复算即可对账（filteredInputsHash ≠ inputsHash 仅当发生 optout 剔除/凭据脱敏）。
// 命名声明：两个哈希均为「任务冻结输入/转换后输入」字节绑定，非最终 prompt 字节哈希（prompt 由窗口规则在请求时构造）。
const filteredInputsHash = createHash("sha256").update(`lm-inputs-v1\u0000${JSON.stringify(texts)}`, "utf8").digest("hex"); // P2-FIX-1.7 最终裁决：ii-p2 不提供 previousMemories（公式与 Server 同源）
audit("helper_input_transformed", { sessionId: job.sessionId, inputsHash: String(job.inputSnapshot?.inputsHash ?? "").slice(0, 16), filteredInputsHash: filteredInputsHash.slice(0, 16), textsIn: (job.texts || []).length, textsOut: texts.length });
if (filt.dropped || filt.redacted) audit("extract_input_filtered", { sessionId: job.sessionId, dropped: filt.dropped, redacted: filt.redacted });
if (!texts.length) { audit("extract_skipped_all_filtered", { sessionId: job.sessionId }); process.exit(0); } // BCR-3：不删输入快照（不可变；终态清理归 server sweepTerminalJobs 幂等）
startHeartbeat(job.sessionId, job.rev || "", process.env.LM_JOB_OWNER, Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : undefined); // BC-1：LLM 前启动心跳（helper 活跃期在线；身份哨兵路径跳过）

// —— v0.16 窗口策略：先选窗、后截断（第七轮外审实锤：旧版先对每条取前 500 字再选窗，
// 尾部纠正若落在单条 500 字之后照样丢失）。预算按原文长度从最新往回收，保证末尾在场；
// 选中条目的截断保两头（头 400 + 尾 800）——纠正语境常在尾部；头部保留首条做背景；中间省略显式标注。
function clipTwoEnds(t, head = 400, tail = 800) {
  const s = String(t);
  return s.length <= head + tail ? s : `${s.slice(0, head)}……（中段省略）……${s.slice(-tail)}`;
}
function pickWindow(arr, budget = 8000) {
  const items = arr.map((t, i) => ({ i, len: String(t).length }));
  if (!items.length) return {transcript:"",evidence:[]};
  const kept = [];
  let used = 0;
  for (let j = items.length - 1; j >= 0; j--) {
    const cost = items[j].len + 8;
    if (used + cost > budget && kept.length) break;
    kept.unshift(items[j]); used += cost;
  }
  if (kept[0] && kept[0].i !== 0 && used + items[0].len + 8 <= budget + 500) { kept.unshift(items[0]); used += items[0].len + 8; } // 头部背景
  const parts = [];
  let prev = null;
  for (const k of kept) {
    if (prev !== null && k.i > prev + 1) parts.push(`……（第 ${prev + 2}-${k.i} 条省略）……`);
    parts.push(`${k.i + 1}. ${clipTwoEnds(arr[k.i])}`);
    prev = k.i;
  }
  return {transcript:parts.join("\n"),evidence:kept.map(k=>({message_index:k.i+1,text:clipTwoEnds(arr[k.i])}))};
}
const {transcript,evidence} = pickWindow(texts);
// 外审微调 A：旧协议恢复「已有主张」历史上下文及 supersedes_id/evidence_quote 纠正提示（49eb87a v0.17.0
// 原行为——f856886 时移除是对所有协议一刀切）；ii-p2 继续完全禁用（历史来源继承由 III 批次完成后恢复）。
// 配对保证：消费校验已强制 ii-p2⇔inputSnapshot 且降级伪装被 protocol_downgrade_rejected 拒绝——
// 此处 !job.inputSnapshot 即真实历史旧协议。
const supersedesRule = job.inputSnapshot
  ? `- 若明确纠正过的事实，按最终表述提炼或直接跳过（ii-p2 任务不注入 previousMemories——历史来源继承由 III 批次完成后恢复）`
  : `- 若明确纠正下列已有主张，输出 supersedes_id（对应旧 id）以及 evidence_quote（逐字引用本次用户纠正原文）。只是相关、历史事件或未明确变化时不要取代。
已有主张：${JSON.stringify(job.previousMemories || [])}`;
const prompt = `以下是用户与 AI 助手的一次会话中，用户的原始发言（按顺序编号，中间可能有省略标注）：

${transcript}

从中提炼「值得跨会话记住」的持久记忆，规则：
- kind 只能是 preference(用户明确偏好)/fact(稳定事实)/procedure(带前提的经验)/todo(用户提到的事关未来的待办或承诺)
- 只提炼明确的，不推测；寒暄、临时状态、一次性问题不提炼
- 【纠错语境】用户后文否定、更正过的事实，必须按最终表述提炼或直接跳过（例如"学生，中南大学"后面若出现"我是帮别人查的"，绝不能提炼成用户本人是中南大学的）——若被省略的中间内容可能有纠正，以编号靠后的说法为准
- 拿不准主体归属（是用户本人还是提到的人/朋友）时，宁可不提炼
- 每条 content 一句原子主张，中文，≤120字，自包含（不知道会话上下文也能懂）
- todo 必须含时间线索（如"明天""下周"）
- 任何条目出现相对时间（昨天/上周/上个月等）都换算出绝对日期（以该条 message_date 为锚，unknown 时保留不确定性，不得使用采集日替代）——相对时间不锚定是时间类问题的最大失分源
${supersedesRule}
- 最多 4 条，没有就输出空数组
- 输出纯 JSON 数组，如 [{"kind":"preference","content":"..."}]`;

const raw = await llm(prompt);
if (raw === null) failJob("extract_llm_failed", { stage: "facts" }); // v0.16：LLM 失败≠空结果，任务保留重跑
if (raw.trim() === "") failJob("extract_llm_bad_output", { stage: "facts", reason: "empty-content" }); // v0.16.1：空串对「输出 JSON 数组」的 prompt 是坏输出（合法空 = "[]"）
const arrMatch = raw.match(/\[[\s\S]*\]/);
if (!arrMatch) failJob("extract_llm_bad_output", { stage: "facts", reason: "no-json-array" }); // 截断/非 JSON 输出（复核实锤曾当成功）
let items;
try { items = JSON.parse(arrMatch[0]); } catch (e) { failJob("extract_llm_bad_output", { stage: "facts", reason: "json-parse-failed" }); }
if (!Array.isArray(items)) failJob("extract_llm_bad_output", { stage: "facts", reason: "not-array" }); // 条目级 schema 在入队循环校验（无效条目忽略，数组本身必须合法）

// —— 会话摘要卡（v0.9）：1-2 句带日期感的自包含总结，作为 episode 候选入库 ——
const summaryPrompt = `以下是用户与 AI 助手的一次会话中，用户的原始发言（按顺序编号，中间可能有省略标注）：

${transcript}

用 1-2 句中文总结这次会话：做了什么、决定了什么、关键结果。要求：
- 自包含（不知道上下文也能懂），≤100 字
- 保留人名/项目名/数字/日期等实体
- 相对时间（昨天/上周/明天等）必须换算成绝对日期再写入（以每条 message_date 为锚；unknown 时不要推算日期）
- 直接输出总结正文，不要任何前缀、引号或解释`;
let summary = "";
{
  const s = await llm(summaryPrompt);
  if (s === null) failJob("extract_llm_failed", { stage: "summary" }); // 摘要失败同样保留重跑（提炼候选 eid 幂等，重跑不重复入库）
  summary = s.trim().replace(/^["'「『]|["'」』]$/g, "").slice(0, 500); // 空串=模型判无摘要，合法（零候选终态）
}

// —— 产出候选（不碰库）：追加 pending-memories.jsonl，server 统一提交入口消费。
// v0.15.3 身份连续性（复核实锤：旧 job 重跑换新 eid+刷新时间 → 退回新摘要）：
//   rev   = job 创建时固定的来源 revision（派发方写入；旧 job 缺失时兜底为当前时间）
//   eid   = sha256(sessionId|rev|kind|content) 确定性派生——同一 job 重跑、LLM 输出不变 → 同一 eid，
//           server 侧 meta 记录直接丢弃；LLM 输出变了 → eid 变，但 rev 更旧，版本序约束仍然拦下
//   capturedAt = rev（版本序锚=派发时间，非提炼完成时间）；extractedAt = 完成时间仅审计
// 凭据模式出队前再拦一道（防御纵深，与 server 同源）。
// v0.15.4 升级兼容（第五轮复核实锤：兜底时间戳不写回 → 旧 job 每次重跑换身份+换时间，仍会退回新摘要）：
// 无 rev 的旧任务首次运行即把迁移 revision 写回 job 文件——此后重跑与新格式 job 等价（身份稳定）。
// 写回失败（权限等）降级为内存 rev：本次运行身份仍一致，重跑可能换身份（旧格式边界，见 README）。
let JOB_REV = job.rev;
if (!JOB_REV) {
  JOB_REV = new Date().toISOString();
  // v0.16（第六轮收尾验收边界收口）：写回失败不再降级内存身份——保留 job + 失败退出，
  // 下次运行重新尝试写回（复核实锤：内存身份重跑即换，不是安全恢复）。
  try { fs.writeFileSync(jobPath, JSON.stringify({ ...job, rev: JOB_REV }), { mode: 0o600 }); } // M0-A (R2-5)：job 重写保持 0600
  catch (e) { failJob("extract_rev_writeback_failed", { error: String(e.message || e).slice(0, 80) }); }
}
// A timed-out/reclaimed worker may not publish into a newer claim's task.
const assertOwner = () => assertLease(path.join(MEM_DIR,"memory.db"),job.sessionId,JOB_REV,process.env.LM_JOB_OWNER,Number.isInteger(JOB_EPOCH) ? JOB_EPOCH : undefined); // B-B：epoch 权威校验（无 epoch 的旧形态走迁移兼容，见 job-lease §3）
const candEid = (kind, content) => "h-" + createHash("sha256").update(`${job.sessionId}|${JOB_REV}|${kind}|${content}`).digest("hex").slice(0, 24);
const appendCandidate = (kind, content, tags, update = {}) => {
  const eid = candEid(kind, content);
  try {
    assertOwner();
    appendQueue(CANDIDATES, { ...update, eid, sessionId: job.sessionId, date: job.date, kind, content: String(content).slice(0, 2000), tags, evidence, capturedAt: JOB_REV, extractedAt: new Date().toISOString(), eventDate: job.date, owner: process.env.LM_JOB_OWNER ?? null, ...(Number.isInteger(JOB_EPOCH) ? { epoch: JOB_EPOCH } : {}) }); // B-B/BBR-1：发布携带完整身份（owner+epoch，消费端权威 fence）
    producedEids.push(eid);
    return true;
  } catch (e) { console.error(`[extract] candidate enqueue failed: ${e.message}`); return false; }
};
const producedEids = []; // v0.16.1 任务交接：receipt 向 server 声明「本任务产出的全部候选 eid」，done 以全部处置完毕为准
let candidates = 0, rejected = 0, enqueueFailed = 0;
for (const it of items) {
  if (!it?.content || !["preference", "fact", "procedure", "todo"].includes(it.kind)) continue;
  if (checkSecret(it.content)) { rejected++; audit("extract_rejected", { sessionId: job.sessionId, reason: "secret-like" }); continue; }
  if (appendCandidate(it.kind, it.content, `auto,session:${job.sessionId}`, {supersedesId:it.supersedes_id,evidenceQuote:it.evidence_quote})) candidates++;
  else enqueueFailed++;
}
let summaryQueued = false;
if (summary && !checkSecret(summary)) {
  summaryQueued = appendCandidate("episode", `会话摘要 ${job.date}：${summary}`, `summary,session:${job.sessionId}`);
  if (summaryQueued) candidates++; else enqueueFailed++;
}
audit("extract_done", { sessionId: job.sessionId, llmItems: items.length, candidates, rejected, enqueueFailed, summary: summaryQueued ? 1 : 0, filteredIn: texts.length, filteredOut: (job.texts || []).length - texts.length });
if (enqueueFailed > 0) { // 未安全落盘的候选：保留 job 供重跑，非零退出（绝不假装成功）
  failJob("extract_enqueue_failed_job_preserved", { enqueueFailed });
}
// —— v0.16.1 任务回执：向 server 声明本任务的候选交接清单（全部 eid / 零候选）。
// server 的 settleLedger 以「清单内全部 eid 已处置（meta 在场）」为 done 条件——
// 修复复核实锤「任意一条候选成功就 done」；零候选任务由此获得明确终态（不再无账本记录）。
const safeName = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, "_");
const receiptsDir = path.join(MEM_DIR, "extraction-jobs", "receipts");
try {
  assertOwner(); // B-B：epoch 快速失败层（权威在消费/结算端，TOCTOU 诚实声明）
  fs.mkdirSync(receiptsDir, { recursive: true });
  // B-B 定向整改（P1-1）：真正无歧义的 jobKey 文件名——safeName 字符替换可碰撞（a-b/a_b 同名），
  // 改用 base64url(`${sid}|${rev}`)（双射编码，不同任务必然不同名）；-e<epoch> 保留代次隔离。
  const jobKeyB64 = encodeJobKey(job.sessionId, JOB_REV); // FIX-3：结构化编码
  const receiptPath = path.join(receiptsDir, `${jobKeyB64}-e${JOB_EPOCH}.json`);
  const tmp = `${receiptPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ sessionId: job.sessionId, revision: JOB_REV, epoch: JOB_EPOCH, owner: process.env.LM_JOB_OWNER ?? null, eids: producedEids, at: new Date().toISOString() }), { mode: 0o600 }); // BBR-1：回执携带 owner（结算与账本 owner 相等强制）
  fs.renameSync(tmp, receiptPath); // tmp+rename 原子写（对齐 job 重写/current.md 惯例）
} catch (e) { failJob("extract_receipt_write_failed", { error: String(e.message || e).slice(0, 80) }); } // 回执写失败=任务未交接，保留重跑（候选 eid 幂等）
// B-B（R-5）：删除 helper 自删 job 行为——job 文件生命周期收敛 server 侧：
//   成功 → settleLedger done 后删除（epoch 已由结算 CAS 验证，旧代次永远删不到新代次的文件）；
//   失败 → failJob 保留（不变）；耗尽 → dispatchJob 归档 failed/（领取后执行，代次一致）。
console.error(`[extract] ${job.sessionId}: ${items.length} 条提炼, ${candidates} 候选入队, ${rejected} 凭据拒收`);
process.exit(0);
