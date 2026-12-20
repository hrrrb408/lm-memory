import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixture } from './helpers.mjs';

test('correction cannot revive a forgotten claim, duplicate another row or suppress itself', async t => {
  const f = await fixture();
  t.after(()=>f.close());
  const a=await f.remember('Archive amber'), b=await f.remember('Keep the blue channel');
  await f.remember('Existing separate record');
  await f.call('memory_forget',{id:a});
  for (const [content,re] of [['Archive   amber',/^RELEARN_REQUIRED/],['Keep the  blue channel',/^UNCHANGED/],['Existing separate record',/^EXISTS/]]) {
    assert.match(await f.call('memory_correct',{id:b,content,expected_version:1}),re);
  }
  assert.equal(f.db.prepare('SELECT count(*) n FROM memories').get().n,3);
  assert.equal(f.db.prepare('SELECT count(*) n FROM suppression').get().n,1);
  assert.equal((await f.recall({id:b}))[0].v,1);
  await f.call('memory_forget',{id:a,hard:true});
  assert.match(await f.call('memory_correct',{id:b,content:'Archive amber',expected_version:1}),/^RELEARN_REQUIRED/);
});

test('legacy provenance, paused job, suppression repair and complete personal copy',async t=>{
  const f=await fixture({LM_REMOTE_DISABLED:'1'});
  t.after(()=>f.close());
  const one=await f.remember('Legacy first'), two=await f.remember('Legacy second');
  const old=await f.remember('Unchanged text'), stamp='2026-01-02T00:00:00.000Z';
  const hash=(await import('node:crypto')).createHash('sha256').update('Unchanged text').digest('hex');
  f.db.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(old);
  f.db.prepare("INSERT INTO memories(kind,version,source,status,content,supersedes,created_at,updated_at) VALUES('fact',2,'agent-correct','active','Unchanged text',?,?,?)").run(old,stamp,stamp);
  f.db.prepare('INSERT INTO suppression VALUES(?,?)').run(hash,stamp);
  f.db.exec(`INSERT INTO suppression VALUES('other','earlier');
    INSERT INTO extract_jobs(session_id,revision,status,owner,legacy_fenced,lease_epoch,updated_at) VALUES('test-old','rev','running','stale',1,0,datetime('now'))`);
  for (const id of [one,two]) f.db.prepare("INSERT INTO provenance(memory_id,session_id,revision,evidence) VALUES(?,'test-old','rev','[{}]')").run(id);
  f.db.prepare("UPDATE memories SET used_count=3,emb=x'1234',emb_en=x'5678' WHERE id=?").run(two);
  const jobs=path.join(f.dir,'extraction-jobs');
  fs.mkdirSync(jobs,{recursive:true});
  fs.writeFileSync(path.join(jobs,'test-old.json'),JSON.stringify({sessionId:'test-old',rev:'rev'}));
  const c=new Client({name:'legacy',version:'1'});
  await c.connect(new StdioClientTransport({command:process.execPath,args:['server/memory-server.mjs'],
    env:{...process.env,LM_MEMORY_DIR:f.dir,LM_REMOTE_DISABLED:'1',LM_EMBED:'0'},stderr:'ignore'}));
  await c.close();
  assert.equal(f.db.prepare('SELECT count(*) n FROM legacy_source_deps').get().n,2);
  assert.equal(f.db.prepare('SELECT hash FROM suppression').get().hash,'other');
  assert.equal(f.db.prepare('SELECT count(*) n FROM suppression').get().n,1);
  assert.equal(f.db.prepare('SELECT status FROM extract_jobs').get().status,'pending');
  assert.ok(fs.existsSync(path.join(jobs,'test-old.json')));
  const migrate=()=>execFileSync(process.execPath,['scripts/migrate-to-personal.mjs','--memory-dir',f.dir],{stdio:'pipe'});
  migrate();migrate();
  const copy=new DatabaseSync(path.join(f.dir,'personal-v1','memory.db'),{readOnly:true});
  try {
    assert.equal(copy.prepare('SELECT count(*) n FROM memories').get().n,4);
    assert.equal(copy.prepare('SELECT count(*) n FROM provenance').get().n,2);
    assert.equal(copy.prepare('SELECT count(*) n FROM legacy_source_deps').get().n,2);
    assert.equal(copy.prepare('SELECT hash FROM suppression').get().hash,'other');
    assert.equal(copy.prepare("SELECT count(*) n FROM memories WHERE used_count=3 AND hex(emb)='1234' AND hex(emb_en)='5678'").get().n,1);
  } finally {copy.close();}
  const result=await f.call('memory_correct',{id:two,expected_version:1,content:'Legacy corrected'});
  const next=Number(result.match(/id=(\d+)/)?.[1]);
  assert.ok(next);
  await f.call('memory_forget',{id:one});
  assert.equal((await f.recall({id:next})).length,0);
  assert.match(await f.call('memory_correct',{id:next,expected_version:2,content:'Forbidden'}),/^SOURCE_INVALIDATED/);
  assert.throws(migrate,/Existing personal database|Command failed/);
});
