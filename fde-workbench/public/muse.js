'use strict';
const museUI={request:0,timer:null};
const museLabels={'fde-daily':'行业动态','kb-watch':'知识库专项','skill-watch':'Skill 专项','mcp-watch':'MCP 专项',fde100:'案例原文'};
function resetMuse(){museUI.request++;clearTimeout(museUI.timer);$('muse-results').replaceChildren();$('muse-checks').replaceChildren();$('muse-state').textContent='';$('muse-count').textContent='';$('muse-filter').reset();$('muse-export').href='/api/muse/export';$('muse-check-details').open=false;$('muse-check-summary').textContent='查看五条采集线检查状态';}
function museBadges(rows){return [...new Set(rows.flatMap(r=>[museLabels[r.category],r.source_level]))].filter(Boolean).map(s=>badge(s,'outline'));}
function museLink(label,url){
  try{const u=new URL(url);if(['https:','http:'].includes(u.protocol)&&!u.username&&!u.password)return node('a',{text:label,href:u.href,target:'_blank',rel:'noopener noreferrer'});}catch{}
  return document.createTextNode(label);
}
function museInline(parent,text){
  const pattern=/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g;let start=0;
  for(const m of text.matchAll(pattern)){
    parent.append(document.createTextNode(text.slice(start,m.index)));const token=m[0];
    if(token.startsWith('`'))parent.append(node('code',{text:token.slice(1,-1)}));
    else if(token.startsWith('**'))parent.append(node('strong',{text:token.slice(2,-2)}));
    else{const x=/^\[([^\]]+)\]\((.+)\)$/.exec(token);parent.append(museLink(x[1],x[2]));}
    start=m.index+token.length;
  }
  parent.append(document.createTextNode(text.slice(start)));
}
function museMarkdownNode(text){
  const root=node('div',{class:'muse-markdown'});let fence=false,code=[],list=null;
  for(const line of String(text).split('\n')){
    if(/^\s*```/.test(line)){if(fence){root.append(node('pre',{},node('code',{text:code.join('\n')})));code=[];}fence=!fence;list=null;continue;}
    if(fence){code.push(line);continue;}
    if(!line.trim()){list=null;continue;}
    const header=/^(#{1,6})\s+(.+)$/.exec(line),bullet=/^\s*(?:[-*+]\s+|\d+\.\s+)(.+)$/.exec(line);
    if(bullet){if(!list){list=node(/^\s*\d/.test(line)?'ol':'ul');root.append(list);}const li=node('li');museInline(li,bullet[1]);list.append(li);continue;}
    list=null;const element=header?node('h'+Math.min(4,header[1].length+1)):/^>\s?/.test(line)?node('blockquote'):node('p');
    museInline(element,header?header[2]:line.replace(/^>\s?/,''));root.append(element);
  }
  if(fence)root.append(node('pre',{},node('code',{text:code.join('\n')})));
  return root;
}
function museArticleSections(rows){return node('section',{class:'muse-evidence'},node('h3',{text:'Muse 解读与简报出处'}),node('p',{class:'form-hint',text:'下方保留 Muse 提供的解读。原站正文和个人研究结果独立保存。'}),...rows.map(r=>node('details',{},node('summary',{text:`${museLabels[r.category]} · ${r.business_date} · ${r.source_level}`}),museMarkdownNode(r.body))));}
function museEditionMarkdown(d){return [`# ${d.title}`,`Muse · ${museLabels[d.category]} · ${d.date}`,d.summary,...d.items.map(it=>`## ${it.title}\n\n${it.source_level} · 原文：${it.url}\n\n${it.body}`)].join('\n\n');}
function museItem(it,d){return node('article',{class:'muse-item'},node('div',{class:'article-meta'},badge('Muse','outline'),badge(it.source_level,'outline'),...it.tags.map(t=>badge(t,'outline'))),node('h3',{text:it.title}),
  node('p',{class:'form-hint',text:d.category==='fde100'?'Muse 提供的案例原文；完整性及实施阶段仍需人工核对。':'Muse 解读 / 摘要，不等于原站全文。'}),museMarkdownNode(it.body),
  node('div',{class:'discovery-actions'},museLink('打开平台原文',it.url),it.articleId?action('查看研究资料',()=>openDetail(it.articleId)):null),
  node('details',{},node('summary',{text:'查看 Markdown 原文'}),node('pre',{text:it.body})));
}
async function loadMuse(){
  clearTimeout(museUI.timer);const request=++museUI.request;
  const params=new URLSearchParams();for(const k of ['category','date','level','q'])if($('muse-'+k).value)params.set(k,$('muse-'+k).value);
  try{
    const r=await api('/api/muse?'+params);if(!state.authenticated||request!==museUI.request)return;
    const s=r.state;$('muse-sync').disabled=!s.enabled||s.busy;
    $('muse-state').textContent=!s.enabled?'尚未配置 Muse 数据仓库。请在本机配置中启用接收。':s.busy?'正在同步 Muse 投递，已有资料可继续阅读…':s.error?`${s.error} 下次重试：${date(s.nextAt,true)}`:`最近同步：${s.lastSuccessAt?date(s.lastSuccessAt,true):'尚未成功'}；下次同步：${s.nextAt?date(s.nextAt,true):'启动后进行'}。`;
    const scope=params.get('date')||'最近一次';
    const unknown=r.checks.filter(c=>c.status==='unknown').length;
    $('muse-check-summary').textContent=scope+' · 五条采集线检查记录'+(unknown?' · '+unknown+' 条未知':'')+'（展开核对）';
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    $('muse-checks').replaceChildren(...r.checks.map(c=>{
      if(c.status==='unknown')return node('div',{},node('strong',{text:c.label}),node('small',{text:'检查状态未知'}));
      const day=c.business_date===today?'今日':'当日';
      const labels={updated:`新增 ${c.new_items} 条`,no_update:day+'已检查，无新增',partial:`部分来源失败，已产出 ${c.new_items} 条`,failed:day+'检查失败'};
      return node('div',{},node('strong',{text:c.label}),node('p',{text:labels[c.status]}),
        node('small',{text:'业务日期 '+c.business_date}),node('br'),node('small',{text:'检查完成 '+c.checked_at.replace('T',' ')}),
        node('br'),node('small',{text:c.delivery==='pending'?'同步待补':'已投递'}));
    }));
    $('muse-count').textContent=`共保存 ${r.totalEditions} 期、${r.totalItems} 条；当前匹配 ${r.matchedItems} 条。${r.hasMore?'本页显示前 100 期，请按日期缩小范围。':''}`;
    $('muse-export').href='/api/muse/export?'+params;
    $('muse-results').replaceChildren(...r.editions.map(d=>node('section',{class:'muse-edition'},node('h2',{text:d.title}),node('p',{class:'form-hint',text:`Muse · ${museLabels[d.category]} · 业务日期 ${d.date} · ${d.items.length} 条`} ),node('p',{text:d.summary}),...d.items.filter(it=>it.matches).map(it=>museItem(it,d)),node('details',{class:'muse-full'},node('summary',{text:'阅读本期完整简报'}),museMarkdownNode(museEditionMarkdown(d))))));
    if(!r.editions.length)$('muse-results').append(node('p',{class:'empty-state',text:'当前没有匹配的已收录资料。可清除筛选或手动同步；这不表示采集线今日已检查无更新。'}));
    if(s.busy)museUI.timer=setTimeout(()=>{if(state.view==='muse'&&state.authenticated)void loadMuse();},1500);
  }catch(e){if(state.authenticated&&request===museUI.request){$('muse-state').textContent=message(e);$('muse-sync').disabled=false;}}
}
document.addEventListener('DOMContentLoaded',()=>{
  $('muse-filter').addEventListener('submit',e=>{e.preventDefault();void loadMuse();});
  $('muse-reset').addEventListener('click',()=>{$('muse-filter').reset();void loadMuse();});
  $('muse-sync').addEventListener('click',async()=>{
    $('muse-sync').disabled=true;
    try{await api('/api/muse/sync',{method:'POST',body:{}});await loadMuse();}catch(e){$('muse-state').textContent=message(e);$('muse-sync').disabled=false;}
  });
});
