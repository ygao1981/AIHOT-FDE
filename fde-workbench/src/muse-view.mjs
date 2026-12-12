import { MUSE_CATEGORIES,museChecks } from './muse.mjs';
import { AppError } from './config.mjs';
export function museView(store,sync,params){
  const category=params.get('category')||'',date=params.get('date')||'',level=params.get('level')||'',q=(params.get('q')||'').slice(0,300).toLocaleLowerCase();
  if(category&&!Object.hasOwn(MUSE_CATEGORIES,category)||date&&!/^\d{4}-\d{2}-\d{2}$/.test(date)||level&&!['P0','P1','P2','P3'].includes(level))throw new AppError('invalid_muse_filter','请选择页面提供的专题、日期和分级。');
  const editions=store.museEditions(),dates=[...new Set(editions.map(d=>d.date))];
  const filtered=editions.filter(d=>(!category||d.category===category)&&(!date||d.date===date)).map(d=>({...d,items:d.items.map((it,i)=>({...it,articleId:d.articleIds[i],matches:(!level||it.source_level===level)&&(!q||[d.title,d.summary,it.title,it.body,...it.tags].join('\n').toLocaleLowerCase().includes(q))}))})).filter(d=>d.items.some(it=>it.matches));
  return {state:sync.state(),checks:museChecks(date?{checks:JSON.parse(store.setting('muse_checks_'+date)||'{}')}:JSON.parse(store.setting('muse_index')||'{}')),dates,categories:MUSE_CATEGORIES,
    totalEditions:editions.length,totalItems:editions.reduce((n,d)=>n+d.items.length,0),matchedItems:filtered.reduce((n,d)=>n+d.items.filter(i=>i.matches).length,0),editions:filtered.slice(0,100),hasMore:filtered.length>100};
}
export function museMarkdown(report){
  return report.editions.map(d=>[`# ${d.title}`,`Muse · ${MUSE_CATEGORIES[d.category]} · ${d.date}`,d.summary,
    ...d.items.map(it=>`## ${it.title}\n\n来源分级：${it.source_level} · ${it.tags.join('、')}\n\n原文：${it.url}\n\n${d.category==='fde100'?'Muse 提供的案例原文（未独立核验完整性）':'Muse 解读 / 摘要（不等于原站全文）'}\n\n${it.body}`)].join('\n\n')).join('\n\n---\n\n');
}
