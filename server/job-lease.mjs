import { DatabaseSync } from 'node:sqlite';
// Read-only fencing check; this module has no mutation statements.
// M0-B B-B（I-D）：身份从「owner 串相等」升级为「lease_epoch 单调代次」——owner 保留为
// 「有无受控派发身份」的哨兵与诊断字段（standalone 恢复/测试直跑仍跳过 fencing；信任边界：
// 本机可执行 helper 即本机信任域，与 M0-A 授权模型正交，不扩大不收缩）。代次由 ledgerClaim
// 原子分配（递增+取值同语句），接管必然 +1；旧代次的任何发布被此处快速失败（权威在消费端
// fence 与结算端 CAS——分层见设计 v1.1 §2.3，发布层 TOCTOU 诚实声明）。
// 窗宽单一事实源：server 侧 import 本常量（B-C 按 Q3 调整为 5min，压力测试后可调，调整须修订记录）。
export const LEASE_WINDOW_MS = 30 * 60 * 1000;
export function assertLease(dbPath, sessionId, revision, owner, epoch) {
  if (!owner) return; // standalone recovery/test helper（隔离哨兵路径：生产执行身份必须完整绑定，见下）
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT lease_epoch, status, owner, updated_at FROM extract_jobs WHERE session_id=? AND revision=?").get(sessionId, revision);
    // B-B 定向整改（P1-2）：完整 owner 校验——旧实现不比较账本 owner，缺失 epoch 时仍可能放行。
    // 生产执行身份三要素完整绑定：owner 相等 + 代次相等 + 活性窗内 + running。
    if (!row || row.status !== "running"
      || row.owner !== owner // P1-2：owner 相等（接管后旧 owner 必拒，无论 epoch 如何）
      || (Number.isInteger(epoch) && row.lease_epoch !== epoch) // 代次校验（权威；无 epoch 的旧 helper 走迁移期兼容，见设计 §3）
      || Date.now() - Date.parse(row.updated_at) >= LEASE_WINDOW_MS) // 活性窗（B-C 起由心跳续期维持）
      throw new Error("Worker lease lost; publication refused");
  } finally { db.close(); }
}
