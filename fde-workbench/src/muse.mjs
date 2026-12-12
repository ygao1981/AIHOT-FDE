import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { AppError } from './config.mjs';
import { canonicalUrl } from './fetch.mjs';
import { researchKey } from './research-url.mjs';

export const MUSE_CATEGORIES={'fde-daily':'行业动态','kb-watch':'知识库专项','skill-watch':'Skill 专项','mcp-watch':'MCP 专项',fde100:'案例原文'};
const fail=()=>{throw new AppError('invalid_muse_feed','Muse 投递格式不符合约定，本期未入库，请核对投递端。',422);};
const validDay=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const str=(s,max)=>typeof s==='string'&&s.length<=max;
export function museUrl(value){
  const u=new URL(canonicalUrl(value));
  u.pathname=u.pathname.replace(/\/+$/,'')||'/';u.searchParams.sort();return u.href;
}
export const museKey=value=>researchKey(museUrl(value));
export function museDigest(value){
  const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}
export function validateMuseIndex(index){
  if(!index||index.source!=='muse'||!Array.isArray(index.feeds)||index.feeds.length>5000)fail();
  const ids=new Set();
  for(const f of index.feeds){
    if(!Object.hasOwn(MUSE_CATEGORIES,f.category)||!validDay(f.date)||f.id!==`${f.category}-${f.date}`||f.path!==`feed/${f.category}/${f.date}.json`||ids.has(f.id)||!Number.isSafeInteger(f.items)||f.items<0||f.items>500)fail();
    ids.add(f.id);
  }
  return index;
}
export function validateMuseEdition(d,entry){
  if(!d||d.source!=='muse'||d.id!==entry.id||d.category!==entry.category||d.date!==entry.date||!str(d.title,1000)||!d.title.trim()||!str(d.summary??'',20000)||!Array.isArray(d.items)||d.items.length!==entry.items)fail();
  const urls=new Set(),ids=new Set();
  for(const it of d.items){
    if(!str(it.title,1000)||!it.title.trim()||!str(it.body,1000000)||!it.body.trim()||!str(it.url,4096)||!['P0','P1','P2','P3'].includes(it.source_level)||!Array.isArray(it.tags)||it.tags.length>50||!it.tags.every(t=>str(t,200)))fail();
    if(it.id!==undefined){
      if(!str(it.id,256)||!it.id.trim()||it.id!==it.id.trim()||ids.has(it.id))fail();
      ids.add(it.id);
    }
    const key=museKey(it.url);if(urls.has(key))fail();urls.add(key);
    const u=new URL(it.url);if(u.port||u.hostname==='localhost'||u.hostname.endsWith('.local')||/^\[|^\d+\.\d+\.\d+\.\d+$/.test(u.hostname))fail();
  }
  return d;
}
export function museChecks(index){
  return Object.entries(MUSE_CATEGORIES).map(([category,label])=>{
    const c=index?.checks?.[category],known=c&&['updated','no_update','partial','failed'].includes(c.status)&&validDay(c.business_date)&&typeof c.checked_at==='string'&&Number.isFinite(Date.parse(c.checked_at))&&Number.isSafeInteger(c.new_items)&&c.new_items>=0&&['pushed','pending'].includes(c.delivery);
    return {category,label,...(known?c:{status:'unknown',checked_at:null,business_date:null,new_items:null,delivery:null})};
  });
}
export function saveMuseChecks(store,index){
  for(const row of museChecks(index)){
    if(row.status==='unknown')continue;
    const key='muse_checks_'+row.business_date;
    const checks=JSON.parse(store.setting(key)||'{}');
    if(!checks[row.category]||Date.parse(checks[row.category].checked_at)<=Date.parse(row.checked_at)){
      checks[row.category]=row;
      store.setSetting(key,JSON.stringify(checks));
    }
  }
}
export class GitHubMuseReader {
  constructor(config){this.repo=config.museRepo;this.bin=config.museGhBin||'gh';}
  async api(path,raw=false){
    try{
      const args=['api',`repos/${this.repo}/${path}`,...(raw?['-H','Accept: application/vnd.github.raw+json']:[])];
      const {stdout}=await promisify(execFile)(this.bin,args,{windowsHide:true,shell:false,timeout:30000,maxBuffer:8*1024*1024});
      return JSON.parse(stdout);
    }catch{throw new AppError('muse_unavailable','Muse 仓库暂时无法读取，请检查网络及本机 GitHub 登录；已有资料保留，稍后自动重试。',503);}
  }
  async snapshot(){
    const ref=await this.api('git/ref/heads/main'),sha=ref?.object?.sha;
    if(!/^[a-f0-9]{40}$/.test(sha||''))fail();
    const index=validateMuseIndex(await this.api(`contents/feed/index.json?ref=${sha}`,true));
    return {sha,index,read:entry=>this.api(`contents/${entry.path}?ref=${sha}`,true)};
  }
}
export class MuseSync {
  constructor(store,config,{reader=new GitHubMuseReader(config),now=()=>Date.now(),setTimer=setTimeout,clearTimer=clearTimeout}={}){Object.assign(this,{store,config,reader,now,setTimer,clearTimer});this.task=null;this.timer=null;this.closed=false;}
  state(){return {...JSON.parse(this.store.setting('muse_sync')||'{}'),enabled:!!this.config.museRepo,busy:!!this.task};}
  setState(value){this.store.setSetting('muse_sync',JSON.stringify(value));}
  sync(){
    if(this.task)return this.task;
    if(!this.config.museRepo)return Promise.resolve(this.state());
    this.task=this.run().finally(()=>{this.task=null;this.schedule();});return this.task;
  }
  async run(){
    const prior=this.state(),attemptedAt=new Date(this.now()).toISOString();
    this.setState({...prior,attemptedAt});
    try{
      const snapshot=await this.reader.snapshot();let imported=0,reused=0;
      // Validate the whole index before using any remote-controlled path.
      validateMuseIndex(snapshot.index);
      saveMuseChecks(this.store,JSON.parse(this.store.setting('muse_index')||'{}'));
      saveMuseChecks(this.store,snapshot.index);
      this.store.setSetting('muse_index',JSON.stringify(snapshot.index));
      const failures=[];
      for(const entry of snapshot.index.feeds){
        if(this.closed)throw new AppError('muse_stopped','同步已停止，未完成期次将在下次启动补齐。');
        try{
          const saved=this.store.db.prepare('SELECT source_commit,snapshot_json FROM muse_editions WHERE id=?').get(entry.id);
          if(saved?.source_commit===snapshot.sha){reused+=JSON.parse(saved.snapshot_json).items.length;continue;}
          // Re-read immutable snapshots so changed content under an old ID is detected.
          const d=validateMuseEdition(await snapshot.read(entry),entry);
          const hash=museDigest(d);
          const result=this.store.importMuseEdition(d,hash,snapshot.sha,this.config.maxArticles);
          imported+=result.added;reused+=result.reused;
        }catch{failures.push(entry.id);}
      }
      if(failures.length)throw new AppError('muse_partial',`${failures.length} 个期次尚未同步，已入库内容保留；下一轮自动补齐。`);
      const result={lastSuccessAt:new Date(this.now()).toISOString(),attemptedAt,sourceCommit:snapshot.sha,failures:0,error:null,imported,reused,nextAt:new Date(this.now()+1800000).toISOString()};
      this.setState(result);return result;
    }catch(error){
      const failures=(prior.failures||0)+1,delay=Math.min(1800000,60000*2**Math.min(5,failures-1));
      const state={...prior,attemptedAt,failures,error:error instanceof AppError?error.message:'Muse 同步未完成，已有资料保留，将自动重试。',nextAt:new Date(this.now()+delay).toISOString()};
      this.setState(state);return state;
    }
  }
  schedule(){
    this.clearTimer(this.timer);if(this.closed||!this.config.museRepo)return;
    const delay=Math.max(100,Date.parse(this.state().nextAt||'')-this.now()||1800000);
    this.timer=this.setTimer(()=>{void this.sync();},delay);this.timer.unref?.();
  }
  start(){if(this.config.museRepo)void this.sync();}
  async stop(){this.closed=true;this.clearTimer(this.timer);await this.task;}
}
