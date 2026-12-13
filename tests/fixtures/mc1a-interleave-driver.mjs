// MC-1A 确定性交错屏障驱动器（FIX-A sqlite-race-driver 同型——语句边界屏障，零 sleep 竞态猜测）。
//
// LM_MC1A_BARRIER / LM_MC1A_GO（T5 交错）：patch DatabaseSync.prototype.prepare/run——在候选消费链的
// 「账本轮询语句」（SELECT lease_epoch, status FROM extract_jobs WHERE session_id=? AND revision=?，
// ingestCandidates :1163 独有文本）执行前的精确语句边界：写 barrier 文件 → 同步 spin 等 go 文件。
// 该边界上「入口 revocation 快速检查已执行（forget 尚未发生→未命中）、事务尚未 BEGIN」——
// 测试主进程见 barrier 后经第二 server 进程执行真实 memory_forget（登记 revocation 权威），
// 写 go 放行 → 入口已过、事务内复检（SELECT 1 FROM meta WHERE key=?）命中 → fencedReject。
// spin 阻塞本进程事件循环：forget 必须经独立 server 进程（测试编排保证）。
//
// LM_MC1A_FAIL_SUMMARY_INVALIDATE=1（T9 回滚注入，fired-once）：对「摘要失效 UPDATE」
// （UPDATE ... WHERE id=? AND status='active' AND kind='episode'——MC-1A 新增语句，独立文本）
// 抛注入异常 → forget 事务整体 ROLLBACK → 全回滚断言。
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const origPrepare = DatabaseSync.prototype.prepare;
let barrierFired = false;
let failFired = false;
const LEDGER_POLL = "SELECT lease_epoch, status FROM extract_jobs WHERE session_id=? AND revision=?";
const SUMMARY_INVALIDATE = "UPDATE memories SET status='deleted', updated_at=? WHERE id=? AND status IN ('active','dormant') AND kind='episode'"; // FIX-MC1A-3 后生产文本（active∪dormant 覆盖）
DatabaseSync.prototype.prepare = function (sql) {
  const stmt = origPrepare.call(this, sql);
  if (this.__lmBarrier) return stmt;
  const s = String(sql);
  const wantBarrier = process.env.LM_MC1A_BARRIER && s === LEDGER_POLL;
  const wantFail = process.env.LM_MC1A_FAIL_SUMMARY_INVALIDATE === "1" && !failFired && s === SUMMARY_INVALIDATE;
  if (wantFail) {
    failFired = true;
    const oRun = stmt.run.bind(stmt);
    stmt.run = (...args) => { const e = new Error("MC1A-T9 injected summary invalidate failure"); e.code = "MC1A_INJECTED"; throw e; };
    return stmt;
  }
  if (wantBarrier && !barrierFired) {
    barrierFired = true;
    const oRun = stmt.run.bind(stmt), oGet = stmt.get.bind(stmt);
    const barrierWait = () => {
      fs.writeFileSync(process.env.LM_MC1A_BARRIER, JSON.stringify({ at: Date.now() }));
      const t0 = Date.now();
      while (!fs.existsSync(process.env.LM_MC1A_GO)) {
        if (Date.now() - t0 > 30000) break; // 兜底：外部未放行不悬挂测试进程
        const stub = Date.now(); while (Date.now() - stub < 50) {} // 同步 50ms 轮询（阻塞事件循环——编排保证 forget 在另一进程）
      }
    };
    stmt.run = (...args) => { barrierWait(); return oRun(...args); };
    stmt.get = (...args) => { barrierWait(); return oGet(...args); }; // 账本轮询用 .get——两条路径都拦
    return stmt;
  }
  return stmt;
};
await import(new URL("../../server/memory-server.mjs", import.meta.url).href); // 真实生产服务端模块
