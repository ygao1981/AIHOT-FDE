import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { loadConfig } from '../src/config.mjs';
import { MuseSync,validateMuseIndex,validateMuseEdition,museChecks,museDigest,museKey } from '../src/muse.mjs';
import { museView,museMarkdown } from '../src/muse-view.mjs';
import { createApp } from '../src/server.mjs';
import { importArticle } from '../src/collect.mjs';
const edition=(category='fde-daily',day='2026-12-10')=>({source:'muse',id:`${category}-${day}`,category,date:day,title:'Synthetic briefing',summary:'Synthetic only',items:[{title:'Synthetic engineering evidence',url:'https://example.org/engineering?b=2&utm_source=test&a=1#part',body:'# Synthetic body\n\nThis fictional material concerns access controls and enterprise integration.\n\n```js\nconst sample = true;\n```\n\n全文末尾独有词',source_level:'P0',tags:['fiction']}]});
const entry=d=>({id:d.id,category:d.category,date:d.date,path:`feed/${d.category}/${d.date}.json`,items:d.items.length});
const index=ds=>({source:'muse',generated_at:'2026-12-10T20:00:00+08:00',feeds:ds.map(entry)});
// Retain isolated test databases for inspection; no filesystem cleanup is performed.
function setup(){const dir=mkdtempSync(join(tmpdir(),'fde-muse-'));const store=new Store(dir);const config=loadConfig({FDE_DATA_DIR:dir,FDE_MUSE_REPO:'fiction/fixture',FDE_ACCESS_TOKEN:'a'.repeat(40),FDE_MODEL_PROVIDER:'off'});return {store,config,close(){store.close();}};}
test('Muse accepts five categories and rejects nonprofessional categories, unsafe URLs and remote paths',()=>{
  for(const category of ['fde-daily','kb-watch','skill-watch','mcp-watch','fde100']){const d=edition(category);validateMuseEdition(d,entry(d));validateMuseIndex(index([d]));}
  for(const patch of [{category:'meetings'},{path:'../push.sh'},{date:'2026-99-10'},{id:'wrong'}])assert.throws(()=>validateMuseIndex({source:'muse',feeds:[{...entry(edition()),...patch}]}));
  for(const url of ['file:///C:/private','http://127.0.0.1/private'])assert.throws(()=>validateMuseEdition({...edition(),items:[{...edition().items[0],url}]},entry(edition())));
});
test('Muse URL dedup preserves meaningful parameters and hashes ignore object key order',()=>{
  assert.equal(museKey('https://example.org/engineering/?b=2&a=1&utm_x=a'),museKey('http://example.org/engineering?a=1&b=2#x'));
  assert.notEqual(museKey('https://example.org/?id=1'),museKey('https://example.org/?id=2'));
  const d=edition();assert.equal(museDigest(d),museDigest(Object.fromEntries(Object.entries(d).reverse())));
});
test('Muse immutable editions link URL aliases to old research without changing any original article fields',()=>{
  const c=setup(),s=c.store;try{
    const old=s.upsertArticle({url:'https://example.org/engineering/?b=2&a=1',title:'Original title',body:'Original body',status:'analyzed'}).article;
    s.db.prepare("UPDATE articles SET personal_notes='private fixture',analysis_json=? WHERE id=?").run(JSON.stringify({summary:'existing research'}),old.id);
    const before=s.db.prepare('SELECT * FROM articles WHERE id=?').get(old.id),d=edition();d.items[0].title+=' 81%_literal';
    assert.deepEqual(s.importMuseEdition(d,museDigest(d),'a'.repeat(40)),{added:0,reused:1});
    assert.deepEqual(s.db.prepare('SELECT * FROM articles WHERE id=?').get(old.id),before);
    assert.equal(s.importMuseEdition(d,museDigest(d),'b'.repeat(40)).reused,1);
    assert.throws(()=>s.importMuseEdition({...d,summary:'changed'},'different','c'.repeat(40)));
    assert.equal(s.db.prepare('SELECT count(*) n FROM muse_items').get().n,1);
    assert.equal(s.listArticles({q:'全文末尾独有词'}).items[0].id,old.id);
    assert.equal(s.listArticles({q:'Synthetic engineering evidence'}).items[0].id,old.id);
    assert.equal(s.listArticles({q:'81%_literal'}).items[0].id,old.id);
    const again=s.upsertArticle({url:'https://example.org/engineering?a=1&b=2',title:'Collected alias'});assert.equal(again.created,false);assert.equal(again.article.id,old.id);
    assert.equal(s.db.prepare('SELECT count(*) n FROM attempts').get().n,0);
  }finally{c.close();}
});
test('A Muse-first URL can later receive platform text without losing its independent commentary or notes',async()=>{
  const c=setup(),s=c.store;try{
    const d=edition();s.importMuseEdition(d,museDigest(d),'a');const old=s.listArticles().items[0];s.editArticle(old.id,{personalNotes:'keep this fictional note'});
    const body='Enterprise AI integration with access controls, retrieval evaluation, deployment recovery and human review. '.repeat(12);
    let calls=0;const result=await importArticle(s,{url:d.items[0].url},c.config,{fetcher:async url=>{calls++;return {url,text:`<html><head><title>Engineering example</title></head><body><article><h1>Engineering example</h1><p>${body}</p></article></body></html>`};}});
    assert.equal(calls,1);assert.equal(result.created,false);assert.equal(result.article.id,old.id);assert.equal(result.article.bodyKind,'page');
    assert.ok(result.article.body.includes('deployment recovery'));assert.equal(result.article.personalNotes,'keep this fictional note');assert.equal(result.article.muse[0].body,d.items[0].body);
    s.db.prepare('UPDATE articles SET analysis_json=? WHERE id=?').run(JSON.stringify({summary:'protected research'}),old.id);
    const before=s.db.prepare('SELECT * FROM articles WHERE id=?').get(old.id);
    await importArticle(s,{url:d.items[0].url},c.config,{fetcher:async()=>{throw new Error('must not fetch again');}});
    assert.deepEqual(s.db.prepare('SELECT * FROM articles WHERE id=?').get(old.id),before);
  }finally{c.close();}
});
test('Muse imports are atomic and preserve full long text independently of research input limits and retention',()=>{
  const c=setup(),s=c.store;try{
    const d=edition();d.items.push({...d.items[0],url:'https://example.org/second'});
    assert.throws(()=>s.importMuseEdition(d,museDigest(d),'a',1));assert.equal(s.museEditions().length,0);assert.equal(s.listArticles().total,0);
    const long=edition('fde100');long.items[0].body='开源案例原文'.repeat(25000)+'结束标记';s.importMuseEdition(long,museDigest(long),'a');
    const view=museView(s,{state:()=>({})},new URLSearchParams('q=结束标记'));assert.ok(museMarkdown(view).includes('结束标记'));
    assert.equal(view.editions[0].items[0].body,long.items[0].body);
    s.db.prepare("UPDATE articles SET created_at='2020-01-01'").run();s.retention(60);assert.equal(s.listArticles().total,1);
  }finally{c.close();}
});
test('Muse category checks are unknown without per-category evidence regardless of generated_at',()=>{
  assert.ok(museChecks({generated_at:new Date().toISOString()}).every(c=>c.status==='unknown'));
  const checks=museChecks({checks:{'fde-daily':{status:'no_update',checked_at:'2026-12-10T12:00:00Z',business_date:'2026-12-10',new_items:0,delivery:'pushed'},'kb-watch':{status:'no_update'}}});
  assert.equal(checks[0].status,'no_update');assert.equal(checks[1].status,'unknown');assert.equal(checks[2].status,'unknown');
});
test('Muse failed historical gaps retry after restart; concurrent syncs share one task and success schedules 30 minutes',async()=>{
  const c=setup(),{store,config}=c;let broken=true,reads=0;const ds=[edition(),edition('kb-watch','2026-12-07')];
  const reader={async snapshot(){return {sha:'a'.repeat(40),index:index(ds),async read(e){reads++;if(broken&&e.category==='kb-watch')throw new Error('offline');return ds.find(d=>d.id===e.id);}};}};
  const sync=new MuseSync(store,config,{reader,now:()=>1000000});let restarted;
  try{
    const first=sync.sync();assert.equal(sync.sync(),first);await first;assert.equal(store.museEditions().length,1);assert.equal(sync.state().failures,1);assert.equal(Date.parse(sync.state().nextAt),1060000);
    broken=false;restarted=new MuseSync(store,config,{reader,now:()=>1060000});await restarted.sync();assert.equal(store.museEditions().length,2);assert.equal(Date.parse(restarted.state().nextAt),2860000);
    const before=reads;await restarted.sync();assert.equal(reads,before);assert.equal(store.listArticles().total,1);
    assert.equal(store.db.prepare('SELECT count(*) n FROM attempts').get().n,0);
  }finally{await sync.stop();await restarted?.stop();c.close();}
});
test('Muse HTTP endpoints enforce authentication and origin and export only through the private boundary',async()=>{
  const c=setup();let calls=0;const muse={state:()=>({enabled:true,busy:false}),sync:()=>{calls++;return Promise.resolve();}};
  const config={...c.config,port:3218,baseUrl:'http://127.0.0.1:3218'},app=createApp(c.store,{},config,{muse});
  try{
    await new Promise(ok=>app.listen(3218,'127.0.0.1',ok));assert.equal((await fetch(config.baseUrl+'/api/muse')).status,401);
    assert.equal((await fetch(config.baseUrl+'/api/muse/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,403);
    const headers={Authorization:'Bearer '+config.accessToken,'Content-Type':'application/json'};
    assert.equal((await fetch(config.baseUrl+'/api/muse/sync',{method:'POST',headers,body:'{}'})).status,202);assert.equal(calls,1);
    assert.equal((await fetch(config.baseUrl+'/api/muse/export',{headers})).status,200);
  }finally{await new Promise(ok=>app.close(ok));c.close();}
});
test('Muse timers actually trigger a retry and a later thirty-minute sync without a model worker',async()=>{
  const c=setup();let clock=1000000,callback,delay,calls=0,offline=true;
  const d=edition(),reader={async snapshot(){calls++;if(offline)throw new Error('offline');return {sha:'a'.repeat(40),index:index([d]),read:async()=>d};}};
  const sync=new MuseSync(c.store,c.config,{reader,now:()=>clock,setTimer:(fn,ms)=>{callback=fn;delay=ms;return {};},clearTimer:()=>{callback=null;}});
  try{
    sync.start();await sync.task;assert.equal(calls,1);assert.equal(delay,60000);
    offline=false;clock+=delay;callback();await sync.task;assert.equal(calls,2);assert.equal(delay,1800000);
    clock+=delay;callback();await sync.task;assert.equal(calls,3);assert.equal(c.store.museEditions().length,1);
    assert.equal(c.store.db.prepare('SELECT count(*) n FROM attempts').get().n,0);
  }finally{await sync.stop();c.close();}
});
test('Muse stable item IDs survive URL changes and check history survives a later business day',async()=>{
  const c=setup(),s=c.store;
  try{
    const d=edition();d.items[0].id='stable';
    const next=edition('fde-daily','2026-12-11');next.items[0].id='stable';next.items[0].url='https://example.org/new';
    let day=d;
    const reader={snapshot:async()=>({sha:day.date,index:{...index([day]),checks:{'fde-daily':{business_date:day.date,checked_at:day.date+'T11:00:00+08:00',new_items:1,delivery:'pushed',status:'updated'}}},read:async()=>day})};
    const sync=new MuseSync(s,c.config,{reader});
    try{
      await sync.sync();day=next;await sync.sync();await sync.sync();
      assert.equal(s.museEditions().length,2);
      assert.equal(s.db.prepare('SELECT count(*) n FROM articles').get().n,1);
      for(const date of [d.date,next.date])assert.equal(museView(s,sync,new URLSearchParams({date})).checks[0].business_date,date);
      assert.equal(museView(s,sync,new URLSearchParams({date:'2026-12-08'})).checks[0].status,'unknown');
    }finally{await sync.stop();}
  }finally{c.close();}
});
