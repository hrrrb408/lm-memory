import { createHash } from 'node:crypto';
// Include the complete input, model and query/passage role; never truncate cache identity.
export function embeddingCacheKey(model, text, isQuery, prefix = '') {
  return createHash('sha256').update(JSON.stringify([model, isQuery, prefix, text])).digest('hex');
}

export function rrfScore(id, rankings, k = 60) {
  return rankings.reduce((sum, ranks) => sum + (ranks.has(id) ? 1 / (k + 1 + ranks.get(id)) : 0), 0);
}

// Keep whole records, never chop evidence text. Exact ID reads bypass this search budget.
export function boundedRecall(hits, related, maxBytes, expand = false) {
  const original = expand ? { hits, related } : hits;
  if (Buffer.byteLength(JSON.stringify(original, null, 1)) <= maxBytes) return original;
  const result = { hits: [], related: [], budget: { max_bytes: maxBytes, omitted: hits.length + related.length,
    notice: '搜索预算已满；用 memory_recall id 精确读取全文。' } };
  for (const [key, rows] of [['hits', hits], ['related', related]]) {
    for (const row of rows) {
      result[key].push(row); result.budget.omitted--;
      if (Buffer.byteLength(JSON.stringify(result, null, 1)) > maxBytes) {
        result[key].pop(); result.budget.omitted++;
      }
    }
  }
  return result;
}

export function boundedIndex(text, maxBytes = 25 * 1024, maxLines = 200) {
  const lines = text.trimEnd().split('\n');
  if (Buffer.byteLength(text) <= maxBytes && lines.length <= maxLines) return text;
  const kept = [];
  let bytes = 0, omitted = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line + '\n');
    if (bytes + size <= maxBytes - 256 && kept.length < maxLines - 2) { kept.push(line); bytes += size; }
    else omitted++;
  }
  return kept.join('\n') + `\n\n> 注入预算已满，省略 ${omitted} 行；memory_list 可列出条目，memory_recall id 可取全文。\n`;
}

// BCR-3/FIX-3：结构化无歧义任务键——JSON 数组双段编码（sid/rev 含 "|" 也不歧义）；
// decode 兼容旧拼接格式（含单个 "|" 的旧键原样拆分，多段属 rev 合法内容时取首段为 sid 其余归 rev）。
export function encodeJobKey(sessionId, revision) {
  return Buffer.from(JSON.stringify([String(sessionId), String(revision)])).toString("base64url");
}
export function decodeJobKey(key) {
  const raw = Buffer.from(key, "base64url").toString("utf8");
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr) && arr.length === 2) return { sessionId: String(arr[0]), revision: String(arr[1]), legacy: false };
  } catch {}
  const i = raw.indexOf("|");
  if (i > 0) return { sessionId: raw.slice(0, i), revision: raw.slice(i + 1), legacy: true };
  return null;
}
