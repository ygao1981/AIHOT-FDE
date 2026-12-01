import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { XReader, inspectXPython, X_UPSTREAM_COMMIT } from '../src/x-reader.mjs';
import { closeFetcher } from '../src/fetch.mjs';

// Explicit one-URL acceptance only. Never opens or migrates the user's database.
const args=process.argv.slice(2),url=args.find(a=>!a.startsWith('--'));
if(!url||args.some(a=>a.startsWith('--')&&!['--media','--mode=post','--mode=thread'].includes(a))){
  console.error('用法：npm run x:check -- "https://x.com/作者/status/编号" [--mode=post|--mode=thread] [--media]');
  process.exitCode=2;
}else{
  const dir=mkdtempSync(join(tmpdir(),'fde-x-check-'));let store,reader;
  try{
    const config={...loadConfig({...process.env,FDE_MODEL_PROVIDER:'off',FDE_ANALYSIS_ENABLED:'false',FDE_AUTO_ANALYZE:'false',FDE_COLLECT_ENABLED:'false'}),dataDir:dir};
    const python=await inspectXPython(config);
    if(!python.supported)throw new Error(python.message);
    store=new Store(dir);reader=new XReader(store,config);
    const result=await reader.read({url,mode:args.includes('--mode=post')?'post':'thread',media:args.includes('--media')});
    const report={checkedAt:new Date().toISOString(),platform:process.platform,node:process.version,python:python.version,
      upstreamCommit:X_UPSTREAM_COMMIT,url:result.url,mode:result.mode,completeness:result.completeness,
      diagnostics:result.diagnostics,warnings:result.warnings,sections:Object.fromEntries(['posts','ancestors','replies','quoted'].map(section=>[section,result[section].map(p=>({id:p.id,author:p.author,characters:p.text.length,isArticle:p.isArticle,isNote:p.isNote,truncated:p.truncated}))])),
      media:result.media.map(m=>({postId:m.postId,state:m.state,mime:m.mime||null,bytes:m.bytes||null,error:m.error||null})),
      modelAttempts:store.db.prepare('SELECT count(*) n FROM attempts').get().n,
      note:'临时库按需测试；完整性仍需对照原帖。没有修改正式库、代理或模型配置。'};
    console.log(JSON.stringify(report,null,2));
  }catch(error){
    console.log(JSON.stringify({checkedAt:new Date().toISOString(),url,result:'failed',code:error.code||'x_check_failed',message:error.message,modelAttempts:0},null,2));
    process.exitCode=2;
  }finally{reader?.close();store?.close();await closeFetcher();rmSync(dir,{recursive:true,force:true});}
}
