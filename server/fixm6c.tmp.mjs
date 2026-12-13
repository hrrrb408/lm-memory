import fs from 'node:fs';
let s = fs.readFileSync('server/memory-server.mjs', 'utf8');
// M6 L0 declared：commitMemoryTx 的 INSERT/UPDATE 携带 expires_at（用户显式声明经工具参数传入）
// 定位 commitMemoryTx 内的 INSERT INTO memories
const insIdx = s.indexOf('INSERT INTO memories (id, kind, content, tags, source, status, created_at, updated_at');
if (insIdx < 0) { console.error('ins anchor miss'); process.exit(1); }
console.log('INSERT 形态:', s.slice(insIdx, insIdx + 200).replace(/\n/g, ' | '));
