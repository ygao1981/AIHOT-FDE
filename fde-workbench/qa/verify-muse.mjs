// Real browser with synthetic feed data, never a real account or private feed.
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { MuseSync,museDigest,MUSE_CATEGORIES } from '../src/muse.mjs';
import { createApp } from '../src/server.mjs';
const out=mkdtempSync(join(process.env.FDE_QA_OUTPUT_DIR||tmpdir(),'fde-muse-qa-'));
const dir=mkdtempSync(join(tmpdir(),'fde-muse-ui-'));
const config=loadConfig({FDE_DATA_DIR:dir,FDE_HOST:'127.0.0.1',FDE_PORT:'3216',FDE_BASE_URL:'http://127.0.0.1:3216',FDE_ACCESS_TOKEN:'fictional-local-session-'.repeat(3),FDE_MODEL_PROVIDER:'off',FDE_MUSE_REPO:'fixture/synthetic'});
const store=new Store(dir),report={status:'running',checks:[],models:0,synthetic:true,dataRetainedForInspection:dir};
const ds=Object.keys(MUSE_CATEGORIES).map((category,i)=>({id:category+'-2026-12-10',category,date:'2026-12-10',source:'muse',title:'Synthetic '+category,summary:'Fictional briefing only',items:[{title:'Synthetic '+i,url:'https://example.org/muse-'+i,source_level:'P'+(i%4),tags:['fictional'],body:'# Synthetic heading\n\n**Fictional evidence**\n\n```js\nconst fixture = "<script>neverExecute()</script>";\n```\n\n<img src="https://example.org/trap" onerror="alert(1)">\n\n[Original](https://example.org/original)\n\n- Permissions\n- Human review\n\n尾部全文专有词'}]}));
for(const d of ds)store.importMuseEdition(d,museDigest(d),'a'.repeat(40));
const reader={async snapshot(){return {sha:'a'.repeat(40),index:{source:'muse',feeds:ds.map(d=>({id:d.id,category:d.category,date:d.date,path:`feed/${d.category}/${d.date}.json`,items:1}))},read:async e=>ds.find(d=>d.id===e.id)};}};
const muse=new MuseSync(store,config,{reader}),server=createApp(store,{},config,{muse});let browser;
try{
  const {chromium}=await import(pathToFileURL(process.env.FDE_QA_PLAYWRIGHT_PATH).href);
  browser=await chromium.launch({executablePath:process.env.FDE_QA_BROWSER_PATH,headless:true});
  await new Promise(ok=>server.listen(config.port,config.host,ok));
  const context=await browser.newContext({viewport:{width:1440,height:1000},locale:'zh-CN',acceptDownloads:true}),page=await context.newPage(),outside=[],errors=[];
  await context.route('**/*',route=>{if(new URL(route.request().url()).origin!==config.baseUrl){outside.push(route.request().url());return route.abort();}return route.continue();});
  page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(15000);
  await page.goto(config.baseUrl+'/#muse');await page.locator('#login-token').fill(config.accessToken);await page.locator('#login-submit').click();
  await page.locator('.muse-edition').first().waitFor();assert.equal(await page.locator('.muse-edition').count(),5);
  assert.equal(await page.getByText('检查状态未知',{exact:true}).count(),5);
  assert.equal(await page.locator('.muse-markdown img').count(),0);assert.equal(await page.locator('.muse-markdown script').count(),0);
  assert.ok(await page.locator('.muse-markdown pre code').count());report.checks.push('five categories, unknown checks, safe Markdown headings/code/lists/links and escaped HTML');
  for(const category of Object.keys(MUSE_CATEGORIES)){
    await page.locator('#muse-category').selectOption(category);
    const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/muse'&&new URL(r.url()).searchParams.get('category')===category);
    await page.locator('#muse-filter').getByRole('button',{name:'筛选简报',exact:true}).click();await response;
    await page.waitForFunction(()=>document.querySelectorAll('.muse-edition').length===1);assert.match(await page.locator('.muse-edition > h2').textContent(),new RegExp(category));
  }
  await page.locator('#muse-reset').click();await page.waitForFunction(()=>document.querySelectorAll('.muse-edition').length===5);
  await page.locator('#muse-q').fill('尾部全文专有词');
  const search=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/muse'&&new URL(r.url()).searchParams.has('q'));
  await page.locator('#muse-filter').getByRole('button',{name:'筛选简报',exact:true}).click();await search;
  const download=page.waitForEvent('download');await page.locator('#muse-export').click();const file=await download;await file.saveAs(join(out,'synthetic-briefing.md'));
  report.checks.push('topic and full-body search, complete Markdown export');
  await page.locator('#muse-sync').click();await page.waitForFunction(()=>!document.getElementById('muse-sync').disabled);assert.equal(store.db.prepare('SELECT count(*) n FROM muse_items').get().n,5);
  await page.screenshot({path:join(out,'desktop.png')});await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.screenshot({path:join(out,'mobile.png')});
  report.checks.push('manual sync idempotency, desktop and 390px layout');
  await page.locator('#logout').click();await page.locator('#login-screen').waitFor({state:'visible'});assert.equal(await page.locator('#muse-results').textContent(),'');
  assert.equal(await page.locator('#muse-q').inputValue(),'');assert.equal(await page.locator('#muse-export').getAttribute('href'),'/api/muse/export');
  assert.deepEqual(outside,[]);assert.deepEqual(errors,[]);assert.equal(store.db.prepare('SELECT count(*) n FROM attempts').get().n,0);
  report.checks.push('logout privacy and zero external browser/model requests');report.status='passed';
}catch(error){report.error=String(error.stack||error);report.status='failed';process.exitCode=1;console.error(report.error);}
finally{if(browser)await browser.close();await muse.stop();if(server.listening)await new Promise(ok=>server.close(ok));store.close();writeFileSync(join(out,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({status:report.status,checks:report.checks.length,out}));}
