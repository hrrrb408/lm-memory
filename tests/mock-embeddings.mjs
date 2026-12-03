// Deterministic model double, loaded only by test subprocesses. Never accesses model caches/network.
// M0-A-R4 (P1-03)：新增可选探针（仅在测试显式注入 env 时激活，生产/其他测试零行为变化）——
//   LM_MOCK_PROBE=<文件路径>：pipeline 工厂每次被调用时追加一行 {model, allowRemoteModels}，
//   用于行为级断言「hfPipeline 初始化时的实际 allowRemoteModels 取值」（embed 授权门运行时重验）。
//   LM_MOCK_FAIL=1：pipeline 工厂返回的 encoder 抛错（构造「模型加载失败 → 失败重试」路径）。
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@huggingface/transformers') return { url: 'data:text/javascript,' + encodeURIComponent(`
    export const env = {};
    let probeWrites = 0;
    async function probe(model) {
      if (!process.env.LM_MOCK_PROBE || probeWrites >= 16) return;
      probeWrites++;
      try {
        const fs = await import('node:fs');
        fs.appendFileSync(process.env.LM_MOCK_PROBE, JSON.stringify({ model, allowRemoteModels: env.allowRemoteModels === true }) + '\\n');
      } catch {}
    }
    export async function pipeline(task, model) {
      await probe(model);
      if (process.env.LM_MOCK_FAIL === '1') throw new Error('mock embed init failure (P1-03 retry path)');
      const encoder = async (text) => ({ data: new Float32Array(text.endsWith("TailB") ? [0, 1] : [1, 0]) });
      return encoder;
    }
  `), shortCircuit: true };
  return next(specifier, context);
} });
