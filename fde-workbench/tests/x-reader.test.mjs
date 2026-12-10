import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createServer as reservePort } from 'node:net';
import { once } from 'node:events';
import { XReader, normalizeXRead, xReadTarget } from '../src/x-reader.mjs';
import { fetchText, fetchXImage, closeFetcher } from '../src/fetch.mjs';
import { Store } from '../src/store.mjs';
import { Worker } from '../src/worker.mjs';
import { createApp } from '../src/server.mjs';
import { AppError, loadConfig } from '../src/config.mjs';
import { prepareArticle, analysisKey } from '../src/analysis.mjs';
import { fixture, add, body, output } from './helpers.mjs';

const python=process.env.FDE_X_PYTHON_BIN||(process.platform==='win32'?'python':'python3');
const hasPython=spawnSync(python,['--version'],{encoding:'utf8',windowsHide:true}).status===0;
const pythonOptions={skip:hasPython?false:'Python 3.9+ is required for the optional X parser integration tests.'};
const id='2100000000000000001',next='2100000000000000002',quoted='2100000000000000003';
const target=`https://x.com/synthetic/status/${id}`;
const publicDns=async()=>[{address:'93.184.216.34'}];
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPAAAAABJRU5ErkJggg==','base64');
const post=(postId=id,extra={})=>({id_str:postId,user:{screen_name:'synthetic'},created_at:'2026-11-01T01:00:00Z',text:body,...extra});
const simpleRaw=(extra={})=>({start_id:id,posts:[{id,author:'synthetic',text:body,created_at:'2026-11-01T01:00:00Z',content_complete:true,...extra}],ancestors:[],replies:[],quoted:[],diagnostics:{start_included:true,chain_ok:true}});
const fixtureClock=()=>{let value=Date.now();return {now:()=>value,advance:(ms=65000)=>{value+=ms;}};};
function mockPages(records,pages={},seen=[]){
  return async (url,options)=>{
    const u=new URL(url);seen.push(url);
    assert.deepEqual(options.allowedHosts,[u.hostname]);
    assert.equal(options.followRedirects,false);
    assert.ok(['x.com','cdn.syndication.twimg.com'].includes(u.hostname));
    if(u.hostname==='cdn.syndication.twimg.com'){
      const record=records[u.searchParams.get('id')];
      if(!record)throw Object.assign(new AppError('source_http','synthetic missing post'),{httpStatus:404});
      return {url,status:200,contentType:'application/json',text:JSON.stringify(record)};
    }
    const key=u.pathname.split('/').at(-1);
    if(pages[key] instanceof Error)throw pages[key];
    return {url,status:200,contentType:'text/html',text:pages[key]||'<html><main>Synthetic public page</main></html>'};
  };
}

test('X reader: real Python read, explicit import, cache and automatic queue stay model-free',pythonOptions,async t=>{
  const {store,config}=fixture(t,{autoAnalyze:true,xPythonBin:python}),seen=[];
  const reader=new XReader(store,config,{fetcher:mockPages({[id]:post()}, {},seen)});
  t.after(()=>reader.close());
  const read=await reader.read({url:target,mode:'post'});
  assert.equal(read.postId,id);assert.equal(read.posts[0].text,body);assert.equal(read.posts[0].favoriteCount,null);
  assert.equal(read.completeness,'unverified');assert.equal(store.listArticles().items.length,0);
  assert.equal(seen.length,1);
  const duplicate=await reader.read({url:`https://twitter.com/different/status/${id}?s=20`,mode:'post'});
  assert.equal(duplicate.cacheHit,true);assert.equal(duplicate.id,read.id);assert.equal(seen.length,1);
  const imported=reader.import({id:read.id});
  assert.equal(imported.created,true);assert.equal(imported.article.bodyKind,'x_reader');
  assert.equal(imported.article.backfill,true);assert.match(imported.article.body,/输入原帖/);
  assert.equal(reader.import({id:read.id}).created,false);
  const worker=new Worker(store,config,{analyzer:()=>assert.fail('No model should run')});
  assert.equal(worker.refill(),0);assert.equal(store.nextQueued(true),undefined);
  assert.equal(store.overview(config).usage.attempts24h,0);
  assert.equal(store.collectionLimits().addedToday,0);
  assert.equal(store.listLeadGroups().items.length,1);
});

test('X reader: a reply to another author keeps input identity and separate author sections',pythonOptions,async t=>{
  const {store,config}=fixture(t,{xPythonBin:python}),records={
    [id]:post(id,{user:{screen_name:'root_author'},quoted_tweet:post(quoted,{user:{screen_name:'quoted_author'},text:'Synthetic quote: evidence needs verification.'})}),
    [next]:post(next,{user:{screen_name:'reply_author'},in_reply_to_status_id_str:id,text:'Synthetic reply about enterprise RAG evaluation. '+body}),
    [quoted]:post(quoted,{user:{screen_name:'quoted_author'},text:'Synthetic quote: evidence needs verification.'})
  };
  const reader=new XReader(store,config,{fetcher:mockPages(records)});
  const read=await reader.read({url:`https://x.com/reply_author/status/${next}`,mode:'thread'});
  assert.equal(read.postId,next);assert.equal(read.posts[0].author,'root_author');
  assert.equal(read.ancestors[0].id,next);assert.equal(read.ancestors[0].author,'reply_author');
  assert.equal(read.quoted[0].author,'quoted_author');
  assert.match(read.title,/Synthetic reply/);
  assert.ok(read.warnings.some(w=>w.code==='different_author'));
  assert.ok(read.warnings.some(w=>w.code==='public_scope'));
  assert.match(read.body,/其他作者的前置上下文/);assert.match(read.body,/引用帖子/);
  assert.equal(store.overview(config).usage.attempts24h,0);
});

test('X reader: real Python Article reconstruction keeps headings and code as source text',pythonOptions,async t=>{
  const {store,config}=fixture(t,{xPythonBin:python});
  const blocks=[{type:'unstyled',text:'Synthetic retrieval evidence.'},{type:'header-two',text:'Evaluation procedure'},
    {type:'unstyled',text:body},{type:'atomic',text:''}];
  const page=`<script>{"content_state":{"blocks":${JSON.stringify(blocks)}}}</script><div class="x-article-code group"><pre>python evaluate.py --dataset synthetic</pre></div>`;
  const reader=new XReader(store,config,{fetcher:mockPages({[id]:post(id,{article:{title:'Synthetic FDE retrieval evaluation',preview_text:'Synthetic retrieval evidence.'}})},{[id]:page})});
  const read=await reader.read({url:target,mode:'post'});
  assert.equal(read.posts[0].isArticle,true);assert.equal(read.posts[0].truncated,false);
  assert.match(read.posts[0].text,/## Evaluation procedure/);assert.match(read.posts[0].text,/```\npython evaluate.py --dataset synthetic\n```/);
  assert.ok(read.warnings.some(w=>w.code==='article_layout'));
  assert.match(reader.import({id:read.id}).article.body,/evaluate\.py/);
});

test('X reader: optional images survive text refresh, restart and SQLite-only backup',pythonOptions,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'fde-x-photo-test-'));
  let store=new Store(dir),reader;
  t.after(()=>{reader?.close();store.close();rmSync(dir,{recursive:true,force:true});});
  const config={...loadConfig({}),dataDir:dir,xPythonBin:python},clock=fixtureClock(),seen=[];
  const photoUrl='https://pbs.twimg.com/media/synthetic.png';
  const records={[id]:post(id,{mediaDetails:[{type:'photo',media_url_https:photoUrl,original_info:{width:2048,height:1024}}]})};
  let imageRequests=0;
  const options={now:clock.now,fetcher:mockPages(records,{},seen),imageFetcher:(url,network)=>fetchXImage(url,{...network,resolver:publicDns,fetchImpl:async u=>{
    imageRequests++;assert.equal(new URL(u).searchParams.get('name'),'small');
    return new Response(png,{headers:{'content-type':'image/png'}});
  }})};
  reader=new XReader(store,config,options);
  const read=await reader.read({url:target,mode:'post'});
  assert.equal(read.media[0].state,'not_requested');assert.equal(imageRequests,0);
  clock.advance();
  const withPhoto=await reader.read({url:target,mode:'post',media:true});
  assert.equal(withPhoto.cacheHit,true);assert.equal(seen.length,1);assert.equal(imageRequests,1);
  assert.equal(withPhoto.media[0].state,'available');assert.equal(withPhoto.media[0].sourceWidth,2048);
  assert.deepEqual(store.xMedia(withPhoto.media[0].id).data,png);
  const article=reader.import({id:read.id}).article;
  clock.advance();
  const refreshed=await reader.read({url:target,mode:'post',refresh:true,media:false});
  assert.equal(refreshed.media[0].state,'available');assert.equal(imageRequests,1);
  assert.deepEqual(store.xMedia(refreshed.media[0].id).data,png);
  const snapshot=join(dir,'snapshot.sqlite');await store.backupTo(snapshot);
  const copyDir=join(dir,'independent');mkdirSync(copyDir);copyFileSync(snapshot,join(copyDir,'research.sqlite'));
  const restored=new Store(copyDir);
  try{
    assert.equal(restored.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(restored.db.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.deepEqual(restored.xMedia(refreshed.media[0].id).data,png);
    assert.equal(restored.xRead(read.id).articleId,article.id);
    assert.equal(restored.getArticle(article.id).body,article.body);
  }finally{restored.close();}
  store.close();store=new Store(dir);
  reader=new XReader(store,config,{...options,fetcher:()=>assert.fail('restart should use saved cache'),imageFetcher:()=>assert.fail('restart should use saved image')});
  assert.equal((await reader.read({url:target,mode:'post',media:true})).cacheHit,true);
  assert.deepEqual(store.xMedia(refreshed.media[0].id).data,png);
});

test('X reader: importing a duplicate preserves research, edited notes, drafts and unknown receipts',async t=>{
  const {store,config}=fixture(t);
  const article=add(store,1,{url:target,title:'原有企业知识库实践'});
  store.editArticle(article.id,{personalNotes:'私人判断保持不变',editorialStatus:'drafting'});
  const key=analysisKey(prepareArticle(article),config);
  store.queue(article.id,key);store.completeAttempt(store.beginAttempt(article.id,key,config,0.2),output());
  const worker=new Worker(store,config);
  const draft=worker.createEditorial({articleIds:[article.id],mode:'template'}).draft;
  const unknown=add(store,2),unknownKey=analysisKey(prepareArticle(unknown),config);
  store.queue(unknown.id,unknownKey);store.failAttempt(store.beginAttempt(unknown.id,unknownKey,config,0.2),new AppError('unexpected_tool','Synthetic unknown'));
  const before={article:store.getArticle(article.id),receipts:store.db.prepare('SELECT * FROM attempts ORDER BY id').all(),draft:store.getEditorial(draft.id),pause:store.setting('analysis_pause')};
  const reader=new XReader(store,config,{runner:async()=>simpleRaw({text:'新的网页内容不能覆盖旧研究。'+body})});
  const read=await reader.read({url:`https://twitter.com/alias/status/${id}`,mode:'post'});
  const result=reader.import({id:read.id});
  assert.equal(result.created,false);assert.deepEqual(result.article,before.article);
  assert.deepEqual(store.db.prepare('SELECT * FROM attempts ORDER BY id').all(),before.receipts);
  assert.deepEqual(store.getEditorial(draft.id),before.draft);assert.equal(store.setting('analysis_pause'),before.pause);
  assert.equal(store.xRead(read.id).articleId,article.id);
});

test('X reader: incomplete long form requires confirmation and a short caption cannot gain eligibility from metadata',pythonOptions,async t=>{
  const {store,config}=fixture(t,{xPythonBin:python}),clock=fixtureClock();
  const denied=Object.assign(new AppError('source_http','Synthetic forbidden'),{httpStatus:403});
  const reader=new XReader(store,config,{now:clock.now,fetcher:mockPages({[id]:post(id,{text:'Synthetic RAG evaluation preview…',note_tweet:{}})},{[id]:denied})});
  const read=await reader.read({url:target,mode:'post'});
  assert.equal(read.completeness,'partial');assert.equal(read.posts[0].truncated,true);
  assert.throws(()=>reader.import({id:read.id}),{code:'x_partial_confirmation'});
  assert.equal(store.listArticles().items.length,0);
  const imported=reader.import({id:read.id,acknowledgePartial:true});
  assert.equal(imported.article.status,'needs_body');assert.equal(imported.article.backfill,true);
  assert.equal(store.overview(config).usage.attempts24h,0);
});

test('X reader: schema 5 upgrade retains prior research and creates empty X state',async t=>{
  const {store,config,dir}=fixture(t);
  const article=add(store),key=analysisKey(prepareArticle(article),config);
  store.editArticle(article.id,{personalNotes:'迁移保留测试'});store.queue(article.id,key);
  store.failAttempt(store.beginAttempt(article.id,key,config,0.25),new AppError('unknown_fixture','Synthetic unknown'));
  const snapshot=join(dir,'schema5.sqlite');await store.backupTo(snapshot);
  const copyDir=join(dir,'migration');mkdirSync(copyDir);copyFileSync(snapshot,join(copyDir,'research.sqlite'));
  // Remove only the empty new tables in a synthetic copy, yielding the actual
  // preceding schema. No production schema or migration files are modified.
  const old=new DatabaseSync(join(copyDir,'research.sqlite'));
  old.exec('DROP TABLE muse_items; DROP TABLE muse_editions; DROP TABLE x_read_media; DROP TABLE x_reads; PRAGMA user_version=5;');old.close();
  const migrated=new Store(copyDir,store.catalog);
  try{
    assert.equal(migrated.db.prepare('PRAGMA user_version').get().user_version,7);
    assert.deepEqual(migrated.getArticle(article.id),store.getArticle(article.id));
    assert.deepEqual(migrated.db.prepare('SELECT * FROM attempts').all(),store.db.prepare('SELECT * FROM attempts').all());
    assert.equal(migrated.setting('analysis_pause'),store.setting('analysis_pause'));
    assert.deepEqual(migrated.listXReads(),[]);assert.equal(migrated.xMediaBytes(),0);
  }finally{migrated.close();}
});

test('X reader: real Python thread stops at 60 upstream GETs and returns a labelled partial result',pythonOptions,async t=>{
  const {store,config}=fixture(t,{xPythonBin:python}),records={[id]:post()},seen=[];
  const candidates=[];
  for(let i=2;i<=100;i++){
    const candidate=(2100000000000000000n+BigInt(i)).toString();
    candidates.push({rest_id:candidate});records[candidate]=post(candidate,{in_reply_to_status_id_str:id});
  }
  const reader=new XReader(store,config,{fetcher:mockPages(records,{[id]:`<script>${JSON.stringify(candidates)}</script>`},seen)});
  const read=await reader.read({url:target,mode:'thread'});
  assert.equal(seen.length,60);assert.equal(read.completeness,'partial');
  assert.ok(read.posts.some(p=>p.id===id));assert.ok(read.warnings.some(w=>w.code==='request_limit'));
  assert.throws(()=>reader.import({id:read.id}),{code:'x_partial_confirmation'});
  assert.equal(store.overview(config).usage.attempts24h,0);
});

test('X reader: a 403 stops later GETs while retaining observed text without a false request-limit warning',pythonOptions,async t=>{
  const {store,config}=fixture(t,{xPythonBin:python}),seen=[];
  const denied=Object.assign(new AppError('source_http','Synthetic forbidden'),{httpStatus:403});
  const records={[id]:post(id,{quoted_tweet:post(quoted)})};
  const reader=new XReader(store,config,{fetcher:mockPages(records,{[id]:denied},seen)});
  const read=await reader.read({url:target,mode:'thread'});
  assert.equal(seen.length,2);assert.equal(read.posts[0].text,body);assert.equal(read.completeness,'partial');
  assert.ok(!read.warnings.some(w=>w.code==='request_limit'));
  const raw=store.xReadRaw(read.id);
  assert.equal(raw.diagnostics.stop_reason,'x_access_stopped');
  assert.equal(raw.diagnostics.request_limit_reached,false);
  assert.ok(raw.diagnostics.network_errors.some(e=>e.status===403));
});

test('X reader: hard deadline aborts the real parser, keeps prior cache and releases the read slot',pythonOptions,async t=>{
  const {store,config}=fixture(t,{xPythonBin:python}),clock=fixtureClock();
  const cachedReader=new XReader(store,config,{now:clock.now,runner:async()=>simpleRaw()});
  const cached=await cachedReader.read({url:target,mode:'post'});clock.advance();
  const {cacheHit:_cacheHit,...snapshot}=cached;
  let signalSeen;
  const reader=new XReader(store,config,{now:clock.now,timeoutMs:200,fetcher:async(_url,{signal})=>{
    signalSeen=signal;
    await new Promise((resolve,reject)=>{if(signal.aborted)reject(new Error('aborted'));else signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});});
  }});
  await assert.rejects(reader.read({url:target,mode:'post',refresh:true}),{code:'x_timeout'});
  assert.equal(reader.busy,false);assert.equal(reader.controller,null);
  if(signalSeen)assert.equal(signalSeen.aborted,true);
  assert.deepEqual(store.xRead(cached.id),snapshot);
  assert.equal((await reader.read({url:target,mode:'post'})).cacheHit,true);
});

test('X reader: an image 429 stops further attachment GETs and applies Retry-After',async t=>{
  const {store,config}=fixture(t),clock=fixtureClock();let images=0;
  const raw=simpleRaw({media:[{url:'https://pbs.twimg.com/media/first.png'},{url:'https://pbs.twimg.com/media/second.png'}]});
  const reader=new XReader(store,config,{now:clock.now,runner:async()=>raw,imageFetcher:async()=>{
    images++;throw Object.assign(new AppError('source_http','Synthetic 429'),{httpStatus:429,retryAfter:'120'});
  }});
  const read=await reader.read({url:target,mode:'post',media:true});
  assert.equal(images,1);assert.equal(read.completeness,'partial');
  assert.ok(Number(store.setting('x_reader_wait_until'))>=clock.now()+120000);
  assert.equal((await reader.read({url:target,mode:'post'})).cacheHit,true);
  await assert.rejects(reader.read({url:`https://x.com/synthetic/status/${next}`,mode:'post'}),{code:'x_rate_limit'});
});

test('X reader: unsafe post and image URLs are refused before any transport call',async()=>{
  for(const url of ['https://example.com/?url='+target,'http://127.0.0.1/status/'+id,'file:///etc/passwd','https://x.com/i/article/'+id,'https://u:secret@x.com/synthetic/status/'+id])assert.throws(()=>xReadTarget(url));
  for(const url of ['https://pbs.twimg.com.other.test/media/test.png','https://127.0.0.1/media/test.png','https://pbs.twimg.com/media/../../secret','https://pbs.twimg.com/media/test.svg','http://pbs.twimg.com/media/test.png'])
    await assert.rejects(fetchXImage(url,{resolver:()=>assert.fail('no DNS expected'),fetchImpl:()=>assert.fail('no GET expected')}));
});

test('X reader: photo downloads verify MIME, signature, DNS and byte size',async()=>{
  const url='https://pbs.twimg.com/media/synthetic.png';
  await assert.rejects(fetchXImage(url,{resolver:async()=>[{address:'127.0.0.1'}],fetchImpl:()=>assert.fail('no network expected')}),{code:'blocked_url'});
  for(const [data,type] of [[Buffer.from('<script>alert(1)</script>'),'image/png'],[png,'text/html'],[png,'image/jpeg']])
    await assert.rejects(fetchXImage(url,{resolver:publicDns,fetchImpl:async()=>new Response(data,{headers:{'content-type':type}})}),{code:'unsupported_content'});
  await assert.rejects(fetchXImage(url,{resolver:publicDns,fetchImpl:async()=>new Response(Buffer.alloc(2*1024*1024+1),{headers:{'content-type':'image/png'}})}),{code:'page_too_large'});
  await closeFetcher();
});

test('X reader: an already cancelled fetch never starts DNS or transport work',async()=>{
  const controller=new AbortController();controller.abort();let dns=0;
  await assert.rejects(fetchText('https://x.com/synthetic/status/'+id,{signal:controller.signal,resolver:async()=>{dns++;return publicDns();},fetchImpl:()=>assert.fail('no network expected')}),{code:'fetch_timeout'});
  assert.equal(dns,0);
});

test('X reader: normalization never asserts full thread coverage or fabricates missing metrics',()=>{
  const read=normalizeXRead({...simpleRaw(),diagnostics:{chain_ok:true,start_included:true,start_page_ok:true}},{url:target,postId:id,mode:'thread'});
  assert.equal(read.completeness,'unverified');assert.equal(read.posts[0].favoriteCount,null);
  assert.ok(read.warnings.some(w=>w.code==='public_scope'));
  assert.throws(()=>normalizeXRead({...simpleRaw(),start_id:next},{url:target,postId:id,mode:'post'}),{code:'x_invalid_result'});
});

test('X reader: private HTTP read/import/image routes enforce authentication and browser origin',async t=>{
  const {store,config}=fixture(t,{provider:'off',analysisEnabled:false});
  const port=reservePort();port.listen(0,'127.0.0.1');await once(port,'listening');
  config.port=port.address().port;config.baseUrl=`http://127.0.0.1:${config.port}`;
  await new Promise(resolve=>port.close(resolve));
  let parserCalls=0;
  const reader=new XReader(store,config,{runner:async()=>{parserCalls++;return simpleRaw({media:[{url:'https://pbs.twimg.com/media/synthetic.png'}]});},
    imageFetcher:async()=>({data:png,contentType:'image/png'})});
  const worker=new Worker(store,config,{analyzer:()=>assert.fail('No model call expected')});
  const app=createApp(store,worker,config,{xReader:reader});app.listen(config.port,'127.0.0.1');await once(app,'listening');
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  const request=(path,options={})=>fetch(config.baseUrl+path,options);
  const bearer={Authorization:`Bearer ${config.accessToken}`,'Content-Type':'application/json'};
  for(const path of ['/api/discovery/x/reads',`/api/discovery/x/reads/${'a'.repeat(64)}`,`/api/discovery/x/media/${'b'.repeat(64)}`])
    assert.equal((await request(path)).status,401);
  assert.equal((await request('/api/discovery/x/read',{method:'POST',headers:{Origin:config.baseUrl,'Content-Type':'application/json'},body:JSON.stringify({url:target})})).status,401);
  const login=await request('/api/login',{method:'POST',headers:{Origin:config.baseUrl,'Content-Type':'application/json'},body:JSON.stringify({token:config.accessToken})});
  const cookie=login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/discovery/x/read',{method:'POST',headers:{Cookie:cookie,Origin:'https://foreign.example','Content-Type':'application/json'},body:JSON.stringify({url:target})})).status,403);
  assert.equal(parserCalls,0);
  const response=await request('/api/discovery/x/read',{method:'POST',headers:bearer,body:JSON.stringify({url:target,mode:'post',media:true})});
  assert.equal(response.status,200);const read=await response.json();
  assert.equal(parserCalls,1);assert.equal(store.listArticles().items.length,0);
  const image=await request(read.media[0].previewUrl,{headers:bearer});
  assert.equal(image.status,200);assert.equal(image.headers.get('content-type'),'image/png');
  assert.equal(image.headers.get('x-content-type-options'),'nosniff');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),png);
  const imported=await request('/api/discovery/x/import',{method:'POST',headers:bearer,body:JSON.stringify({id:read.id})});
  assert.equal(imported.status,200);assert.equal((await imported.json()).created,true);
  assert.equal(store.overview(config).usage.attempts24h,0);
});
