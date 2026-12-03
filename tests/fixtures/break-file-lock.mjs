// R4 (P0-03) 测试专用 hook：让 settings.mjs 的动态 import('.../server/file-lock.mjs')
// 真实失败（模块实例化即抛错），构造「文件锁基础设施不可用」场景——不触碰仓库文件，零跨进程竞态。
// 仅由 tests/permission-invariants.test.mjs 经 NODE_OPTIONS=--import 显式注入测试子进程。
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier.endsWith('server/file-lock.mjs'))
    return { url: 'data:text/javascript,' + encodeURIComponent('throw new Error("node:sqlite unavailable (R4 P0-03 test: lock infrastructure broken)");'), shortCircuit: true };
  return next(specifier, context);
} });
