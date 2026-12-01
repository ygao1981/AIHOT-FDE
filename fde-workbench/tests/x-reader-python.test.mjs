import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { ROOT } from '../src/config.mjs';

// Synthetic source payloads only. No tests contact X or use an account.
const python=process.env.FDE_X_PYTHON_BIN || (process.platform==='win32'?'python':'python3');
const ready=spawnSync(python,['--version'],{encoding:'utf8',windowsHide:true}).status===0;
const id='2100000000000000001',next='2100000000000000002',reply='2100000000000000003',quote='2100000000000000004';
const url=`https://x.com/fixture/status/${id}`;
const tweet=(postId,patch={})=>({id_str:postId,text:`Synthetic engineering example ${postId}`,user:{screen_name:'fixture'},created_at:'2026-11-01T01:00:00.000Z',...patch});
const response=(value)=>({status:200,contentType:'application/json',body:JSON.stringify(value)});
const html=(body='<html><main>synthetic page</main></html>')=>({status:200,contentType:'text/html',body});
async function run(initial,handler){
  const child=spawn(python,['-I','-u',resolve(ROOT,'scripts/x-reader-bridge.py')],{stdio:['pipe','pipe','pipe'],windowsHide:true,
    env:{...process.env,X_THREAD_DEBUG:'1',X_THREAD_LOG:resolve(ROOT,'DO-NOT-CREATE-x-reader.log')}});
  const lines=createInterface({input:child.stdout}),events=[],requests=[];
  let stderr='';child.stderr.on('data',b=>{stderr+=b;});
  child.stdin.on('error',()=>{});
  const exit=new Promise((ok,bad)=>{child.on('error',bad);child.on('close',code=>ok(code));});
  child.stdin.write(JSON.stringify(initial)+'\n');
  const timer=setTimeout(()=>child.kill(),5000);
  try{
    for await(const line of lines){
      const value=JSON.parse(line);events.push(value);
      if(value.type==='request'){
        requests.push(value);
        assert.ok(['x.com','cdn.syndication.twimg.com'].includes(value.host));
        assert.ok(!value.path.startsWith('//'));
        const reply=await handler(value,requests);
        child.stdin.write(JSON.stringify({id:value.id,...reply})+'\n');
      }
    }
    const code=await exit;
    return {code,requests,result:events.find(e=>e.type==='result')?.data,error:events.find(e=>e.type==='error'),stderr};
  }finally{clearTimeout(timer);child.kill();}
}
const options={skip:ready?false:'Python 3.9+ is not installed; optional X parser tests require it.'};

test('X Python: single post preserves exact snowflake ID, missing likes and expanded links',options,async()=>{
  const result=await run({url,mode:'post'},()=>response(tweet(id,{text:'Synthetic setup https://t.co/example',entities:{urls:[{url:'https://t.co/example',expanded_url:'https://example.com/manual'}]}})));
  assert.equal(result.code,0);assert.equal(result.requests.length,1);
  assert.equal(result.result.start_id,id);
  assert.equal(result.result.posts[0].text,'Synthetic setup https://example.com/manual');
  assert.equal(result.result.posts[0].favorite_count,null);
  assert.equal(result.result.diagnostics.thread_completeness,'not_requested');
  assert.equal(result.result.diagnostics.page_requested,false);
  assert.equal(result.stderr,'');
});

test('X Python: thread separates self replies, other authors and quoted material',options,async()=>{
  const records={
    [id]:tweet(id,{quoted_tweet:tweet(quote,{user:{screen_name:'quoted_author'},text:'Synthetic quote'})}),
    [next]:tweet(next,{in_reply_to_status_id_str:id}),
    [reply]:tweet(reply,{in_reply_to_status_id_str:id,user:{screen_name:'other_author'}}),
    [quote]:tweet(quote,{user:{screen_name:'quoted_author'},text:'Synthetic quote expanded'})
  };
  const result=await run({url,mode:'thread'},r=>r.host==='cdn.syndication.twimg.com'
    ?response(records[new URL('https://'+r.host+r.path).searchParams.get('id')])
    :html(r.path.endsWith(id)?`<html><script>{"rest_id":"${next}","other":{"rest_id":"${reply}"}}</script></html>`:undefined));
  assert.equal(result.code,0);
  assert.deepEqual(result.result.posts.map(p=>p.id),[id,next]);
  assert.deepEqual(result.result.replies.map(p=>p.id),[reply]);
  assert.equal(result.result.quoted[0].id,quote);
  assert.equal(result.result.quoted[0].text,'Synthetic quote expanded');
  assert.equal(result.result.diagnostics.chain_ok,true);
  assert.equal(result.result.diagnostics.thread_completeness,'unknown');
  assert.equal(new Set(result.requests.map(r=>r.host+r.path)).size,result.requests.length);
});

test('X Python: Article preserves synthetic headings and code in single-post mode',options,async()=>{
  const article=tweet(id,{text:'Synthetic article link',article:{title:'Synthetic Knowledge Base',preview_text:'Run the evaluation before production.'}});
  const blocks=[{type:'unstyled',text:'Run the evaluation before production.'},{type:'header-two',text:'Steps'},{type:'unstyled',text:'Compare retrieval quality on a fixed dataset.'},{type:'atomic',text:''}];
  const page=`<html><script>{"content_state":{"blocks":${JSON.stringify(blocks)}}}</script><div class="x-article-code group"><pre>python evaluate.py --dataset test</pre></div></html>`;
  const result=await run({url,mode:'post'},r=>r.host==='x.com'?html(page):response(article));
  assert.equal(result.code,0);assert.equal(result.requests.length,2);
  const post=result.result.posts[0];
  assert.ok(post.is_article);assert.ok(post.note_completed);assert.ok(post.content_complete);
  assert.match(post.text,/# Synthetic Knowledge Base/);assert.match(post.text,/## Steps/);
  assert.match(post.text,/```\npython evaluate.py --dataset test\n```/);
  assert.ok(result.result.limitations.some(s=>s.includes('复杂排版')));
});

test('X Python: photos are descriptors, video/GIF are explicit and no media GET occurs',options,async()=>{
  const result=await run({url,mode:'post'},()=>response(tweet(id,{favorite_count:7,mediaDetails:[
    {type:'photo',media_url_https:'https://pbs.twimg.com/media/synthetic.png',original_info:{width:1280,height:720},ext_alt_text:'Synthetic command screenshot'},
    {type:'video'}, {type:'animated_gif'}
  ]})));
  assert.equal(result.code,0);assert.equal(result.requests.length,1);
  assert.equal(result.result.posts[0].favorite_count,7);
  assert.deepEqual(result.result.posts[0].media,[{type:'photo',postId:id,url:'https://pbs.twimg.com/media/synthetic.png',width:1280,height:720,alt:'Synthetic command screenshot',state:'not_requested'}]);
  assert.deepEqual(result.result.unsupported_media.map(x=>x.type),['video','animated_gif']);
});

test('X Python: blocked long-form page retains excerpt and reports incomplete content without retry',options,async()=>{
  const result=await run({url,mode:'thread'},r=>r.host==='x.com'?{status:403,contentType:'text/html',body:'Forbidden'}:response(tweet(id,{text:'Synthetic long note…',note_tweet:{}})));
  assert.equal(result.code,0);assert.equal(result.requests.length,2);
  assert.equal(result.result.posts[0].content_complete,false);
  assert.equal(result.result.diagnostics.start_page_ok,false);
  assert.equal(result.result.diagnostics.uncompleted_longform,1);
  assert.equal(result.result.diagnostics.network_errors[0].status,403);
  assert.deepEqual(result.result.diagnostics.incomplete_post_ids,[id]);
});

test('X Python: Note completion is attempted in single-post mode',options,async()=>{
  const excerpt='Synthetic retrieval evaluation requires evidence';
  const full=excerpt+' and a documented set of test questions, baseline scores, and query failure cases. More synthetic details.';
  const result=await run({url,mode:'post'},r=>r.host==='x.com'?html(`<script>${JSON.stringify({text:full})}</script>`):response(tweet(id,{text:excerpt+'…',note_tweet:{}})));
  assert.equal(result.code,0);assert.equal(result.result.posts[0].text,full);
  assert.equal(result.result.posts[0].content_complete,true);
});

test('X Python: request limit keeps existing posts and suppresses subsequent GET requests',options,async()=>{
  const result=await run({url,mode:'thread'},r=>r.host==='x.com'?{error:{code:'x_request_limit',message:'fixture request limit'}}:response(tweet(id)));
  assert.equal(result.code,0);assert.equal(result.requests.length,2);
  assert.equal(result.result.posts[0].id,id);assert.equal(result.result.diagnostics.request_limit_reached,true);
  assert.equal(result.result.diagnostics.network_errors[0].code,'x_request_limit');
});

test('X Python: stopping after access denial preserves HTTP status without claiming a request budget limit',options,async()=>{
  const result=await run({url,mode:'thread'},r=>{
    if(r.host==='x.com')return {status:403,contentType:'text/html',body:'Forbidden'};
    if(r.path.includes(`id=${id}&`))return response(tweet(id,{quoted_tweet:tweet(quote)}));
    return {error:{code:'x_access_stopped',message:'Stop after source access denial'}};
  });
  assert.equal(result.code,0);assert.equal(result.requests.length,3);
  assert.equal(result.result.diagnostics.stop_reason,'x_access_stopped');
  assert.equal(result.result.diagnostics.request_limit_reached,false);
  assert.ok(result.result.diagnostics.network_errors.some(e=>e.status===403));
  assert.equal(result.result.posts[0].id,id);
});

test('X Python: upstream ID mismatch and unavailable posts fail without fabricating content',options,async()=>{
  const mismatch=await run({url,mode:'post'},()=>response(tweet(next)));
  assert.equal(mismatch.code,3);assert.equal(mismatch.result,undefined);
  assert.equal(mismatch.error.code,'x_unavailable');
  assert.equal(mismatch.error.diagnostics.network_errors[0].code,'x_id_mismatch');
  const unavailable=await run({url,mode:'post'},()=>({status:404,contentType:'application/json',body:'{}'}));
  assert.equal(unavailable.code,3);assert.equal(unavailable.error.diagnostics.network_errors[0].status,404);
});

test('X Python: rejects embedded foreign URLs and independent Article IDs before any request',options,async()=>{
  for(const bad of [`https://example.com/?url=${url}`,'https://x.com/i/article/2100000000000000999','http://x.com/fixture/status/2100000000000000001']){
    const result=await run({url:bad,mode:'post'},()=>{throw new Error('no request expected');});
    assert.equal(result.code,2);assert.equal(result.requests.length,0);assert.equal(result.error.code,'x_invalid_url');
  }
});
