// FIX-A 确定性竞态屏障驱动器（外审「执行实际函数、两个 SQLite 连接及确定性 ROLLBACK 屏障」同型）。
//
// 机制：patch node:sqlite DatabaseSync.prototype.prepare——在 server 主连接执行 owner-null 隔离
// UPDATE（SQL 含 legacy-owner-null-migrated 且按 session_id/revision 键定）的**精确语句边界**上，
// 用第二个 SQLite 连接注入竞争代次（owner='new'、lease_epoch=2、有效租约）。
// 零 sleep、零事务窗口猜测——交错点由语句边界唯一确定。
//
// 两种可观测结局（证据落 LM_RACE_EVIDENCE 文件，JSONL 每行一条）：
//   {"barrier":"write-ok","changes":1} —— 写锁已释放（ROLLBACK 后窗口）→ 屏障写成功进入（反例成立条件）
//   {"barrier":"blocked","code":...}   —— 语句在 BEGIN IMMEDIATE 事务内执行 → SQLITE_BUSY 立即拒绝
//                                         （busy_timeout=0，不同步阻塞）=「隔离保留在原事务内」的直接证据。
//
// 环境变量：LM_RACE_BARRIER=1 启用；LM_RACE_DB=库路径；LM_RACE_SID/LM_RACE_REV=目标行；
// LM_RACE_EVIDENCE=证据文件路径。fired-once：屏障只注入一次（精确命中目标语句）。
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const origPrepare = DatabaseSync.prototype.prepare;
let fired = false;
DatabaseSync.prototype.prepare = function (sql) {
  const stmt = origPrepare.call(this, sql);
  if (this.__lmBarrier) return stmt; // 屏障自身连接不递归
  const oRun = stmt.run.bind(stmt);
  stmt.run = (...args) => {
    const s = String(sql);
    if (!fired && process.env.LM_RACE_BARRIER === "1" && s.includes("legacy-owner-null-migrated") && s.includes("session_id=? AND revision=?")) {
      fired = true;
      const dbPath = process.env.LM_RACE_DB ?? "";
      if (dbPath) {
        const w = new DatabaseSync(dbPath);
        w.__lmBarrier = true;
        w.exec("PRAGMA busy_timeout=0"); // 写锁被占时立即 SQLITE_BUSY，绝不同步阻塞事件循环
        let outcome;
        try {
          w.exec("BEGIN IMMEDIATE");
          const r = w.prepare("UPDATE extract_jobs SET status='running', owner='new', lease_epoch=2, lease_until=?, updated_at=? WHERE session_id=? AND revision=?")
            .run(new Date(Date.now() + 300_000).toISOString(), new Date().toISOString(), process.env.LM_RACE_SID ?? "", process.env.LM_RACE_REV ?? "");
          w.exec("COMMIT");
          outcome = { barrier: "write-ok", changes: r.changes };
        } catch (e) {
          outcome = { barrier: "blocked", code: e.code ?? "", message: String(e.message).slice(0, 80) };
        }
        try { w.close(); } catch {}
        try { fs.appendFileSync(process.env.LM_RACE_EVIDENCE ?? path.join("/tmp", "lm-race-evidence-fallback.jsonl"), JSON.stringify(outcome) + "\n"); } catch {}
      }
    }
    return oRun(...args);
  };
  return stmt;
};
await import(new URL("../../server/memory-server.mjs", import.meta.url).href); // 真实生产服务端模块（屏障已就位）
