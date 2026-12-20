import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { rebuildEdges } from '../server/graph.mjs';
import { backupMemory } from '../server/backup.mjs';
import { createTaskLookup } from '../plugin/lib/task-recall.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const current = process.env.LM_TEST_PACKAGE || root;

test('v0.19.9 real server → upgrade → restart → personal copy → offline restore', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-real-upgrade-'));
  t.after(() => fs.rmSync(tmp, {recursive:true, force:true}));
  const old = path.join(tmp, 'old');
  const store = path.join(tmp, 'data');
  const restored = path.join(tmp, 'restored');
  for (const dir of [old, store, restored]) fs.mkdirSync(dir);
  const archive = execFileSync('git', ['archive','v0.19.9','server','plugin','package.json'], {cwd:root,maxBuffer:32*1024*1024});
  execFileSync('tar', ['xf','-','-C',old], {input:archive});
  fs.symlinkSync(path.join(root,'node_modules'), path.join(old,'node_modules'), 'dir');
  const dbPath = path.join(store,'memory.db');
  const snapshot = () => fs.readFileSync(path.join(store,'current.md'),'utf8');
  const env = {HOME:tmp, DSH_HOME:tmp, LM_EMBED:'0', LM_REMOTE_DISABLED:'1', PATH:process.env.PATH};
  const cache = process.env.LM_TEST_BILINGUAL_CACHE;
  if (cache) Object.assign(env,{LM_EMBED:'1', LM_EMBED_CACHE:cache});
  function vectors() {
    const db = new DatabaseSync(dbPath,{readOnly:true});
    try {
      const row = db.prepare('SELECT emb,emb_en FROM memories WHERE id=1').get();
      assert.ok(row.emb?.length && row.emb_en?.length);
      return row;
    } finally { db.close(); }
  }
  async function session(base, dir, run) {
    const c = new Client({name:'upgrade',version:'1'});
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(base,'server/memory-server.mjs')],
      env:{...env, LM_MEMORY_DIR:dir}, stderr:'ignore'}));
    try {
      assert.equal(c.getServerVersion().version,base === old ? '0.19.9' : JSON.parse(fs.readFileSync(path.join(base,'package.json'))).version);
      await run(async (name,args) => (await c.callTool({name:'memory_'+name,arguments:args})).content[0].text);
    } finally { await c.close(); }
  }
  const marker = 'quartzguest';
  await session(old,store,async call => {
    assert.match(await call('remember',{content:marker,valid_from:'2024-01-01'}),/id=1/);
    assert.match(await call('remember',{content:'blockedfixture'}),/id=2/);
    assert.match(snapshot(),/quartzguest/);
  });
  const originalVectors = cache && vectors();
  await backupMemory(dbPath,path.join(restored,'memory.db'));
  let identity;
  for (const pass of [1,2]) {
    await session(current,store,async call => {
      assert.doesNotMatch(snapshot(),/quartzguest|blockedfixture/);
      for (const q of [{id:1},{query:marker}]) assert.match(await call('recall',q),/quartzguest/);
      if (pass===1) assert.match(await call('remember',{content:'newfixture',expires_at:'2039-01-01T00:00:00Z'}),/id=3/);
      else {
        assert.match(await call('recall',{id:3}),/newfixture/);
        assert.match(await call('remember',{content:'danglingfixture #1'}),/id=4/);
      }
    });
    if (cache) assert.deepEqual(vectors(),originalVectors);
    const db = new DatabaseSync(dbPath);
    try {
      const meta = key => db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
      assert.equal(meta('schema_version'),'7');
      assert.ok(meta('memory_identity_id'));
      identity ??= meta('memory_identity_id');
      assert.equal(meta('memory_identity_id'),identity);
      if (pass===1) db.exec(`CREATE TRIGGER prevent_regression BEFORE INSERT ON meta
        WHEN NEW.key='schema_version' AND NEW.value!='7' BEGIN SELECT RAISE(ABORT,'schema regression'); END;`);
      else {
        assert.ok(db.prepare('SELECT 1 FROM edges WHERE src=4 OR dst=4').get());
        db.exec(`UPDATE memories SET invalidated=1 WHERE id=2;
          INSERT INTO memory_evidence_deps VALUES (4,'missing','job',1,'hash',datetime('now'))`);
        rebuildEdges(db);
        assert.equal(db.prepare('SELECT 1 FROM edges WHERE src=4 OR dst=4').get(), undefined);
      }
    } finally { db.close(); }
  }
  const lookup = createTaskLookup(dbPath,{timeoutMs:3000});
  assert.equal(await lookup([marker]),1);
  assert.equal(await lookup(['blockedfixture']),null);
  assert.equal(await lookup(['danglingfixture']),null);
  execFileSync(process.execPath,[path.join(current,'scripts/migrate-to-personal.mjs'),'--memory-dir',store],{env});
  const copy = new DatabaseSync(path.join(store,'personal-v1/memory.db'),{readOnly:true});
  try {
    assert.deepEqual(copy.prepare('SELECT content FROM memories ORDER BY id').all().map(r=>r.content),[marker,'newfixture']);
    assert.equal(copy.prepare('SELECT starts FROM validity WHERE memory_id=1').get().starts,'2024-01-01');
    assert.equal(copy.prepare('SELECT expires_at FROM memories WHERE id=3').get().expires_at,'2039-01-01T00:00:00Z');
  } finally { copy.close(); }
  await session(old,restored,async call => {
    assert.match(await call('recall',{id:1}),/quartzguest/);
    assert.doesNotMatch(await call('recall',{id:3}),/newfixture/);
  });
});
