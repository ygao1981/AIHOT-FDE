// Synthetic DOM checks. These do not claim browser layout or live X availability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { parseHTML } from 'linkedom';

function sample() {
  const post = { id: '1234567890123456789', url: 'https://x.com/example/status/1234567890123456789', author: 'example',
    text: '虚构知识库评测记录 <img src=x onerror=alert(1)>\n第二段代码说明', createdAt: null, favoriteCount: null };
  return { id: 'read-one', url: post.url, mode: 'thread', title: '虚构读取结果', readAt: '2026-12-02T00:00:00Z', completeness: 'partial',
    warnings: [{ code: 'partial', message: '虚构样本：引用长文可能截断。' }], posts: [post],
    ancestors: [{ ...post, author: 'before', text: '单独的上文' }], replies: [{ ...post, author: 'reply', text: '单独的回复' }],
    quoted: [{ ...post, author: 'quoted', text: '单独的引用' }],
    media: [{ id: 'photo-one', postId: post.id, state: 'available', previewUrl: '/api/discovery/x/media/photo-one', url: 'https://pbs.twimg.com/media/example.png', alt: '虚构图片' },
      { id: 'unsafe', state: 'available', previewUrl: 'https://example.org/not-local.png', url: 'https://example.org/not-local.png' },
      { id: 'missing', state: 'failed', url: 'https://pbs.twimg.com/media/failed.png' }] };
}
async function ui(t) {
  const { window, document } = parseHTML(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'));
  Object.defineProperty(window.HTMLSelectElement.prototype, 'value', { configurable: true,
    get() { return this.querySelector('option[selected]')?.value || this.querySelector('option')?.value || ''; },
    set(value) { for (const option of this.querySelectorAll('option')) option.toggleAttribute('selected', option.value === value); } });
  for (const form of document.querySelectorAll('form')) form.reset = function () {
    for (const field of this.querySelectorAll('input,textarea')) { field.value = ''; field.checked = false; }
  };
  const overview = { stats: {}, usage: {}, config: { provider: 'off', analysisEnabled: false, dailyLimit: 5 } };
  const ctx = { window, document, requests: [], read: sample(), fail: false, gate: null }, timers = new Set();
  const fetch = async (path, options = {}) => {
    const method = options.method || 'GET', body = options.body ? JSON.parse(options.body) : null;
    ctx.requests.push({ path, method, body });
    if (path === '/api/overview') return Response.json(overview);
    if (path.startsWith('/api/articles?') || path.startsWith('/api/discovery/leads?')) return Response.json({ items: [], total: 0 });
    if (path === '/api/discovery/x/reads') return Response.json({ items: [ctx.read] });
    if (path === '/api/discovery/x/reads/read-one') return Response.json(ctx.read);
    if (path === '/api/discovery/x/read') {
      if (ctx.gate) await ctx.gate;
      if (ctx.fail) return Response.json({ error: { code: 'source_http', message: '来源无法读取，请手动粘贴正文。' } }, { status: 400 });
      return Response.json(ctx.read);
    }
    if (path === '/api/discovery/x/import') return Response.json({ created: true, article: { id: 'article-one' } });
    throw new Error(`Unexpected mock request ${method} ${path}`);
  };
  const context = createContext({ window, document, Node: window.Node, URL, URLSearchParams, AbortController, Intl, Date, Response, fetch,
    location: { hash: '#library' }, history: { replaceState() {} }, console,
    setTimeout(callback, delay) { const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay); timer.unref(); timers.add(timer); return timer; },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); }, setInterval() {} });
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  for (const filename of ['discovery.js', 'daily.js', 'app.js']) await runInContext(readFileSync(new URL('../public/' + filename, import.meta.url), 'utf8'), context);
  ctx.run = code => runInContext(code, context);
  ctx.field = id => document.getElementById(id);
  ctx.field('x-read-url').value = ctx.read.url;
  return ctx;
}

test('X preview separates source authors, keeps missing metrics unknown and never embeds upstream markup or images', async t => {
  const ctx = await ui(t);
  await ctx.run('readXPost()');
  assert.equal(ctx.field('x-read-preview').hidden, false);
  assert.match(ctx.field('x-read-content').textContent, /喜欢 未知/);
  assert.match(ctx.field('x-read-content').textContent, /<img src=x/);
  assert.equal(ctx.field('x-read-content').querySelector('img'), null);
  const summaries = [...ctx.field('x-read-content').querySelectorAll('summary')].map(el => el.textContent);
  assert.deepEqual(summaries, ['上文（1）', '取得的回复（不代表全部评论）（1）', '引用内容（作者另列）（1）']);
  assert.deepEqual([...ctx.field('x-read-images').querySelectorAll('img')].map(el => el.getAttribute('src')), ['/api/discovery/x/media/photo-one']);
  assert.match(ctx.field('x-read-images').textContent, /下载失败/);
  assert.match(ctx.field('x-read-warnings').textContent, /可能截断/);
  assert.equal(ctx.requests.some(request => /\/queue|\/editorial/.test(request.path)), false);
});

test('partial X content needs explicit acknowledgment and import leaves model execution to a later user action', async t => {
  const ctx = await ui(t);
  await ctx.run('readXPost()');
  assert.equal(ctx.field('x-read-import').disabled, true);
  await ctx.run('importXRead()');
  assert.equal(ctx.requests.some(request => request.path === '/api/discovery/x/import'), false);
  ctx.field('x-read-ack').checked = true;
  ctx.field('x-read-ack').dispatchEvent(new ctx.window.Event('change'));
  assert.equal(ctx.field('x-read-import').disabled, false);
  await ctx.run('importXRead()');
  assert.deepEqual(ctx.requests.find(request => request.path === '/api/discovery/x/import').body, { id: 'read-one', acknowledgePartial: true });
  assert.equal(ctx.field('x-read-import').disabled, true);
  assert.equal(ctx.field('x-read-open').hidden, false);
  assert.match(ctx.field('x-read-import-feedback').textContent, /尚未启动 AI 分析/);
  assert.equal(ctx.requests.some(request => /\/queue|\/editorial/.test(request.path)), false);
});

test('a failed X read preserves the previous preview and manually pasted fallback text', async t => {
  const ctx = await ui(t);
  await ctx.run('readXPost()');
  ctx.field('x-excerpt').value = '保留我手动复制的正文。';
  ctx.fail = true;
  await ctx.run('readXPost({refresh:true})');
  assert.equal(ctx.field('x-read-title').textContent, '虚构读取结果');
  assert.equal(ctx.field('x-excerpt').value, '保留我手动复制的正文。');
  assert.match(ctx.field('x-read-feedback').textContent, /上一次成功的预览仍保留/);
  assert.equal(ctx.field('x-read-submit').disabled, false);
  assert.equal(ctx.requests.filter(request => request.path === '/api/discovery/x/read').at(-1).body.refresh, true);
});

test('opening X reading history only reads local records and never marks uncertain content as complete', async t => {
  const ctx = await ui(t);
  ctx.read.completeness = 'unverified';
  const before = ctx.requests.length;
  await ctx.run('loadXReadHistory()');
  await ctx.run("openXRead('read-one')");
  assert.ok(ctx.requests.slice(before).every(request => request.method === 'GET'));
  assert.match(ctx.field('x-read-completeness').textContent, /待人工核对/);
  assert.match(ctx.field('x-read-meta').textContent, /使用已保存结果/);
  assert.equal(ctx.field('x-read-ack-row').hidden, true);
  assert.equal(ctx.field('x-read-import').disabled, false);
});

test('a delayed X result cannot restore private content after session reset', async t => {
  const ctx = await ui(t);
  let release;
  ctx.gate = new Promise(resolve => { release = resolve; });
  const pending = ctx.run('readXPost()');
  ctx.run('state.authenticated=false; resetDiscovery(); state.authenticated=true;');
  release();
  await pending;
  assert.equal(ctx.field('x-read-preview').hidden, true);
  assert.equal(ctx.field('x-read-title').textContent, '');
  assert.equal(ctx.field('x-read-images').children.length, 0);
  assert.equal(ctx.run('xReaderUI.current'), null);
});
