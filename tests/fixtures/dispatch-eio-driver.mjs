// FIX-C 定向 EIO 注入驱动器（外审令：「使用真实可读取 job 文件，仅在目标 rename 调用点注入 EIO」）。
//
// 机制：patch fs.renameSync——仅当 dst === LM_EIO_RENAME_TARGET 且 src 是 dispatchJob 前置持久化的
// .tmp 预写文件（`${jobFile}.${pid}.tmp`）时抛真实 EIO（code/errno/syscall 齐全）；其余 rename 照常
// 透传，不掩盖无关缺陷。
// 故障解除 = LM_EIO_CLEAR_FILE 标记文件出现（由测试进程在窗口断言完成后显式创建）——服务端
// ingest 节拍可能在同一 MCP 调用内多轮执行，fired-once 会在第二轮自愈使故障窗口不可观察；
// 标记闸门保证解除前任何轮次都稳定 EIO（窗口状态收敛：反复 persist-failed + 通知保留），解除后
// （会话 2，普通 server 无驱动器）按保留通知原路恢复。
import fs from "node:fs";
const target = process.env.LM_EIO_RENAME_TARGET ?? "";
const clearMarker = process.env.LM_EIO_CLEAR_FILE ?? "";
if (target) {
  const orig = fs.renameSync.bind(fs);
  fs.renameSync = function (src, dst, ...rest) {
    if (String(dst) === target && String(src).endsWith(".tmp") && (!clearMarker || !fs.existsSync(clearMarker))) {
      const e = new Error(`EIO: injected rename failure, rename '${src}' -> '${dst}'`);
      e.code = "EIO";
      e.errno = -5;
      e.syscall = "rename";
      throw e;
    }
    return orig(src, dst, ...rest);
  };
}
await import(new URL("../../server/memory-server.mjs", import.meta.url).href); // 真实生产服务端模块
