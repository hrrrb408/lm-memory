import { DatabaseSync } from 'node:sqlite';
// Read-only fencing check; this module has no mutation statements.
// M0-B B-B（I-D）：身份从「owner 串相等」升级为「lease_epoch 单调代次」——owner 保留为
// 「有无受控派发身份」的哨兵与诊断字段（standalone 恢复/测试直跑仍跳过 fencing；信任边界：
// 本机可执行 helper 即本机信任域，与 M0-A 授权模型正交，不扩大不收缩）。代次由 ledgerClaim
// 原子分配（递增+取值同语句），接管必然 +1；旧代次的任何发布被此处快速失败（权威在消费端
// fence 与结算端 CAS——分层见设计 v1.1 §2.3，发布层 TOCTOU 诚实声明）。
// 窗宽单一事实源：server 侧 import 本常量。B-C（2026-12-05）调整为 5min + 心跳 30s 续期：assertLease 活性窗以 updated_at 为准（续租同写 updated_at），ledger_claim/settle 的租约过期判定以 lease_until 为准。
export const LEASE_WINDOW_MS = 5 * 60 * 1000; // BC-1：5min 租约（心跳 30s 续期；裁决 2026-12-05 任务书顺序值）
// BCR-1：统一租约格式权威（与 memory-server isValidLeaseUntil 同语义——协议级，不做隐式转换）
const isValidLeaseUntil = (v) => typeof v === "string" && v.length > 0 && Number.isFinite(Date.parse(v));
export function assertLease(dbPath, sessionId, revision, owner, epoch) {
  if (!owner) return; // standalone recovery/test helper（隔离哨兵路径：生产执行身份必须完整绑定，见下）
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT lease_epoch, status, owner, lease_until, legacy_fenced, updated_at FROM extract_jobs WHERE session_id=? AND revision=?").get(sessionId, revision);
    // B-B 定向整改（P1-2）：完整 owner 校验——旧实现不比较账本 owner，缺失 epoch 时仍可能放行。
    // BCR-1 统一租约权威：lease_until 格式/有效期 + legacy_fenced 隔离一并纳入发布快速门
    //（NULL/非法租约 = 非合法执行身份；过期或历史隔离只能经受控新 claim 恢复。事务内权威检查仍在服务端。
    if (!row || row.status !== "running"
      || row.owner !== owner // P1-2：owner 相等（接管后旧 owner 必拒，无论 epoch 如何）
      || row.lease_epoch !== epoch // BBR-1：代次强制（**无兼容形态**）
      || row.legacy_fenced // BCR-1/BC-3：历史隔离代次不可发布
      || !isValidLeaseUntil(row.lease_until) || Date.parse(row.lease_until) <= Date.now()) // BCR-1：lease_until 权威（NULL/非法/过期全拒）
      throw new Error("Worker lease lost; publication refused");
  } finally { db.close(); }
}
