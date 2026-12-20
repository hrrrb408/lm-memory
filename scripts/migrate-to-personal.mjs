// Offline, one-time migration. Publish only a complete, verified database.
// A personal store is independent. Never merge or overwrite an existing library.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { backupMemory } from '../server/backup.mjs';
import { visibleMemorySql } from '../server/read-guard.mjs';

const args = process.argv.slice(2);
const index = args.indexOf('--memory-dir');
if (index >= 0 && (!args[index+1] || args[index+1].startsWith('--'))) throw Error('Missing --memory-dir value');
const base = path.resolve(index >= 0 ? args[index+1] : process.env.LM_MEMORY_DIR ??
  path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'memory'));
const source = path.join(base,'memory.db');
const directory = path.join(base,'personal-v1');
const destination = path.join(directory,'memory.db');
const marker = 'personal_import_snapshot_v1';
const has = (db,name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const count = db => db.prepare(`SELECT count(*) n FROM memories m WHERE status='active'
  AND ${visibleMemorySql(db)} ${has(db,'validity') ? 'AND NOT EXISTS (SELECT 1 FROM validity v WHERE v.memory_id=m.id AND v.ends IS NOT NULL)' : ''}`).get().n;

if (!fs.lstatSync(source).isFile()) throw Error('Expected a regular source database');
if (args.includes('--dry-run')) {
  const db = new DatabaseSync(source,{readOnly:true});
  try { console.log('active rows to copy:',count(db)); } finally { db.close(); }
  console.log('dry run: nothing written');
  process.exit(0);
}
process.umask(0o077);
const stage = fs.mkdtempSync(path.join(base,'.personal-import-'));
try {
  const copy = path.join(stage,'memory.db');
  await backupMemory(source,copy);
  const digest = createHash('sha256').update(fs.readFileSync(copy)).digest('hex');
  const db = new DatabaseSync(copy);
  let n;
  try {
    n = count(db);
    console.log('active rows to copy:',n);
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
    // Keep historical IDs, revision chains, usage, vectors, provenance and
    // suppression. Drop inaccessible records and their derived data together.
    db.exec(`CREATE TEMP TABLE excluded AS SELECT m.id FROM memories m
      WHERE NOT (${visibleMemorySql(db)}) ${has(db,'validity') ? "OR (m.status='active' AND EXISTS (SELECT 1 FROM validity v WHERE v.memory_id=m.id AND v.ends IS NOT NULL))" : ''}`);
    for (const table of ['provenance','validity','corroboration','memory_evidence_deps','passage_vectors','legacy_source_deps']) {
      if (has(db,table)) db.exec(`DELETE FROM ${table} WHERE memory_id IN (SELECT id FROM excluded)`);
    }
    if (has(db,'edges')) db.exec('DELETE FROM edges WHERE src IN (SELECT id FROM excluded) OR dst IN (SELECT id FROM excluded)');
    db.exec(`UPDATE memories SET supersedes=NULL WHERE supersedes IN (SELECT id FROM excluded);
      DELETE FROM memories WHERE id IN (SELECT id FROM excluded);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      DELETE FROM meta WHERE key IN ('profile','last_seen_host','view_freshness_fp');`);
    if (has(db,'outbox')) db.exec('DELETE FROM outbox');
    if (has(db,'relearn_grants')) db.exec('DELETE FROM relearn_grants');
    if (has(db,'extract_jobs')) db.exec("UPDATE extract_jobs SET status='failed',last_note='personal-import-no-worker',owner=NULL WHERE status IN ('pending','running')");
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('memory_identity_id',?),(?,?)").run(randomUUID(),marker,digest);
    if (has(db,'memories_fts')) db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild'); INSERT INTO memories_fts(memories_fts,rank) VALUES('integrity-check',1)");
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
    if (count(db)!==n || db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) throw Error('Personal database verification failed');
  } finally { db.close(); }
  if (!fs.existsSync(directory)) fs.mkdirSync(directory,{mode:0o700});
  if (!fs.lstatSync(directory).isDirectory()) throw Error('Refusing linked personal directory');
  if (fs.existsSync(destination)) {
    if (!fs.lstatSync(destination).isFile()) throw Error('Refusing linked personal database');
    const prior = new DatabaseSync(destination,{readOnly:true});
    try {
      if (!has(prior,'meta') || prior.prepare('SELECT value FROM meta WHERE key=?').get(marker)?.value!==digest)
        throw Error('Existing personal database or changed source. Refusing to merge or overwrite.');
    } finally { prior.close(); }
    console.log(`copied 0, already present ${n} (snapshot already imported); destination unchanged`);
  } else {
    if (fs.readdirSync(directory).length) throw Error('Personal directory not empty; refusing to mix stores');
    fs.linkSync(copy,destination);
    console.log(`copied ${n}, already present 0, refused 0, failed 0`);
  }
} finally { fs.rmSync(stage,{recursive:true,force:true}); }
