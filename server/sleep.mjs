// sleep.mjs — sleep-time 价值衰减核心逻辑（v0.7）
// 独立模块：memory-server.mjs 启动时/定时调用；测试脚本直接 import。
// 策略：按 kind 宽限期 + 命中延期，超期未置顶的 active 记忆转 dormant（休眠，
// 不再被召回但可唤醒）。全部走 audit 可回滚。纯函数式：不自己开连接。
export const GRACE_DAYS = { episode: 60, todo: 45, fact: 120, procedure: 120, preference: 240 };
export const HIT_EXT_DAYS = 7;   // 每次召回命中延期天数
export const HIT_EXT_CAP = 90;   // 命中延期上限

const DAY_MS = 86400000;

export function decayGraceMs(kind, hitCount = 0) {
  const base = GRACE_DAYS[kind] ?? 120;
  const ext = Math.min((hitCount || 0) * HIT_EXT_DAYS, HIT_EXT_CAP);
  return (base + ext) * DAY_MS;
}

// 计算单条记忆的价值判定：还需多少毫秒才休眠（负数 = 已超期应休眠）
export function msUntilDormant(row, nowMs = Date.now()) {
  // M6（Phase 5）窗口感知 grace（POC-03 07-mechanism-design §2.2）：expires_at 已知 → 窗口判定
  //（Activation 与 Strength 解耦——hit_count 不进入窗口分支）；NULL → 现行 kind 档位公式（零回归保证）。
  if (row.expires_at) {
    const exp = Date.parse(row.expires_at);
    if (Number.isFinite(exp)) {
      const SETTLE_MS = 14 * 24 * 3600 * 1000; // C-5：缓冲为候选参数（不生产冻结）
      return (exp + SETTLE_MS) - nowMs;
    }
  }
  const lastActive = Math.max(
    Date.parse(row.updated_at || "") || 0,
    Date.parse(row.last_hit_at || "") || 0
  );
  return decayGraceMs(row.kind, row.hit_count) - (nowMs - lastActive);
}

// 执行一轮 sleep pass。db: node:sqlite DatabaseSync；audit(op, data) 复用服务端审计。
// onDecay(ids)：状态更新的事务内回调——server 用它在同一事务写 outbox 事件（v0.15.2：
// 复核实锤 sleep 的事件与状态变更不在同一事务）。返回 { checked, decayed, ids }。
// M0-B B-A（D-04/D-10，IB-1）：BEGIN IMMEDIATE + 快照/判定移入事务——
// 旧实现快照在事务外读（可含「刚被 pin 但 pinned 位后置 1」的过期行）且 UPDATE 守卫无
// pinned=0，跨进程交错会把刚置顶（永不休眠）的记忆休眠；现在判定与写入同一原子区，
// pin 交错不可能插入，AND pinned=0 保留为防御纵深。
export function runSleepPass(db, audit = () => {}, onDecay = () => {}) {
  const usage = db.prepare("PRAGMA table_info(memories)").all().some(c=>c.name === "used_count");
  const t = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE"); // D-10：写锁先行，杜绝 deferred 事务先读后写的 BUSY_SNAPSHOT 丢轮
  let checked = 0;
  try {
    const rows = db.prepare(
      `SELECT id, kind, ${usage ? "used_count AS hit_count, last_used_at AS last_hit_at" : "hit_count, last_hit_at"}, pinned, updated_at, expires_at FROM memories WHERE status='active'`
    ).all(); // 快照入事务：判定与写入同一原子区（D-04 根治）
    checked = rows.length;
    const ids = [];
    for (const r of rows) {
      if (r.pinned) continue;
      if (msUntilDormant(r) > 0) continue;
      ids.push(r.id);
    }
    if (ids.length) {
      const upd = db.prepare("UPDATE memories SET status='dormant', updated_at=? WHERE id=? AND status='active' AND pinned=0"); // 双保险守卫
      for (const id of ids) upd.run(t, id);
      onDecay(ids); // 调用方在事务内写事件（事件失败→整体回滚，状态不落）
    }
    db.exec("COMMIT"); // 空批次显式 COMMIT 释放写锁
    audit("sleep_pass", { checked, decayed: ids.length, ids });
    return { checked, decayed: ids.length, ids };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}
