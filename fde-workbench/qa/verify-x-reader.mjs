// Real browser + private HTTP/SQLite, with synthetic X responses. No account or upstream network.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { loadConfig, readSources, AppError } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { Worker } from '../src/worker.mjs';
import { Discovery } from '../src/discovery.mjs';
import { createApp } from '../src/server.mjs';
import { XReader } from '../src/x-reader.mjs';

const outputParent = process.env.FDE_QA_OUTPUT_DIR ? resolve(process.env.FDE_QA_OUTPUT_DIR) : tmpdir();
mkdirSync(outputParent, { recursive: true });
const outputDir = mkdtempSync(join(outputParent, 'fde-x-reader-qa-'));
const report = {
  status: 'running', phase: 'setup', startedAt: new Date().toISOString(), passed: [], outputDir,
  browserValidationCompleted: false, liveXValidationCompleted: false, modelRequests: null,
  viewports: [{ width: 1440, height: 1000 }, { width: 390, height: 844 }],
  fixtures: '虚构帖子、串文、引用和浏览器生成的测试 PNG；没有真实 X 帖文、用户数据或模型输出。',
  limitations: ['验证真实浏览器、应用 HTTP、缓存和 SQLite，不证明 X 上游接口可用或内容完整。', '不访问用户 Windows、本机正式库或 Codex 登录目录。'],
  cleanup: { browserClosed: true, workerStopped: true, serverStopped: true, storeClosed: true, temporaryDatabaseRemoved: true },
};
let browser, server, store, worker, xReader, dataDir;
function checked(label) { report.passed.push(label); console.log(`PASS ${label}`); }

try {
  const modulePath = process.env.FDE_QA_PLAYWRIGHT_PATH;
  if (!modulePath || !isAbsolute(modulePath)) throw new Error('请设置 FDE_QA_PLAYWRIGHT_PATH，沿用 qa/README.md 的独立开发工具目录。');
  const { chromium } = await import(pathToFileURL(modulePath).href);
  const executablePath = process.env.FDE_QA_BROWSER_PATH || chromium.executablePath();
  if (!isAbsolute(executablePath) || !existsSync(executablePath)) throw new Error('未找到开发用 Chromium，浏览器验收尚未运行。');
  dataDir = mkdtempSync(join(tmpdir(), 'fde-x-reader-qa-db-'));
  report.cleanup.temporaryDatabaseRemoved = false;
  const port = process.env.FDE_QA_PORT || '3219';
  const config = loadConfig({ FDE_HOST: '127.0.0.1', FDE_PORT: port, FDE_BASE_URL: `http://127.0.0.1:${port}`,
    FDE_DATA_DIR: dataDir, FDE_ACCESS_TOKEN: randomBytes(32).toString('base64url'), FDE_MODEL_PROVIDER: 'off',
    FDE_ANALYSIS_ENABLED: 'false', FDE_AUTO_ANALYZE: 'false', FDE_COLLECT_ENABLED: 'false' });
  store = new Store(dataDir, readSources());
  report.cleanup.storeClosed = false;
  let clock = Date.now(), parserCalls = 0, imageCalls = 0, failRead = false, png;
  const postId = '1234567890123456789', targetUrl = `https://x.com/fixture/status/${postId}`;
  const syntheticPost = (id, author, text, more = {}) => ({ id, author, text, created_at: '2026-11-01T00:00:00Z', favorite_count: null, ...more });
  const body = '虚构验收资料：企业知识库试点先整理授权文档，再验证 RAG 检索、权限隔离、更新策略和评测。团队比较了关键词检索与混合检索，记录失败样本，再由人工核对回答引文。这是测试生成的内容，不代表任何企业实际上线或取得效果。';
  const raw = { start_id: postId,
    posts: [syntheticPost(postId, 'fixture', body + '\n\n<img src=x onerror=alert(1)> 这里只是待分析文字。', {
      is_article: true, note_completed: true, article_title: '虚构验收：知识库检索评测',
      media: [{ url: 'https://pbs.twimg.com/media/fixture.png', alt: '虚构知识库评测示意图', width: 640, height: 360 },
        { url: 'https://pbs.twimg.com/media/missing.png', alt: '故意失败的附件', width: 640, height: 360 }] }),
      syntheticPost('1234567890123456790', 'fixture', '同一作者的第二条：记录检索失败案例，再比较候选方案。此为虚构串文。', { parent: postId })],
    ancestors: [syntheticPost('1234567890123456788', 'before_fixture', '其他作者的前置上下文。此为虚构资料。')],
    replies: [syntheticPost('1234567890123456791', 'reply_fixture', '独立回复，不能当成主作者结论。此为虚构回复。')],
    quoted: [syntheticPost('1234567890123456792', 'quote_fixture', '故意保留截断的引用，用于验证缺失提示……', { is_note: true, note_completed: false })],
    diagnostics: { chain_ok: true, start_page_ok: true, request_count: 0, uncompleted_longform: 1 },
    unsupported_media: [{ type: 'video', post_id: postId }],
  };
  xReader = new XReader(store, config, {
    now: () => clock,
    runner: async () => { parserCalls++; if (failRead) throw new AppError('x_unavailable', '虚构测试：公开帖子读取失败。', 502); return structuredClone(raw); },
    fetcher: async () => { assert.fail('Synthetic X browser acceptance must not fetch upstream text'); },
    imageFetcher: async url => { imageCalls++; if (url.endsWith('missing.png')) throw new AppError('x_image_unavailable', '虚构测试：这张图片无法取得。'); return { data: png, contentType: 'image/png' }; },
  });
  worker = new Worker(store, config, { collector: async () => { assert.fail('Collection must remain off'); } });
  report.cleanup.workerStopped = false;
  const discovery = new Discovery(store, config, { fetcher: async () => { assert.fail('Discovery upstream requests are outside this acceptance'); } });
  server = createApp(store, worker, config, { discovery, xReader });
  report.phase = 'server-start';
  await new Promise((resolveReady, reject) => { server.once('error', reject); server.listen(config.port, '127.0.0.1', resolveReady); });
  report.cleanup.serverStopped = false;
  report.phase = 'browser-launch';
  browser = await chromium.launch({ executablePath, headless: true });
  report.cleanup.browserClosed = false;
  const context = await browser.newContext({ viewport: report.viewports[0], locale: 'zh-CN', timezoneId: 'Asia/Singapore' });
  const externalRequests = [], pageErrors = [], mutations = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin !== config.baseUrl) { externalRequests.push(route.request().url()); return route.abort(); }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => { if (request.method() !== 'GET') mutations.push({ path: new URL(request.url()).pathname, method: request.method() }); });
  // The attachment is generated locally for this test, not copied from an external post.
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#e9f2ee'; ctx.fillRect(0, 0, 640, 360);
    ctx.fillStyle = '#163f37'; ctx.fillRect(0, 0, 640, 72);
    ctx.fillStyle = '#ffffff'; ctx.font = 'bold 28px sans-serif'; ctx.fillText('Synthetic RAG evaluation', 30, 48);
    ctx.fillStyle = '#163f37'; ctx.font = '23px sans-serif';
    ['1. Authorized documents', '2. Retrieval and citations', '3. Human review', 'Fixture only - no real customer data'].forEach((line, i) => ctx.fillText(line, 30, 125 + i * 56));
    return canvas.toDataURL('image/png').split(',')[1];
  });
  png = Buffer.from(encoded, 'base64');
  report.phase = 'browser-interaction';
  await page.goto(config.baseUrl + '/#discovery');
  await page.locator('#login-screen').waitFor({ state: 'visible' });
  await page.locator('#login-token').fill(config.accessToken);
  await page.locator('#login-submit').click();
  await page.locator('#view-discovery').waitFor({ state: 'visible' });
  await page.locator('[data-discovery="x"]').click();
  await page.locator('#x-read-url').fill(targetUrl);
  await page.locator('#x-read-media').check();
  const readResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/discovery/x/read' && response.status() === 200);
  await page.locator('#x-read-submit').click();
  const first = await (await readResponse).json();
  await page.locator('#x-read-preview').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('x-read-submit').disabled);
  assert.equal(first.completeness, 'partial');
  assert.equal(parserCalls, 1); assert.equal(imageCalls, 2);
  assert.equal(await page.locator('#x-read-import').isDisabled(), true);
  assert.match(await page.locator('#x-read-completeness').innerText(), /部分内容缺失/);
  assert.match(await page.locator('#x-read-content').innerText(), /喜欢 未知/);
  assert.equal(await page.locator('#x-read-content img').count(), 0);
  for (const label of ['上文（1）', '取得的回复（不代表全部评论）（1）', '引用内容（作者另列）（1）']) {
    const contextSection = page.locator('#x-read-content details').filter({ has: page.getByText(label, { exact: true }) });
    await contextSection.locator('summary').click();
    assert.match(await contextSection.innerText(), /fixture/);
  }
  checked('公开帖文按正文、上文、回复与引用分区，缺失和未知指标可见，源文字不执行 HTML');
  const image = page.locator('#x-read-images img');
  await image.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => { const img = document.querySelector('#x-read-images img'); return img?.complete && img.naturalWidth === 640 && img.naturalHeight === 360; });
  const imageUrl = await image.getAttribute('src');
  assert.match(imageUrl, /^\/api\/discovery\/x\/media\/[a-f0-9]{64}$/);
  assert.match(await page.locator('#x-read-images').innerText(), /下载失败/);
  const privateImage = await context.request.get(config.baseUrl + imageUrl);
  assert.equal(privateImage.status(), 200);
  assert.match(privateImage.headers()['content-type'], /^image\/png/);
  assert.equal((await privateImage.body()).length, png.length);
  report.imageEvidence = { width: 640, height: 360, bytes: png.length, path: imageUrl };
  await page.screenshot({ path: join(outputDir, 'desktop-x-reader.png'), fullPage: true });
  checked('图片通过私有接口实际解码，失败附件单独标明；不自动请求外部图片');

  const beforeImport = store.db.prepare('SELECT count(*) n FROM articles').get().n;
  const rejected = await page.evaluate(async id => {
    const response = await fetch('/api/discovery/x/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    return { status: response.status, body: await response.json() };
  }, first.id);
  assert.equal(rejected.status, 409); assert.equal(rejected.body.error.code, 'x_partial_confirmation');
  assert.equal(store.db.prepare('SELECT count(*) n FROM articles').get().n, beforeImport);
  await page.locator('#x-read-ack').check();
  const importedResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/discovery/x/import' && response.status() === 200);
  await page.locator('#x-read-import').click();
  const imported = await (await importedResponse).json();
  await page.locator('#x-read-open').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('x-read-submit').disabled);
  assert.equal(imported.created, true);
  assert.equal(store.db.prepare('SELECT count(*) n FROM articles').get().n, beforeImport + 1);
  assert.match(store.getArticle(imported.article.id).body, /故意保留截断的引用/);
  checked('缺失确认同时受页面和后端约束，人工确认后保存带出处与缺失提示的正文');

  const repeatedResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/discovery/x/read' && response.status() === 200);
  await page.locator('#x-read-submit').click();
  assert.equal((await (await repeatedResponse).json()).cacheHit, true);
  await page.waitForFunction(() => !document.getElementById('x-read-submit').disabled);
  assert.equal(parserCalls, 1); assert.equal(imageCalls, 2);
  assert.equal(await page.locator('#x-read-import').isDisabled(), true);
  await page.locator('#x-read-history > summary').click();
  await page.locator('#x-read-history-list button').first().click();
  await page.waitForFunction(() => !document.getElementById('x-read-submit').disabled && document.getElementById('x-read-feedback').textContent.includes('没有重新访问 X'));
  assert.equal(parserCalls, 1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM articles').get().n, beforeImport + 1);
  checked('重复读取与历史浏览复用保存结果，既有研究库资料不重复创建');

  await page.locator('#x-excerpt').fill('手工复制的备用正文，失败后应保留。');
  failRead = true; clock += 61000;
  const failedResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/discovery/x/read' && response.status() === 502);
  await page.locator('#x-read-refresh').click(); await failedResponse;
  await page.waitForFunction(() => !document.getElementById('x-read-submit').disabled);
  assert.match(await page.locator('#x-read-feedback').innerText(), /上一次成功的预览仍保留/);
  assert.equal(await page.locator('#x-excerpt').inputValue(), '手工复制的备用正文，失败后应保留。');
  assert.equal(await page.locator('#x-read-title').innerText(), '虚构验收：知识库检索评测');
  checked('显式重新读取失败时保留旧结果、附件与手工粘贴内容');

  await page.setViewportSize(report.viewports[1]);
  await page.locator('#x-read-preview').scrollIntoViewIfNeeded();
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const geometry = await page.locator('#x-read-preview').boundingBox();
  assert.ok(geometry && geometry.x >= -1 && geometry.x + geometry.width <= 391);
  report.mobilePreviewGeometry = geometry;
  await page.screenshot({ path: join(outputDir, 'mobile-x-reader.png'), fullPage: true });
  await image.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(outputDir, 'mobile-x-attachment.png'), fullPage: false });
  checked('390 像素视口无横向溢出，正文、缺失提示和图片可阅读');

  await page.locator('#logout').click();
  await page.locator('#login-screen').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#x-read-preview').isHidden(), true);
  assert.equal(await page.locator('#x-read-title').textContent(), '');
  assert.equal(await page.locator('#x-read-images').textContent(), '');
  assert.equal(await page.locator('#x-read-history-list').textContent(), '');
  assert.equal((await context.request.get(config.baseUrl + imageUrl)).status(), 401);
  assert.equal((await context.request.get(config.baseUrl + '/api/discovery/x/reads')).status(), 401);
  checked('主动退出清除私有全文与图片预览，附件和读取记录接口重新要求登录');
  assert.deepEqual(pageErrors, []); assert.deepEqual(externalRequests, []);
  assert.equal(mutations.some(request => /\/queue|\/editorial/.test(request.path)), false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM attempts').get().n, 0);
  report.fixtureParserCalls = parserCalls; report.fixtureImageCalls = imageCalls;
  report.modelRequests = 0; report.browserValidationCompleted = true;
  report.phase = 'completed'; report.status = 'passed';
  checked('全程没有外部网络、模型尝试或未捕获页面异常');
} catch (error) {
  report.status = 'failed'; report.error = { name: error?.name || 'Error', message: String(error?.message || error) };
  console.error(`FAIL ${report.phase}: ${String(error?.message || error).split('\n').slice(0, 8).join('\n')}`);
  process.exitCode = 1;
} finally {
  const cleanup = async (key, fn) => {
    try { await fn(); report.cleanup[key] = true; }
    catch (error) { report.cleanup[key] = false; report.cleanupErrors ||= []; report.cleanupErrors.push({ step: key, message: String(error?.message || error) }); report.status = 'failed'; process.exitCode = 1; }
  };
  if (store) { try { report.modelRequests = store.db.prepare('SELECT count(*) n FROM attempts').get().n; } catch {} }
  if (browser) await cleanup('browserClosed', () => browser.close());
  xReader?.close();
  if (worker) await cleanup('workerStopped', () => worker.stop());
  if (server?.listening) await cleanup('serverStopped', () => new Promise((resolveClosed, reject) => {
    server.close(error => error ? reject(error) : resolveClosed()); server.closeAllConnections();
  }));
  if (store) await cleanup('storeClosed', () => store.close());
  if (dataDir && report.cleanup.storeClosed) await cleanup('temporaryDatabaseRemoved', () => rmSync(dataDir, { recursive: true, force: true }));
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(outputDir, 'x-reader-results.json'), JSON.stringify(report, null, 2));
  console.log(`报告目录：${outputDir}`);
}
