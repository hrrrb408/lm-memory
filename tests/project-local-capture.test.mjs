import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import apply from '../plugin/lib/index.js';
import { createProjectRouter } from '../plugin/lib/project-tools.mjs';

for (const split of [false, true]) test('project confirmation → queue → real MCP, episodicSplit=' + split, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'local-confirmation-'));
  const repo = path.join(root,'repo'), memoryDir = path.join(root,'store');
  execFileSync('git',['init','-q',repo]);
  const handlers = {}, tools = new Map(), dispose = [];
  const ctx = {
    on:(event,fn) => { handlers[event] = fn; },
    inject:(_,fn) => fn(ctx), effect:fn => dispose.push(fn()),
    connection:{fetch:{register:()=>{}}},
    tools:{register:def => { tools.set(def.name,def); return () => tools.delete(def.name); }},
  };
  t.after(() => { for (const f of dispose) f?.(); fs.rmSync(root,{recursive:true,force:true}); });
  apply(ctx,{memoryDir,projectMemory:true,confirmedOutcomes:true,allowRemote:false,
    ...(split ? {episodicSplit:true} : {}), minUserMessages:100});
  const id = 'session-' + randomUUID(), time = Date.now();
  const content = 'Quartz build uses local storage';
  const text = text => [{type:'text',text}];
  const events = [];
  const add = (type,data) => events.push({type,data,seq:events.length,time:time+events.length});
  for (const turn of [1,2]) {
    add('turn/start',{turn});
    add('user/message',{turn,source:{kind:'user'},content:text(turn===1 ? 'quartz question' : '别记 private-marker')});
    add('assistant/message',{turn,message:{content:text(turn===1 ? content : 'private-answer')}});
    if (turn===1) add('user/message',{turn,source:{kind:'user'},content:text('确认结论：'+content)});
    add('turn/end',{turn,status:'completed'});
  }
  const session = {id,header:{id,isSeeded:false,createdAt:time,cwd:repo},ownEvents:()=>events};
  await handlers['agent/pre-step']({agent:{session}},async()=>{});
  await handlers['workspace/session-stop']({sessionId:id});
  const dir = await createProjectRouter(memoryDir,0).bind(session);
  const file = path.join(dir,'pending-local.jsonl');
  const queue = fs.readFileSync(file,'utf8');
  assert.doesNotMatch(queue,/private-marker|private-answer/);
  assert.equal(queue.trim().split('\n').length,split ? 2 : 1);
  const recall = () => tools.get('mcp__lm_project__memory_recall').execute({query:'Quartz'}, {agent:{session},signal:new AbortController().signal});
  assert.match(await recall(),/Quartz build/);
  fs.writeFileSync(file,queue);
  await recall();
  const db = new DatabaseSync(path.join(dir,'memory.db'),{readOnly:true});
  try {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE kind='fact' AND content=?").get(content).n,1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE kind='episode'").get().n,Number(split));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM extract_jobs').get().n,0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM provenance WHERE session_id=?').get(id).n,split ? 2 : 1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE created_at LIKE '1970%'").get().n,0);
  } finally { db.close(); }
});
