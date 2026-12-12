import fs from 'node:fs';
let s = fs.readFileSync('server/index-consistency.mjs', 'utf8');
const oldLine = '      const hit = db.prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? AND rowid = ?`).get(`"${token}"`, m.id);';
const newLine = '      const hit = db.prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH ? AND rowid = ?`).get(token, m.id);';
if (!s.includes(oldLine)) { console.error('miss'); process.exit(1); }
s = s.replace(oldLine, newLine);
fs.writeFileSync('server/index-consistency.mjs', s);
console.log('OK');
