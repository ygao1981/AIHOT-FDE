import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError, ROOT } from './config.mjs';
import { fetchText, fetchXImage } from './fetch.mjs';
import { xPostUrl } from './research-url.mjs';
import { precheck, prepareArticle } from './analysis.mjs';
import { researchPriority } from './relevance.mjs';
import { publicationDate } from './collect.mjs';

export const X_READER_VERSION='muse-d933b69-fde-1';
export const X_UPSTREAM_COMMIT='d933b691d4555c32b594f914236bef70e7cd9c0e';
const idPattern=/^\d{5,25}$/;
const sections=['posts','ancestors','replies','quoted'];
const sha=value=>createHash('sha256').update(value).digest('hex');
const string=(value,max=120000)=>typeof value==='string'?value.slice(0,max):'';
const safeCount=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const envForPython=()=>Object.fromEntries(['PATH','Path','SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP'].filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
const pythonBin=config=>config.xPythonBin||(process.platform==='win32'?'python':'python3');

export async function inspectXPython(config) {
  try{
    const {stdout}=await promisify(execFile)(pythonBin(config),['-I','-c','import json,sys; print(json.dumps(list(sys.version_info[:3])))'],
      {env:envForPython(),windowsHide:true,timeout:5000,maxBuffer:4096});
    const version=JSON.parse(stdout),supported=version[0]===3&&version[1]>=9;
    return {available:true,supported,version:version.join('.'),message:supported?'X 读取器的 Python 已就绪。':'X 读取器需要 Python 3.9 或更新的 3.x。'};
  }catch{return {available:false,supported:false,version:null,message:'未找到可运行的 Python 3。请在 .env 的 FDE_X_PYTHON_BIN 填写实际解释器路径。'};}
}

export function xReadTarget(value) {
  if(typeof value!=='string'||value.length>4096)throw new AppError('invalid_x_link','请粘贴一条 X 帖子的完整链接。');
  if(/^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/i\/article\//i.test(value.trim()))
    throw new AppError('x_article_status_required','请复制发布这篇 X Article 的 status 帖子链接；当前不能直接读取 /i/article/ 地址。');
  const url=xPostUrl(value.trim());
  return {url,postId:url.split('/').at(-1)};
}

// The subprocess can parse data, but every GET is serviced by the existing Node
// fetcher. No shell, browser session, Python proxy bypass or model is involved.
export function runXParser(config,initial,request,{signal}={}) {
  return new Promise((resolveResult,reject)=>{
    const child=spawn(pythonBin(config),['-I','-u',resolve(ROOT,'scripts/x-reader-bridge.py')],
      {shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],env:envForPython()});
    let buffer='',outputBytes=0,pending=false,result,error,done=false,lastId=0;
    const abort=()=>finish(new AppError('x_timeout','X 读取已超时，已停止本次请求；已有缓存保留。',504));
    function finish(failure,value){
      if(done)return;done=true;signal?.removeEventListener('abort',abort);
      if(child.exitCode===null)child.kill();
      failure?reject(failure):resolveResult(value);
    }
    const invalid=()=>finish(new AppError('x_protocol','读取进程返回了无效数据，请检查安装版本。',502));
    const send=value=>{if(!done&&!child.stdin.destroyed)child.stdin.write(JSON.stringify(value)+'\n');};
    child.once('error',err=>finish(new AppError('x_python_missing',err.code==='ENOENT'?'未找到 Python 3，请配置 FDE_X_PYTHON_BIN 后重试。':'无法启动 X 读取器，请检查 Python 路径和执行权限。',503)));
    child.stdin.on('error',()=>{});
    child.stderr.resume(); // No page content, paths or inherited credentials in logs.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      outputBytes+=Buffer.byteLength(chunk);if(outputBytes>3*1024*1024)return finish(new AppError('x_result_too_large','X 返回内容超过本次读取限制，请只读指定帖子。',502));
      buffer+=chunk;
      let end;
      while(!done&&(end=buffer.indexOf('\n'))>=0){
        const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
        let message;try{message=JSON.parse(line);}catch{return invalid();}
        if(!message||typeof message!=='object'||result||error)return invalid();
        if(message.type==='request'){
          if(pending||!Number.isSafeInteger(message.id)||message.id!==lastId+1||typeof message.path!=='string')return invalid();
          const allowed=message.host==='cdn.syndication.twimg.com'?/^\/tweet-result\?id=\d{5,25}&lang=en&token=0$/.test(message.path):
            message.host==='x.com'&&/^\/[A-Za-z0-9_]{1,50}\/status\/\d{5,25}$/.test(message.path);
          if(!allowed)return invalid();
          pending=true;lastId=message.id;
          Promise.resolve().then(()=>request(message)).then(reply=>{pending=false;send({id:message.id,...reply});},()=>{
            pending=false;send({id:message.id,error:{code:'x_fetch_failed',message:'公开请求失败。'}});
          });
        }else if(message.type==='result'&&!pending)result=message.data;
        else if(message.type==='error'&&!pending){
          const first=message.diagnostics?.network_errors?.[0];
          const http=Number.isInteger(first?.status)?first.status:null;
          const codes=new Set(['x_unavailable','x_parse_failed','x_protocol','x_invalid_url','x_invalid_mode','x_id_mismatch','x_request_rejected']);
          const code=codes.has(message.code)?message.code:'x_unavailable';
          const reasons={blocked_url:'现有网络解析结果不能用于公开采集，请检查已经配置的采集代理。',
            source_proxy_failed:'现有采集代理未能连接该公开来源，请检查代理是否在运行。',
            source_tls_failed:'来源的 HTTPS 证书未通过验证。',fetch_timeout:'公开请求超时。',
            x_id_mismatch:'来源返回的帖子编号与请求不一致，已拒绝保存。'};
          const detail=http?` 公开来源返回 HTTP ${http}；本次没有绕过访问限制。`:reasons[first?.code]?' '+reasons[first.code]:'';
          error=new AppError(code,(string(message.message,300)||'未取得公开帖子，请手动核对。')+detail,502);
        }
        else return invalid();
      }
    });
    child.once('close',code=>{
      if(done)return;
      if(error)return finish(error);
      if(code!==0||!result||buffer.trim())return finish(new AppError('x_parse_failed','读取进程未完成；已有缓存保留，请核对 Python 版本或原帖。',502));
      finish(null,result);
    });
    if(signal?.aborted)return abort();
    signal?.addEventListener('abort',abort,{once:true});
    send(initial);
  });
}

export function normalizeXRead(raw,{url,postId,mode,readAt=new Date().toISOString()}) {
  if(!raw||typeof raw!=='object'||raw.start_id!==postId||!Array.isArray(raw.posts))
    throw new AppError('x_invalid_result','读取结果与输入帖子不匹配，未保存。',502);
  const id=sha(`${X_READER_VERSION}:${postId}:${mode}`),warnings=[];
  const warn=(code,message)=>{if(!warnings.some(w=>w.code===code))warnings.push({code,message});};
  const media=[],seenMedia=new Set();
  const item={id,url,postId,mode,readAt,readerVersion:X_READER_VERSION,upstreamCommit:X_UPSTREAM_COMMIT,completeness:'unverified',warnings,media};
  for(const section of sections){
    if(raw[section]!==undefined&&!Array.isArray(raw[section]))throw new AppError('x_invalid_result','读取结果的分区格式无效。',502);
    item[section]=(raw[section]||[]).slice(0,100).map(p=>{
      if(!p||typeof p.id!=='string'||!idPattern.test(p.id))throw new AppError('x_invalid_result','读取结果含无效帖子编号，未保存。',502);
      if(typeof p.text!=='string')throw new AppError('x_invalid_result','读取结果缺少可核对的正文。',502);
      const post={id:p.id,url:`https://x.com/i/status/${p.id}`,author:string(p.author,80)||null,text:string(p.text),
        createdAt:publicationDate(p.created_at),favoriteCount:safeCount(p.favorite_count),
        isArticle:p.is_article===true,isNote:p.is_note===true,articleTitle:string(p.article_title,300),
        truncated:p.content_complete===false||((p.is_note||p.is_article)&&p.note_completed!==true),parent:typeof p.parent==='string'&&idPattern.test(p.parent)?p.parent:null,
        quoteOf:typeof p.quote_of==='string'&&idPattern.test(p.quote_of)?p.quote_of:null};
      if(p.text.length>120000){post.truncated=true;warn('text_limit','部分正文超过保存长度，已截断；请核对原帖。');}
      for(const m of Array.isArray(p.media)?p.media:[]){
        const source=string(m.url,2048),key=sha(`${id}:${p.id}:${source}`);
        if(!source||seenMedia.has(key))continue;
        seenMedia.add(key);
        media.push({id:key,postId:p.id,url:source,alt:string(m.alt,1000)||null,sourceWidth:safeCount(m.width),sourceHeight:safeCount(m.height),state:'not_requested'});
      }
      return post;
    });
    if(raw[section]?.length>100)warn('post_limit','当前分区只保存前 100 条帖子，剩余内容未保存。');
  }
  const all=sections.flatMap(s=>item[s]);
  if(!all.some(p=>p.id===postId)||!item.posts.length)
    throw new AppError('x_unavailable','未取得输入帖子的可读正文，未保存为空资料。',502);
  const start=all.find(p=>p.id===postId);
  if(!start.text.trim()){
    if(!media.some(m=>m.postId===postId))throw new AppError('x_unavailable','输入帖子的正文未取得，不能用上下文替代。',502);
    warn('image_only','指定帖子只有图片附件，没有可读文字，尚未进行图片文字识别。');
  }
  item.title=start.articleTitle||start.text.trim().split('\n').find(Boolean)?.slice(0,160)||`X 帖子 ${postId}`;
  item.publishedAt=start.createdAt;
  const d=raw.diagnostics||{};
  item.diagnostics={chainOk:typeof d.chain_ok==='boolean'?d.chain_ok:null,startIncluded:true,
    startPageOk:typeof d.start_page_ok==='boolean'?d.start_page_ok:null,requestCount:safeCount(d.request_count),
    networkErrors:(Array.isArray(d.network_errors)?d.network_errors:[]).slice(0,60).map(e=>({host:string(e.host,100),code:string(e.code,80),status:typeof e.status==='number'?e.status:null})),
    incompletePostIds:all.filter(p=>p.truncated).map(p=>p.id)};
  if(d.chain_ok===false)warn('chain_gap','已取得的串文节点不连续，不能视为完整串文。');
  if(d.start_page_ok===false)warn('page_unavailable','公开页面未取得，串文后续、回复或长文补全可能缺失。');
  if(d.request_limit_reached)warn('request_limit','已到达单次读取上限，保留此前取得的内容。');
  if(d.network_errors?.length)warn('fetch_partial','部分公开请求失败，正文或上下文可能不全。');
  const blocked=item.diagnostics.networkErrors.find(e=>[401,403,429].includes(e.status));
  if(blocked)warn('access_stopped',`公开来源返回 HTTP ${blocked.status}，已停止后续请求，保留此前取得的内容。`);
  if(item.diagnostics.networkErrors.some(e=>e.code==='x_page_blocked'))warn('access_stopped','公开页面要求验证，已停止后续请求，保留此前取得的内容。');
  if(all.some(p=>p.truncated)||d.uncompleted_longform>0)warn('longform_incomplete','部分 Note / Article 正文仍有截断，尤其需要核对引用与上下文。');
  if(d.tco_remaining>0)warn('links_unresolved','部分短链接未展开，请自行打开原帖核对项目地址。');
  if(Array.isArray(raw.unsupported_media)&&raw.unsupported_media.length)warn('unsupported_media','存在视频或 GIF，当前未提取其内容。');
  if(all.some(p=>p.isArticle))warn('article_layout','Article 的复杂排版、内嵌图片或代码原始位置可能缺失。');
  if(media.length)warn('images_not_read','图片附件尚未做文字识别；下载小图也不代表已读懂图片。');
  if(media.length>20){media.length=20;warn('image_limit','图片超过 20 张，本次只列出前 20 张。');}
  if(item.posts[0]?.author!==start.author)warn('different_author','输入帖子与主串文不是同一作者，请按分区辨别归属。');
  if(warnings.some(w=>['chain_gap','page_unavailable','request_limit','fetch_partial','longform_incomplete','text_limit','post_limit','image_limit','image_only'].includes(w.code)))item.completeness='partial';
  warn('public_scope',mode==='thread'?'仅按公开返回组装；串文和回复的总完整性未经确认。':'本次只读指定帖子，未展开其串文、引用正文和回复。');
  item.body=researchBody(item);
  return item;
}

function researchBody(item) {
  const labels={posts:'主串文 / 指定帖子',ancestors:'其他作者的前置上下文',replies:'公开返回中的回复（不是全部回复）',quoted:'引用帖子（不代表主串文作者的观点）'};
  const lines=[`# ${item.title}`,`输入原帖：${item.url}`,`读取时间：${item.readAt}`,
    '证据边界：作者陈述尚未经独立核实。图片没有进行 OCR，视频和 GIF 未分析。',
    ...item.warnings.map(w=>`读取提示：${w.message}`)];
  for(const section of sections)if(item[section].length){
    lines.push(`\n## ${labels[section]}`);
    for(const p of item[section])lines.push(`\n### @${p.author||'未知作者'} · ${p.createdAt||'日期未知'}\n${p.url}${p.truncated?'\n[正文可能不完整]':''}\n\n${p.text}`);
  }
  const text=lines.join('\n');
  if(text.length>120000){
    if(!item.warnings.some(w=>w.code==='body_limit'))item.warnings.push({code:'body_limit',message:'合并正文超过 120,000 字符，研究库保存已截断；分区原始结果仍保留。'});
    item.completeness='partial';
    return '[合并正文因长度限制截断；不要将其视为完整原文。]\n'+text.slice(0,119900)+'\n[后续正文未纳入研究库]';
  }
  return text;
}

export class XReader {
  constructor(store,config,{fetcher=fetchText,imageFetcher=fetchXImage,runner=runXParser,now=()=>Date.now(),timeoutMs=120000}={}) {
    Object.assign(this,{store,config,fetcher,imageFetcher,runner,now,timeoutMs});this.busy=false;this.controller=null;
  }
  list(){return {items:this.store.listXReads()};}
  get(id){const read=this.store.xRead(id);if(!read)throw new AppError('not_found','这次 X 读取记录已找不到，请重新选择链接。',404);return read;}
  close(){this.controller?.abort();}
  async read(input) {
    const {url,postId}=xReadTarget(input.url),mode=input.mode??'thread';
    if(!['post','thread'].includes(mode)||input.media!==undefined&&typeof input.media!=='boolean'||input.refresh!==undefined&&typeof input.refresh!=='boolean')
      throw new AppError('invalid_x_options','请选择页面提供的读取模式和图片选项。');
    const cached=this.store.cachedXRead(postId,mode,X_READER_VERSION);
    const wantsImages=input.media===true&&cached?.media.some(m=>m.state==='not_requested');
    if(cached&&!input.refresh&&!wantsImages)return {...cached,cacheHit:true};
    if(this.busy)throw new AppError('x_busy','另一条 X 链接正在读取，请等待完成。',409);
    if(Number(this.store.setting('x_reader_wait_until'))>this.now())throw new AppError('x_rate_limit','X 读取处于短暂冷却，请稍后手动再试；已保存的读取仍可打开。',429);
    if(cached&&input.refresh&&this.now()-Date.parse(cached.readAt)<60000)throw new AppError('x_refresh_wait','刚刚读过这条帖子，请至少间隔 1 分钟再刷新原帖。',429);
    this.busy=true;this.controller=new AbortController();
    const signal=AbortSignal.any([this.controller.signal,AbortSignal.timeout(this.timeoutMs)]),images=[];
    const options={sourceProxyUrl:this.config.sourceProxyUrl,sourceProxyFallbackUrls:this.config.sourceProxyFallbackUrls,
      timeoutMs:20000,signal,followRedirects:false};
    let requests=0,networkStopped=false;
    const handleHttpFailure=error=>{
      if([401,403,429].includes(error.httpStatus))networkStopped=true;
      if(error.httpStatus===429){
        const seconds=Number(error.retryAfter),until=Date.parse(error.retryAfter);
        const delay=Number.isFinite(seconds)&&seconds>0?seconds*1000:Number.isFinite(until)&&until>this.now()?until-this.now():300000;
        this.store.setSetting('x_reader_wait_until',this.now()+Math.min(Math.max(delay,60000),86400000));
      }
    };
    const request=async ({host,path})=>{
      if(signal.aborted)return {error:{code:'x_timeout',message:'本次读取超时。'}};
      if(networkStopped)return {error:{code:'x_access_stopped',message:'来源限制访问，已停止后续请求。'}};
      if(requests>=60)return {error:{code:'x_request_limit',message:'本次读取已达到请求限制。'}};
      requests++;
      try{
        const page=await this.fetcher(`https://${host}${path}`,{...options,allowedHosts:[host],maxBytes:2*1024*1024});
        if(host==='x.com'&&/<(?:title|h1)[^>]*>\s*(?:Just a moment|Access Denied|403 Forbidden|Verify (?:you|your))/i.test(page.text)){
          networkStopped=true;return {error:{code:'x_page_blocked',message:'公开页面要求验证。'}};
        }
        return {status:page.status||200,contentType:page.contentType||'text/plain',body:page.text};
      }catch(error){
        handleHttpFailure(error);
        return error.httpStatus?{status:error.httpStatus,contentType:'text/plain',body:''}:
          {error:{code:error.code||'x_fetch_failed',message:'公开请求未完成。'}};
      }
    };
    try{
      const reuse=cached&&!input.refresh;
      const raw=reuse?this.store.xReadRaw(cached.id):await this.runner(this.config,{url,mode},request,{signal});
      const item=reuse?structuredClone(cached):normalizeXRead(raw,{url,postId,mode,readAt:new Date(this.now()).toISOString()});
      if(cached&&!reuse)for(const media of item.media){
        const saved=cached.media.find(m=>m.id===media.id&&m.state==='available');
        if(saved&&this.store.xMedia(saved.id))Object.assign(media,{state:'available',mime:saved.mime,bytes:saved.bytes,previewUrl:saved.previewUrl});
      }
      if(input.media===true){
        let bytes=0,storedBytes=this.store.xMediaBytes();
        for(const m of item.media){
          if(m.state!=='not_requested')continue;
          if(bytes>=10*1024*1024||storedBytes+bytes>=100*1024*1024||requests>=60||networkStopped||signal.aborted){
            m.state='failed';m.error='已达到读取、图片容量或时间限制。';continue;
          }
          try{
            requests++;
            const image=await this.imageFetcher(m.url,options);
            if(image.data.length>2*1024*1024||bytes+image.data.length>10*1024*1024||storedBytes+bytes+image.data.length>100*1024*1024)
              throw new AppError('x_image_limit','图片容量超过本次或本机缓存限制。');
            bytes+=image.data.length;images.push({id:m.id,...image});
            Object.assign(m,{state:'available',mime:image.contentType,bytes:image.data.length,previewUrl:`/api/discovery/x/media/${m.id}`});
          }catch(error){handleHttpFailure(error);m.state='failed';m.error=error instanceof AppError?error.message:'图片未能下载，请打开原帖核对。';}
        }
        if(item.media.some(m=>m.state==='failed')&&!item.warnings.some(w=>w.code==='image_failed'))item.warnings.push({code:'image_failed',message:'部分图片未下载成功或达到容量限制，不能将附件视为完整。'});
        if(item.media.some(m=>m.state==='failed'))item.completeness='partial';
      }
      item.body=researchBody(item);
      item.diagnostics.networkRequests=requests;
      return {...this.store.saveXRead(item,raw,images),cacheHit:!!reuse};
    }finally{
      this.controller.abort();this.controller=null;this.busy=false;
      if(Number(this.store.setting('x_reader_wait_until'))<this.now()+5000)this.store.setSetting('x_reader_wait_until',this.now()+5000);
    }
  }
  import(input) {
    if(typeof input.id!=='string')throw new AppError('invalid_x_read','请先选择一次已保存的 X 读取。');
    const item=this.get(input.id),existing=this.store.findResearchArticle(item.url);
    if(existing){this.store.linkXRead(item.id,existing.id);return {article:this.store.getArticle(existing.id),created:false};}
    if(item.completeness==='partial'&&input.acknowledgePartial!==true)
      throw new AppError('x_partial_confirmation','这份资料存在缺失。请先核对预览，再确认按不完整资料收入研究库。',409);
    const sourceBody=sections.flatMap(section=>item[section].map(p=>p.text)).join('\n\n');
    const admitted=precheck(prepareArticle({title:item.title,url:item.url,body:sourceBody},this.config.maxInputChars));
    const result=this.store.upsertArticle({url:item.url,title:item.title,body:item.body,publishedAt:item.publishedAt,sourceName:'X 公开帖子（按需读取）',
      sourceId:'manual',bodyKind:'x_reader',backfill:true,status:admitted==='candidate'?'candidate':admitted==='needs_body'?'needs_body':'skipped',
      priority:researchPriority({title:item.title,body:item.body})||1},{maxArticles:this.config.maxArticles});
    this.store.linkXRead(item.id,result.article.id);
    const start=sections.flatMap(s=>item[s]).find(p=>p.id===item.postId);
    this.store.saveLeadMentions([{channel:'x',kind:'post',url:item.url,title:item.title,excerpt:start.text.slice(0,16000),
      author:start.author,publishedAt:item.publishedAt,priority:researchPriority({title:item.title,body:item.body})||1}]);
    return result;
  }
}
