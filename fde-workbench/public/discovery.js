'use strict';

const discoveryUI = { catalog: null, channel: 'hn', result: null, submitted: null, busy: false, offset: 0, leadRequest: 0 };
const xReaderUI = { current: null, busy: false, request: 0, historyRequest: 0 };
const discoveryLabels = { story: 'Hacker News', post: 'X 帖子', repository: 'GitHub 仓库', issue: 'GitHub Issue',
  pull: 'GitHub PR', release: 'GitHub Release', doc: 'GitHub 文档更新', discussion: 'GitHub Discussion' };
const discoveryRanks = ['低优先级', '待核对', '工程相关', '含工程细节'];

function fillOptions(select, options) {
  for (const [value, label] of options) select.append(node('option', { value, text: label }));
}
async function openDiscovery() {
  if (!discoveryUI.catalog) {
    const catalog = await api('/api/discovery/catalog');
    if (!state.authenticated || discoveryUI.catalog) return;
    discoveryUI.catalog = catalog;
    for (const id of ['hn-topic', 'x-topic']) {
      fillOptions($(id), catalog.topics.map(topic => [topic.id, topic.label]));
      $(id).value = catalog.topics[0].id;
    }
    fillOptions($('x-author'), catalog.authors.map(author => [author.handle, author.name]));
    fillOptions($('github-repo'), catalog.repositories.map(repo => [repo.repo, repo.label]));
    $('github-repo').value = catalog.repositories[0].repo;
    $('x-authors').replaceChildren(...catalog.authors.map(author => node('li', {},
      externalLink(author.name, `https://x.com/${author.handle}`), node('span', { text: author.focus }))));
    $('github-hint').textContent = catalog.githubDiscussions
      ? '从公开仓库读取活动。短时间内检查相同条件会复用前一次结果。'
      : '公开仓库可直接检查。讨论区可在 GitHub 原生页面查看。';
    useTopic('hn');
    useTopic('x');
    showGithubLinks();
  }
  await loadLeads();
  if (discoveryUI.channel === 'x') await loadXReadHistory();
}
function useTopic(channel) {
  const topic = discoveryUI.catalog?.topics.find(entry => entry.id === $(`${channel}-topic`).value);
  if (topic) $(`${channel}-query`).value = topic[channel];
  if (channel === 'x') updateXSearch();
}
function updateXSearch() {
  const terms = [$('x-query').value.trim(), $('x-author').value ? `from:${$('x-author').value}` : ''].filter(Boolean);
  $('x-open-search').href = terms.length ? 'https://x.com/search?' + new URLSearchParams({ q: terms.join(' '), f: 'live' }) : 'https://x.com/search-advanced';
}
function showGithubLinks() {
  const repo = discoveryUI.catalog?.repositories.find(entry => entry.repo === $('github-repo').value);
  $('github-links').replaceChildren(...(repo ? [
    externalLink('打开仓库', 'https://github.com/' + repo.repo),
    externalLink('打开讨论区', 'https://github.com/' + repo.repo + '/discussions'),
  ] : []));
  $('github-watch').checked = Boolean(repo?.watching);
  $('github-watch').disabled = !repo;
  $('github-watch-status').textContent = repo?.watching
    ? (state.overview?.config?.collectEnabled ? (repo.checkedAt ? `上次定时检查 ${date(repo.checkedAt,true)}` : '等待首次定时检查。') : '已加入跟踪。定时采集当前关闭，可手动检查。')
    : '开启定时采集后，已跟踪仓库约每 12 小时检查一次，工程更新保存到线索池。';
}
async function saveGithubWatch() {
  const repo = discoveryUI.catalog?.repositories.find(entry => entry.repo === $('github-repo').value);
  if (!repo) return;
  const input = $('github-watch'), enabled = input.checked;
  input.disabled = true;
  try {
    await api('/api/discovery/watch', { method:'POST', body:{ repo:repo.repo, enabled } });
    if (state.authenticated) repo.watching = enabled;
  } catch (error) { if (state.authenticated) toast(message(error)); }
  finally { if (state.authenticated) showGithubLinks(); }
}
function setDiscoveryChannel(channel) {
  discoveryUI.channel = channel;
  for (const button of document.querySelectorAll('[data-discovery]')) {
    const selected = button.dataset.discovery === channel;
    button.setAttribute('aria-pressed', String(selected));
    $(`discovery-${button.dataset.discovery}`).hidden = !selected;
  }
  renderDiscoveryResults();
  if (channel === 'x' && state.authenticated) void loadXReadHistory();
}
function resetDiscovery() {
  discoveryUI.leadRequest++;
  discoveryUI.offset = 0;
  discoveryUI.result = null;
  discoveryUI.submitted = null;
  $('lead-list').replaceChildren();
  $('lead-report').textContent = '';
  $('lead-pages').hidden = true;
  $('x-feedback').textContent = '';
  $('x-save').reset();
  xReaderUI.request++;
  xReaderUI.historyRequest++;
  xReaderUI.current = null;
  setXReaderBusy(false);
  $('x-read').reset();
  $('x-read-feedback').textContent = '';
  $('x-read-preview').hidden = true;
  $('x-read-content').replaceChildren();
  $('x-read-images').replaceChildren();
  $('x-read-warnings').replaceChildren();
  $('x-read-title').textContent = '';
  $('x-read-meta').textContent = '';
  $('x-read-source').replaceChildren();
  $('x-read-import-feedback').textContent = '';
  $('x-read-history-list').replaceChildren();
  $('x-read-history-status').textContent = '';
  renderDiscoveryResults();
}
function mentionMeta(item) {
  const pointsLabel = item.kind === 'repository' ? '星标' : item.channel === 'hn' ? '积分' : '互动';
  const metrics = item.kind === 'repository' ? [`${pointsLabel} ${item.points == null ? '未知' : count(item.points)}`] : [
    `${pointsLabel} ${item.points == null ? '未知' : count(item.points)}`,
    `评论 ${item.comments == null ? '未知' : count(item.comments)}`,
  ];
  const when = item.activityAt ? `更新 ${date(item.activityAt)}` : item.publishedAt ? date(item.publishedAt) : '日期未知';
  return [discoveryLabels[item.kind], when, ...metrics].join(' · ');
}
function renderDiscoveryResults() {
  const result = discoveryUI.result, visible = result && discoveryUI.channel === result.channel;
  $('discovery-results').hidden = !visible;
  if (!visible) {
    $('discovery-list').replaceChildren();
    $('discovery-warnings').replaceChildren();
    return;
  }
  $('discovery-report').textContent = result.message || (result.items.length
    ? `本页 ${count(result.items.length)} 条${result.total != null ? `，搜索共匹配 ${count(result.total)} 条` : ''}`
    : '没有找到符合条件的更新。可以扩大日期范围或更换关键词。');
  $('discovery-warnings').replaceChildren(...items(result.warnings).map(warning => node('li', { text: warning })));
  $('discovery-warnings').hidden = !items(result.warnings).length;
  $('save-discovery-batch').hidden = !result.items.some(item => item.priority > 0);
  $('discovery-list').replaceChildren(...result.items.map(entry => {
    const label = entry.saved ? '已保存' : '保存线索';
    const detail = node('div', { class: 'discovery-entry-main' },
      node('p', { class: 'discovery-meta', text: mentionMeta(entry) }),
      node('h3', { text: entry.title }), entry.excerpt ? node('p', { class: 'discovery-excerpt', text: short(entry.excerpt, 260) }) : null,
      node('div', { class: 'discovery-actions' }, externalLink('查看来源', entry.url),
        entry.relatedUrl && entry.relatedUrl !== entry.url ? externalLink('打开原文', entry.relatedUrl) : null));
    return node('article', { class: 'discovery-entry' },detail,node('div', { class: 'discovery-entry-side' },
      badge(discoveryRanks[entry.priority], entry.priority >= 2 ? 'success' : 'outline'),
      action(label, event => saveSearchLeads(event.currentTarget, [entry.url]), { class:'small', disabled: entry.saved })));
  }));
  $('discovery-pages').hidden = result.channel !== 'hn' || !(result.page || result.hasMore);
  $('discovery-page-label').textContent = `第 ${(result.page ?? 0) + 1} 页`;
  $('discovery-prev').disabled = !result.page;
  $('discovery-next').disabled = !result.hasMore;
}
async function runDiscovery(channel, params, button) {
  if (discoveryUI.busy) return;
  discoveryUI.busy = true;
  busyButton(button, true, channel === 'hn' ? '正在搜索…' : '正在检查…');
  discoveryUI.result = { channel, items: [], message: channel === 'hn' ? '正在搜索 Hacker News…' : '正在读取仓库活动…' };
  renderDiscoveryResults();
  try {
    const result = await api(`/api/discovery/${channel}?${params}`, { timeout: channel === 'github' ? 135000 : 18000 });
    if (state.authenticated) discoveryUI.result = { ...result, channel };
  } catch (error) {
    if (state.authenticated) discoveryUI.result = { channel, items: [], message: message(error) };
  } finally {
    discoveryUI.busy = false;
    busyButton(button, false);
    if (state.authenticated) renderDiscoveryResults();
  }
}
function searchHn(event) {
  event.preventDefault();
  const params = new URLSearchParams();
  for (const [key, id] of [['q','hn-query'],['points','hn-points'],['comments','hn-comments'],['from','hn-from'],['to','hn-to'],['sort','hn-sort']])
    if ($(id).value) params.set(key, $(id).value);
  discoveryUI.submitted = params;
  return runDiscovery('hn', params, $('hn-submit'));
}
function changeHnPage(change) {
  const params = new URLSearchParams(discoveryUI.submitted);
  params.set('page', Number(discoveryUI.result?.page ?? 0) + change);
  return runDiscovery('hn', params, $(change > 0 ? 'discovery-next' : 'discovery-prev'));
}
async function saveSearchLeads(button, urls) {
  const result = discoveryUI.result;
  if (!result?.snapshot) return;
  busyButton(button, true, '正在保存…');
  try {
    const saved = await api('/api/discovery/leads', { method:'POST', body:{ snapshot: result.snapshot, urls } });
    if (!state.authenticated) return;
    for (const entry of result.items) if (urls ? urls.includes(entry.url) : entry.priority > 0) entry.saved = true;
    toast(leadFeedback(saved));
    await loadLeads({ reset:true });
  } catch (error) {
    if (state.authenticated) toast(message(error));
  } finally {
    busyButton(button, false);
    if (state.authenticated && discoveryUI.result === result) renderDiscoveryResults();
  }
}
function leadFeedback({ added, duplicates, linked }) {
  return `新增 ${count(added)} 条线索，更新 ${count(duplicates)} 条已有记录${linked ? `，${count(linked)} 条与既有原文归为一组` : ''}。`;
}
async function saveXPost(event) {
  event.preventDefault();
  const feedback = $('x-feedback'), button = $('x-submit');
  feedback.textContent = '';
  busyButton(button, true, '正在保存…');
  try {
    const result = await api('/api/discovery/leads', { method:'POST', body:{ url:$('x-post').value, relatedUrl:$('x-original').value, excerpt:$('x-excerpt').value } });
    if (!state.authenticated) return;
    $('x-save').reset();
    feedback.textContent = leadFeedback(result);
    await loadLeads({ reset:true });
  } catch (error) { if (state.authenticated) feedback.textContent = message(error); }
  finally { busyButton(button, false); }
}
function setXReaderBusy(busy, label = '正在读取…') {
  xReaderUI.busy = busy;
  for (const id of ['x-read-submit', 'x-read-refresh', 'x-read-url', 'x-read-mode', 'x-read-media']) $(id).disabled = busy;
  $('x-read-submit').textContent = busy ? label : '读取正文';
  updateXReadImport();
}
function updateXReadImport() {
  const current = xReaderUI.current;
  $('x-read-import').disabled = xReaderUI.busy || !current || Boolean(current.articleId) ||
    (current.completeness === 'partial' && !$('x-read-ack').checked);
  $('x-read-import').textContent = current?.articleId ? '已收入研究库' : '收入研究库';
  $('x-read-open').hidden = !current?.articleId;
}
function xReadPost(post) {
  const types = [post.isArticle ? 'X 长文' : post.isNote ? '长帖子' : '帖子', post.truncated ? '正文可能截断' : null].filter(Boolean);
  return node('article', { class: 'x-read-post' },
    node('div', { class: 'discovery-actions' }, externalLink(post.author ? `@${post.author}` : '作者未注明', post.url),
      ...types.map(label => badge(label, post.truncated ? 'warning' : 'outline'))),
    node('p', { class: 'discovery-meta', text: `${date(post.createdAt, true)} · 喜欢 ${post.favoriteCount == null ? '未知' : count(post.favoriteCount)}` }),
    node('div', { class: 'x-read-text', text: text(post.text, '未取得正文。') }));
}
function xReadSection(label, posts, { collapsed = false } = {}) {
  if (!posts.length) return null;
  return collapsed ? node('details', { class: 'x-read-context' }, node('summary', { text: `${label}（${count(posts.length)}）` }), ...posts.map(xReadPost)) :
    node('section', { class: 'x-read-section' }, node('h4', { text: `${label}（${count(posts.length)}）` }), ...posts.map(xReadPost));
}
function xReadMedia(media) {
  // Images can load only through the authenticated local route, never an upstream URL.
  const local = media.state === 'available' && typeof media.previewUrl === 'string' &&
    /^\/api\/discovery\/x\/media\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?$/.test(media.previewUrl) ? media.previewUrl : null;
  const statuses = { not_requested: '未下载', available: local ? '已下载' : '未提供可预览图片', failed: '下载失败', unsupported: '不支持的视频或 GIF' };
  const caption = node('figcaption', {}, node('span', { text: statuses[media.state] || '状态未知' }),
    media.sourceWidth && media.sourceHeight ? node('span', { text: ` · 来源标注 ${media.sourceWidth} × ${media.sourceHeight}，非下载文件尺寸` }) : null,
    media.alt ? node('p', { text: `作者附图说明：${media.alt}` }) : null,
    externalLink('打开附件来源', media.url));
  const img = local ? node('img', { src: local, alt: text(media.alt, '帖子图片附件，未进行文字识别'), loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer',
    onError: event => { event.currentTarget.hidden = true; caption.prepend(node('p', { text: '图片预览未能打开，可核对附件来源。' })); } }) : null;
  return node('figure', { class: 'x-read-image' }, img, caption);
}
function renderXRead(result) {
  xReaderUI.current = result;
  $('x-read-preview').hidden = false;
  $('x-read-title').textContent = text(result.title, 'X 帖子读取结果');
  $('x-read-completeness').textContent = result.completeness === 'partial' ? '部分内容缺失' : '完整性待人工核对';
  $('x-read-meta').textContent = `${result.mode === 'post' ? '指定单篇' : '作者串文与上下文'} · 读取于 ${date(result.readAt, true)}${result.cacheHit ? ' · 使用已保存结果' : ''}`;
  $('x-read-source').replaceChildren(...[externalLink('在 X 核对原文', result.url)].filter(Boolean));
  $('x-read-warnings').replaceChildren(...items(result.warnings).map(warning => node('li', { text: typeof warning === 'string' ? warning : warning.message })));
  $('x-read-warnings').hidden = !items(result.warnings).length;
  const posts = items(result.posts);
  $('x-read-content').replaceChildren(...[
    xReadSection('正文', posts),
    !posts.length && result.body ? node('div', { class: 'x-read-text', text: result.body }) : null,
    xReadSection('上文', items(result.ancestors), { collapsed: true }),
    xReadSection('取得的回复（不代表全部评论）', items(result.replies), { collapsed: true }),
    xReadSection('引用内容（作者另列）', items(result.quoted), { collapsed: true }),
  ].filter(Boolean));
  const media = items(result.media);
  $('x-read-images').replaceChildren(...(media.length ? [node('h4', { text: '图片与附件' }),
    node('p', { class: 'form-hint', text: '下载图片不等于识别图中文字。视频和 GIF 不提取，截图命令请逐项核对。' }),
    node('div', { class: 'x-read-gallery' }, ...media.map(xReadMedia))] : []));
  $('x-read-ack').checked = false;
  $('x-read-ack-row').hidden = result.completeness !== 'partial';
  $('x-read-import-feedback').textContent = result.articleId ? '已有关联资料，可在研究库核对。没有启动模型。' : '收录正文后，由你在研究库选择是否进行 AI 分析。';
  updateXReadImport();
}
async function readXPost({ refresh = false } = {}) {
  if (xReaderUI.busy || !state.authenticated) return;
  const current = xReaderUI.current;
  const body = { url: refresh && current ? current.url : $('x-read-url').value.trim(),
    mode: refresh && current ? current.mode : $('x-read-mode').value, media: $('x-read-media').checked, ...(refresh ? { refresh: true } : {}) };
  if (!body.url) { $('x-read-url').focus(); return; }
  const request = ++xReaderUI.request;
  setXReaderBusy(true);
  $('x-read-feedback').textContent = '正在读取选中的公开帖子；这一步不调用模型。';
  try {
    const result = await api('/api/discovery/x/read', { method: 'POST', body, timeout: 150000 });
    if (!state.authenticated || request !== xReaderUI.request) return;
    renderXRead(result);
    $('x-read-feedback').textContent = result.cacheHit ? '已打开保存结果。需要核对新内容时，可点「重新读取这篇」。' : '读取结果已保存，请核对正文、作者和缺失提示。';
    await loadXReadHistory();
  } catch (error) {
    if (state.authenticated && request === xReaderUI.request) $('x-read-feedback').textContent = message(error) + (xReaderUI.current ? ' 上一次成功的预览仍保留。' : ' 可在下方手动保存线索。');
  } finally { if (request === xReaderUI.request) setXReaderBusy(false); }
}
async function importXRead() {
  const current = xReaderUI.current;
  if (xReaderUI.busy || !current || current.articleId || (current.completeness === 'partial' && !$('x-read-ack').checked)) return;
  const request = ++xReaderUI.request;
  setXReaderBusy(true, '正在收录…');
  $('x-read-import-feedback').textContent = '正在收入研究库…';
  try {
    const result = await api('/api/discovery/x/import', { method: 'POST', body: { id: current.id, acknowledgePartial: $('x-read-ack').checked } });
    if (!state.authenticated || request !== xReaderUI.request || xReaderUI.current !== current) return;
    current.articleId = result.article?.id || result.articleId;
    $('x-read-import-feedback').textContent = result.created ? '已收入研究库，尚未启动 AI 分析。' : '已关联研究库中的同一资料，没有覆盖已有研究或调用模型。';
    await Promise.allSettled([loadLeads({ reset: true }), loadXReadHistory(), loadOverview({ quiet: true })]);
  } catch (error) { if (state.authenticated && request === xReaderUI.request) $('x-read-import-feedback').textContent = message(error); }
  finally { if (request === xReaderUI.request) setXReaderBusy(false); }
}
async function loadXReadHistory() {
  const request = ++xReaderUI.historyRequest;
  try {
    const result = await api('/api/discovery/x/reads');
    if (!state.authenticated || request !== xReaderUI.historyRequest) return;
    $('x-read-history-list').replaceChildren(...items(result.items).map(entry => node('li', {},
      action(text(entry.title, 'X 帖子'), () => openXRead(entry.id), { class: 'small text-button' }),
      node('p', { class: 'discovery-meta', text: `${date(entry.readAt, true)} · ${entry.completeness === 'partial' ? '部分内容缺失' : '完整性待核对'}${entry.articleId ? ' · 已收入研究库' : ''}` }))));
    $('x-read-history-status').textContent = items(result.items).length ? '打开保存结果不会重新访问 X，也不调用模型。' : '尚无读取记录。';
  } catch (error) { if (state.authenticated && request === xReaderUI.historyRequest) $('x-read-history-status').textContent = message(error); }
}
async function openXRead(id) {
  if (xReaderUI.busy || !state.authenticated) return;
  const request = ++xReaderUI.request;
  setXReaderBusy(true, '正在打开…');
  try {
    const result = await api('/api/discovery/x/reads/' + encodeURIComponent(id));
    if (!state.authenticated || request !== xReaderUI.request) return;
    renderXRead({ ...result, cacheHit: true });
    $('x-read-url').value = result.url;
    $('x-read-mode').value = result.mode;
    $('x-read-feedback').textContent = '正在查看已保存结果，没有重新访问 X。';
    $('x-read-preview').focus();
  } catch (error) { if (state.authenticated && request === xReaderUI.request) $('x-read-feedback').textContent = message(error); }
  finally { if (request === xReaderUI.request) setXReaderBusy(false); }
}
function prepareXRead(url) {
  setDiscoveryChannel('x');
  $('x-read-url').value = url;
  $('x-read-url').focus();
}
function linkOriginal(entry) {
  const edit = node('details', { class:'lead-link-editor' }, node('summary', { text:entry.relatedUrl ? '修改关联' : '关联原文' }));
  const input = node('input', { type:'url', required:true, maxLength:4096, value:entry.relatedUrl || '', placeholder:'https://…', 'aria-label':'工程原文链接' });
  const status = node('p', { class:'form-hint', role:'status' });
  const submit = node('button', { type:'submit', class:'button small', text:'保存关联' });
  const form = node('form', { class:'form-field', onSubmit: async event => {
    event.preventDefault();
    busyButton(submit, true, '正在保存…');
    try {
      await api('/api/discovery/link', { method:'POST', body:{ url:entry.url, relatedUrl:input.value.trim() } });
      if (state.authenticated) { toast('已保存原文关联。'); await loadLeads({reset:true}); }
    } catch (error) { if (state.authenticated) status.textContent = message(error); }
    finally { busyButton(submit, false); }
  } }, input, submit, status);
  edit.append(form);
  return edit;
}
function leadGroup(group) {
  const first = group.mentions[0];
  const original = group.relatedUrl;
  const references = group.mentions.map(entry => node('li', {}, externalLink(entry.title, entry.url),
    node('p', { class:'discovery-meta', text:mentionMeta(entry) }),
    entry.excerpt ? node('p', { class:'discovery-excerpt', text:entry.excerpt }) : null,
    entry.channel === 'x' ? action('读取这条帖子', () => prepareXRead(entry.url), { class: 'small text-button' }) : null,
    entry.kind === 'repository' ? null : linkOriginal(entry)));
  const evidence = original ? externalLink('打开关联原文', original) : node('span', { class:'discovery-meta', text:'待找原文' });
  const archive = group.article ? action('查看研究库资料', () => openDetail(group.article.id), {class:'small'}) :
    original ? action('收录工程原文', () => openImport({url:original}, {fromLead:true}), {class:'small'}) : null;
  const details = node('details', { class:'lead-mentions' }, node('summary', { text:`查看 ${group.mentionCount} 条来源` }),
    node('ul', {}, ...references), group.mentionCount > references.length ? node('p',{class:'form-hint',text:'此处显示前 20 条来源。'}) : null);
  return node('article', { class:'discovery-entry lead-entry' }, node('div', { class:'discovery-entry-main' },
    node('h3', { text:group.article?.title || first.title }),
    node('div', { class:'discovery-actions' }, evidence, archive), details),
    badge(discoveryRanks[group.priority], group.priority >= 2 ? 'success' : 'outline'));
}
async function loadLeads({reset=false}={}) {
  if (reset) discoveryUI.offset = 0;
  const offset = discoveryUI.offset, request = ++discoveryUI.leadRequest;
  $('lead-report').textContent = '正在读取已保存线索…';
  try {
    const result = await api(`/api/discovery/leads?offset=${offset}`);
    if (!state.authenticated || request !== discoveryUI.leadRequest) return;
    const rows = items(result.items);
    $('lead-list').replaceChildren(...rows.map(leadGroup));
    $('lead-report').textContent = rows.length ? `本页 ${count(rows.length)} 组线索。同一原文的讨论归为一组。` : '还没有保存线索。先搜索工程主题，或粘贴一条 X 帖子。';
    $('lead-pages').hidden = !offset && !result.hasMore;
    $('lead-page-label').textContent = `第 ${offset / 24 + 1} 页`;
    $('lead-prev').disabled = !offset;
    $('lead-next').disabled = !result.hasMore;
  } catch (error) { if (state.authenticated && request === discoveryUI.leadRequest) $('lead-report').textContent = message(error); }
}
function wireDiscovery() {
  for (const button of document.querySelectorAll('[data-discovery]'))
    button.addEventListener('click', () => setDiscoveryChannel(button.dataset.discovery));
  $('hn-topic').addEventListener('change', () => useTopic('hn'));
  $('x-topic').addEventListener('change', () => useTopic('x'));
  $('x-author').addEventListener('change', updateXSearch);
  $('x-query').addEventListener('input', updateXSearch);
  $('github-repo').addEventListener('change', showGithubLinks);
  $('github-watch').addEventListener('change', saveGithubWatch);
  $('discovery-hn').addEventListener('submit', searchHn);
  $('discovery-github').addEventListener('submit', event => {
    event.preventDefault();
    const params = new URLSearchParams({ repo:$('github-repo').value, days:$('github-days').value, kind:$('github-kind').value });
    runDiscovery('github', params, $('github-submit'));
  });
  $('x-save').addEventListener('submit', saveXPost);
  $('x-read').addEventListener('submit', event => { event.preventDefault(); void readXPost(); });
  $('x-read-refresh').addEventListener('click', () => readXPost({ refresh: true }));
  $('x-read-import').addEventListener('click', importXRead);
  $('x-read-ack').addEventListener('change', updateXReadImport);
  $('x-read-open').addEventListener('click', () => { if (xReaderUI.current?.articleId) void openDetail(xReaderUI.current.articleId); });
  $('discovery-prev').addEventListener('click', () => changeHnPage(-1));
  $('discovery-next').addEventListener('click', () => changeHnPage(1));
  $('save-discovery-batch').addEventListener('click', event => saveSearchLeads(event.currentTarget));
  $('show-lead-pool').addEventListener('click', () => $('lead-pool').focus());
  $('refresh-leads').addEventListener('click', () => loadLeads());
  $('lead-prev').addEventListener('click', () => { discoveryUI.offset = Math.max(0, discoveryUI.offset - 24); loadLeads(); });
  $('lead-next').addEventListener('click', () => { discoveryUI.offset += 24; loadLeads(); });
}
