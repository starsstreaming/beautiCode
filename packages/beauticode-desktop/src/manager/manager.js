const elements = {
  host: byId('host-label'),
  banner: byId('banner'),
  status: byId('status-message'),
  refresh: byId('refresh-button'),
  search: byId('search-input'),
  filterType: byId('filter-type'),
  filterTag: byId('filter-tag'),
  filterStatus: byId('filter-status'),
  sort: byId('sort-select'),
  selectAll: byId('select-all'),
  selectionCount: byId('selection-count'),
  batchApply: byId('batch-apply'),
  batchFavorite: byId('batch-favorite'),
  batchUnfavorite: byId('batch-unfavorite'),
  batchTag: byId('batch-tag'),
  batchRename: byId('batch-rename'),
  batchDelete: byId('batch-delete'),
  batchPanel: byId('batch-panel'),
  batchPanelTitle: byId('batch-panel-title'),
  batchForm: byId('batch-form'),
  batchName: byId('batch-name-input'),
  batchTags: byId('batch-tags-input'),
  batchCancel: byId('batch-cancel'),
  list: byId('theme-list'),
  emptyState: byId('empty-state'),
  resultSummary: byId('result-summary'),
  detail: byId('detail-panel'),
  storageTotal: byId('storage-total'),
  storageBytes: byId('storage-bytes'),
  storageTypes: byId('storage-types'),
  storageMissing: byId('storage-missing'),
  storageImageBytes: byId('storage-image-bytes'),
  storageVideoBytes: byId('storage-video-bytes'),
  barImage: byId('bar-image'),
  barVideo: byId('bar-video'),
  storageTags: byId('storage-tags'),
  storageLargest: byId('storage-largest'),
  confirmDialog: byId('confirm-dialog'),
  confirmTitle: byId('confirm-title'),
  confirmMessage: byId('confirm-message'),
  confirmNote: byId('confirm-note'),
  confirmCancel: byId('confirm-cancel'),
  confirmOk: byId('confirm-ok'),
};

const state = {
  host: '',
  revision: '',
  themes: [],
  selected: new Set(),
  activeId: null,
  batchMode: '',
  previews: new Map(),
  previewSequence: 0,
  requestSequence: 0,
  loading: false,
  confirmResolver: null,
};

const REARS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']);
const CARD_COLUMNS = () => getComputedStyle(elements.list).gridTemplateColumns.split(' ').length;

function byId(id) {
  return document.getElementById(id);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '未知';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = value / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount.toFixed(amount >= 10 ? 0 : 1)} ${units[index]}`;
}

function formatTime(value) {
  if (!value) return '从未';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function parseTags(raw) {
  return [...new Set(String(raw || '').split(/[,，\s]+/).map(tag => tag.trim()).filter(Boolean))];
}

function normalizedThemes(data) {
  if (!data || !Array.isArray(data.themes)) throw new Error('主题库响应缺少 themes 列表');
  return data.themes.map(theme => ({
    ...theme,
    name: String(theme.name ?? ''),
    type: theme.type === 'video' ? 'video' : 'image',
    effects: Boolean(theme.effects),
    favorite: Boolean(theme.favorite),
    tags: Array.isArray(theme.tags) ? theme.tags.map(String) : [],
    bytes: Number.isFinite(Number(theme.bytes)) ? Math.max(0, Number(theme.bytes)) : 0,
    missing: Boolean(theme.missing),
    current: Boolean(theme.current),
    builtin: Boolean(theme.builtin),
    preview: typeof theme.preview === 'string' && theme.preview ? theme.preview : null,
  }));
}

function setBusy(busy, message) {
  state.loading = busy;
  elements.refresh.disabled = busy;
  syncSelectionControls([...elements.list.querySelectorAll('.theme-card')]);
  if (message) {
    elements.status.textContent = message;
    elements.status.classList.remove('error');
  }
}

function setStatus(message, isError = false) {
  elements.status.textContent = message;
  elements.status.classList.toggle('error', isError);
}

function setBanner(message, kind = 'info') {
  if (!message) {
    elements.banner.hidden = true;
    elements.banner.classList.remove('error', 'success');
    elements.banner.textContent = '';
    return;
  }
  elements.banner.hidden = false;
  elements.banner.className = `banner ${kind}`;
  elements.banner.textContent = message;
}

async function loadLibrary(options = {}) {
  const sequence = ++state.requestSequence;
  setBusy(true, options.silent ? '' : '正在读取主题库…');
  if (!options.silent) setBanner('');
  try {
    const response = await fetch('./library', { headers: { Accept: 'application/json' }, cache: 'no-store' });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok || !payload) {
      throw new Error(payload?.error || `读取主题库失败（HTTP ${response.status}）`);
    }
    if (sequence !== state.requestSequence) return;
    state.host = String(payload.host || '');
    state.revision = String(payload.revision || '');
    state.themes = normalizedThemes(payload);
    elements.host.textContent = state.host ? `宿主：${state.host}` : '宿主未指定';
    const validIds = new Set(state.themes.map(theme => theme.id));
    state.selected = new Set([...state.selected].filter(id => validIds.has(id)));
    if (state.activeId && !validIds.has(state.activeId)) state.activeId = null;
    prunePreviews();
    render();
    if (state.themes.some(theme => theme.missing)) {
      setBanner('检测到缺失媒体主题。请选择该主题查看重新定位命令，或使用诊断 Doctor 进一步排查。');
    }
    setStatus(options.silent ? '' : `已加载 ${state.themes.length} 个主题`);
  } catch (error) {
    if (sequence !== state.requestSequence) return;
    setBanner(`加载失败：${error.message}`, 'error');
    setStatus('无法读取主题库，请检查本地服务后重试。', true);
  } finally {
    if (sequence === state.requestSequence) setBusy(false);
  }
}

async function changeLibrary(action, ids, patch, options = {}) {
  if (state.loading) return false;
  setBusy(true, options.status || '正在提交修改…');
  try {
    const response = await fetch('./change', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        revision: state.revision,
        action,
        ids: [...ids],
        ...(patch ? { patch } : {}),
      }),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok || !payload) {
      throw new Error(payload?.error || `操作失败（HTTP ${response.status}）`);
    }
    state.host = String(payload.host || state.host);
    state.revision = String(payload.revision || '');
    state.themes = normalizedThemes(payload);
    elements.host.textContent = state.host ? `宿主：${state.host}` : '宿主未指定';
    const validIds = new Set(state.themes.map(theme => theme.id));
    state.selected = new Set([...state.selected].filter(id => validIds.has(id)));
    if (state.activeId && !validIds.has(state.activeId)) state.activeId = null;
    prunePreviews();
    render();
    setBanner(options.success || '', options.success ? 'success' : '');
    setStatus(options.statusDone || '操作完成');
    return true;
  } catch (error) {
    setBanner(`操作失败：${error.message}`, 'error');
    setStatus('修改未提交，请刷新后重试。', true);
    return false;
  } finally {
    setBusy(false);
  }
}

function allTags() {
  return [...new Set(state.themes.flatMap(theme => theme.tags))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function visibleThemes() {
  const query = elements.search.value.trim().toLowerCase();
  const type = elements.filterType.value;
  const tag = elements.filterTag.value;
  const status = elements.filterStatus.value;
  const savedStamp = value => {
    const stamp = Date.parse(value);
    return Number.isFinite(stamp) ? stamp : 0;
  };
  const matches = state.themes.filter(theme => {
    if (type !== 'all' && theme.type !== type) return false;
    if (tag && !theme.tags.includes(tag)) return false;
    if (status === 'favorite' && !theme.favorite) return false;
    if (status === 'current' && !theme.current) return false;
    if (status === 'missing' && !theme.missing) return false;
    if (status === 'recent' && !theme.lastUsedAt) return false;
    if (query) {
      const haystack = [theme.name, ...theme.tags, state.host].join(' ').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  const sort = elements.sort.value;
  return matches.sort((a, b) => {
    switch (sort) {
      case 'saved-asc': return savedStamp(a.savedAt) - savedStamp(b.savedAt) || a.name.localeCompare(b.name, 'zh-CN');
      case 'used-desc': return savedStamp(b.lastUsedAt) - savedStamp(a.lastUsedAt) || savedStamp(b.savedAt) - savedStamp(a.savedAt);
      case 'name-asc': return a.name.localeCompare(b.name, 'zh-CN');
      case 'name-desc': return b.name.localeCompare(a.name, 'zh-CN');
      case 'bytes-desc': return b.bytes - a.bytes || a.name.localeCompare(b.name, 'zh-CN');
      case 'bytes-asc': return a.bytes - b.bytes || a.name.localeCompare(b.name, 'zh-CN');
      default: return savedStamp(b.savedAt) - savedStamp(a.savedAt) || a.name.localeCompare(b.name, 'zh-CN');
    }
  });
}

function renderTagFilter() {
  const current = elements.filterTag.value;
  const tags = allTags();
  elements.filterTag.replaceChildren(new Option('全部标签', ''));
  for (const tag of tags) elements.filterTag.append(new Option(tag, tag));
  elements.filterTag.value = tags.includes(current) ? current : '';
}

function render() {
  stopPreviews('card');
  renderTagFilter();
  const themes = visibleThemes();
  elements.resultSummary.textContent = `显示 ${themes.length} / ${state.themes.length} 个主题`;
  elements.list.replaceChildren(...themes.map(createCard));
  const cards = [...elements.list.querySelectorAll('.theme-card')];
  for (const card of cards) {
    const checkbox = card.querySelector('.card-select');
    checkbox.checked = state.selected.has(card.dataset.id);
    card.classList.toggle('selected', checkbox.checked);
  }
  elements.emptyState.hidden = cards.length > 0;
  elements.emptyState.textContent = state.themes.length === 0
    ? '主题库为空，可在客户端导入图片或视频背景后刷新。'
    : '没有符合当前筛选条件的主题，请调整搜索或筛选条件。';
  syncSelectionControls(cards);
  renderStorage();
  renderDetail();
}

function createCard(theme) {
  const card = document.createElement('article');
  card.className = 'theme-card';
  if (state.selected.has(theme.id)) card.classList.add('selected');
  if (theme.current) card.classList.add('current');
  if (theme.missing) card.classList.add('missing');
  card.dataset.id = theme.id;
  card.setAttribute('role', 'listitem');

  const preview = document.createElement('div');
  preview.className = 'card-preview';
  const badges = [
    theme.current ? '<span class="badge current">当前启用</span>' : '',
    theme.favorite ? '<span class="badge favorite">收藏</span>' : '',
    theme.missing ? '<span class="badge missing">缺失媒体</span>' : '',
    `<span class="badge">${theme.type === 'video' ? '视频' : '图片'}</span>`,
    theme.effects ? '<span class="badge">特效</span>' : '',
  ].filter(Boolean).join('');
  preview.innerHTML = `<div class="card-badges">${badges}</div>`;
  preview.append(buildPreviewMedia(theme, 'card'));
  card.append(preview);

  const head = document.createElement('div');
  head.className = 'card-head';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'card-select';
  checkbox.disabled = theme.builtin;
  checkbox.setAttribute('aria-label', `选择主题 ${theme.name}`);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) state.selected.add(theme.id);
    else state.selected.delete(theme.id);
    card.classList.toggle('selected', checkbox.checked);
    syncSelectionControls([...elements.list.querySelectorAll('.theme-card')]);
  });
  const title = document.createElement('button');
  title.type = 'button';
  title.className = 'card-title';
  title.textContent = theme.name || '未命名主题';
  title.addEventListener('click', () => selectDetail(theme.id));
  head.append(checkbox, title);
  card.append(head);

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  for (const label of [theme.local ? '本地引用' : formatBytes(theme.bytes),
    '保存 ' + formatTime(theme.savedAt), '最近使用 ' + formatTime(theme.lastUsedAt)]) {
    const part = document.createElement('span');
    part.textContent = label;
    meta.append(part);
  }
  card.append(meta);

  if (theme.tags.length) {
    const tags = document.createElement('div');
    tags.className = 'card-tags';
    for (const tag of theme.tags) {
      const chip = document.createElement('span');
      chip.className = 'tag';
      chip.textContent = tag;
      tags.append(chip);
    }
    card.append(tags);
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const favorite = document.createElement('button');
  favorite.type = 'button';
  favorite.className = 'button button-small';
  favorite.textContent = theme.favorite ? '取消收藏' : '收藏';
  favorite.addEventListener('click', () => changeLibrary('edit', [theme.id], { favorite: !theme.favorite }, {
    success: theme.favorite ? '已取消收藏' : '已加入收藏',
  }));
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'button button-small';
  apply.textContent = '启用';
  apply.disabled = theme.missing;
  favorite.disabled = theme.builtin;
  apply.addEventListener('click', () => applyThemes([theme.id]));
  actions.append(favorite, apply);
  if (theme.missing) {
    const repair = document.createElement('button');
    repair.type = 'button';
    repair.className = 'button button-small';
    repair.textContent = '修复媒体';
    repair.addEventListener('click', () => {
      selectDetail(theme.id);
      elements.detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      elements.detail.querySelector('#relink-file')?.focus();
    });
    actions.append(repair);
  }
  card.append(actions);
  return card;
}

function previewMark(theme, scope) {
  const sequence = ++state.previewSequence;
  const mark = { id: theme.id, scope, sequence };
  state.previews.set(`${scope}:${theme.id}`, mark);
  return mark;
}

function prunePreviews() {
  const valid = new Set(state.themes.filter(theme => theme.preview).map(theme => theme.id));
  for (const [key, mark] of state.previews) {
    if (!valid.has(mark.id)) state.previews.delete(key);
  }
}

// Bound simultaneous decoders. Visible cards keep a small bitmap, never a
// running video decoder. The detail pane owns the only playable element.
const queue = new Set();
let decoding = 0;
function pump() {
  while (decoding < 2 && queue.size) {
    const [target] = queue;
    queue.delete(target);
    decoding++;
    thumbnail(target).finally(() => { decoding--; pump(); });
  }
}
async function thumbnail(target) {
  const aborter = new AbortController();
  target.aborter = aborter;
  const video = target.dataset.kind === 'video';
  const media = document.createElement(video ? 'video' : 'img');
  const timer = setTimeout(() => aborter.abort(), 15000);
  try {
    await new Promise((resolve, reject) => {
      aborter.signal.addEventListener('abort', reject, { once: true });
      media.onerror = reject;
      if (video) {
        media.muted = true;
        media.preload = 'auto';
        media.onloadeddata = resolve;
      } else media.onload = resolve;
      media.src = target.dataset.url;
    });
    if (target.aborter !== aborter || !target.isConnected) return;
    const width = video ? media.videoWidth : media.naturalWidth;
    const height = video ? media.videoHeight : media.naturalHeight;
    target.width = 520;
    target.height = 250;
    const ratio = Math.max(target.width / width, target.height / height);
    target.getContext('2d').drawImage(media, (520 - width * ratio) / 2, (250 - height * ratio) / 2,
      width * ratio, height * ratio);
    target.dataset.ready = 'true';
  } catch {
    if (target.aborter === aborter && target.isConnected) {
      visibility.unobserve(target);
      target.replaceWith(fallbackNode('预览加载失败'));
    }
  } finally {
    clearTimeout(timer);
    media.onerror = media.onload = media.onloadeddata = null;
    media.removeAttribute('src');
    if (video) media.load();
  }
}
function release(target) {
  queue.delete(target);
  const aborter = target.aborter;
  target.aborter = null;
  aborter?.abort();
  target.removeAttribute('src');
  if (target.tagName === 'VIDEO') { target.pause(); target.load(); }
  if (target.tagName === 'CANVAS') {
    target.width = target.height = 0;
    delete target.dataset.ready;
  }
}
const visibility = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!target.isConnected) continue;
    if (isIntersecting) {
      if (target.tagName === 'CANVAS') { queue.add(target); pump(); }
      else if (!target.hasAttribute('src')) target.src = target.dataset.url;
    } else release(target);
  }
}, { rootMargin: '100px' });

function buildPreviewMedia(theme, scope) {
  if (theme.missing || !theme.preview) {
    const fallback = document.createElement('div');
    fallback.className = 'preview-fallback';
    fallback.textContent = theme.missing ? '媒体缺失，请重新定位文件' : '预览暂不可用';
    return fallback;
  }
  const mark = previewMark(theme, scope);
  if (scope === 'card') {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', theme.name + ' 预览');
    Object.assign(canvas.dataset, { previewFor: theme.id, previewScope: scope, url: theme.preview, kind: theme.type });
    visibility.observe(canvas);
    return canvas;
  }
  const media = document.createElement(theme.type === 'video' ? 'video' : 'img');
  media.dataset.previewFor = theme.id;
  media.dataset.previewScope = scope;
  if (media.tagName === 'IMG') {
    media.alt = `${theme.name} 预览`;
    media.loading = 'lazy';
    media.decoding = 'async';
    media.addEventListener('error', () => {
      if (state.previews.get(`${scope}:${theme.id}`) !== mark) return;
      media.replaceWith(fallbackNode('预览加载失败'));
    });
  } else {
    media.muted = true;
    media.loop = true;
    media.playsInline = true;
    media.preload = 'metadata';
    media.setAttribute('aria-label', `${theme.name} 视频预览`);
    if (Number.isFinite(Number(theme.videoPositionSec)) && Number(theme.videoPositionSec) > 0) {
      media.addEventListener('loadedmetadata', () => {
        if (state.previews.get(`${scope}:${theme.id}`) === mark) {
          media.currentTime = Math.min(Number(theme.videoPositionSec), media.duration || Number(theme.videoPositionSec));
        }
      }, { once: true });
    }
    media.addEventListener('error', () => {
      if (state.previews.get(`${scope}:${theme.id}`) !== mark) return;
      media.replaceWith(fallbackNode('视频预览加载失败'));
    });
  }
  media.dataset.url = theme.preview;
  visibility.observe(media);
  return media;
}

function fallbackNode(text) {
  const node = document.createElement('div');
  node.className = 'preview-fallback';
  node.textContent = text;
  return node;
}

function stopPreviews(scope) {
  const selector = scope ? `[data-preview-scope="${scope}"]` : '[data-preview-scope]';
  for (const media of document.querySelectorAll(selector)) {
    visibility.unobserve(media);
    release(media);
  }
  for (const [key, mark] of state.previews) {
    if (!scope || mark.scope === scope) state.previews.delete(key);
  }
}

function syncSelectionControls(cards) {
  const visibleIds = cards.filter(card => !card.querySelector('.card-select').disabled).map(card => card.dataset.id);
  const selectedVisible = visibleIds.filter(id => state.selected.has(id));
  elements.selectAll.checked = visibleIds.length > 0 && selectedVisible.length === visibleIds.length;
  elements.selectAll.indeterminate = selectedVisible.length > 0 && selectedVisible.length < visibleIds.length;
  const count = state.selected.size;
  elements.selectionCount.textContent = count ? `已选择 ${count} 个主题` : '未选择主题';
  for (const button of [elements.batchApply, elements.batchFavorite, elements.batchUnfavorite, elements.batchTag, elements.batchRename, elements.batchDelete]) {
    button.disabled = count === 0 || state.loading;
  }
  elements.batchApply.disabled ||= count !== 1 || state.themes.some(t => state.selected.has(t.id) && t.missing);
}

function renderStorage() {
  const total = state.themes.length;
  const totalBytes = state.themes.reduce((sum, theme) => sum + theme.bytes, 0);
  const imageBytes = state.themes.filter(theme => theme.type === 'image').reduce((sum, theme) => sum + theme.bytes, 0);
  const videoBytes = state.themes.filter(theme => theme.type === 'video').reduce((sum, theme) => sum + theme.bytes, 0);
  const missing = state.themes.filter(theme => theme.missing).length;
  elements.storageTotal.textContent = String(total);
  elements.storageBytes.textContent = formatBytes(totalBytes);
  elements.storageTypes.textContent = `${total - state.themes.filter(theme => theme.type === 'video').length} / ${state.themes.filter(theme => theme.type === 'video').length}`;
  elements.storageMissing.textContent = String(missing);
  elements.storageImageBytes.textContent = formatBytes(imageBytes);
  elements.storageVideoBytes.textContent = formatBytes(videoBytes);
  const max = Math.max(totalBytes, 1);
  elements.barImage.value = Math.round(imageBytes / max * 100);
  elements.barVideo.value = Math.round(videoBytes / max * 100);

  const tagMap = new Map();
  for (const theme of state.themes) {
    for (const tag of theme.tags) {
      const entry = tagMap.get(tag) || { count: 0, bytes: 0 };
      entry.count += 1;
      entry.bytes += theme.bytes;
      tagMap.set(tag, entry);
    }
  }
  elements.storageTags.replaceChildren(...[...tagMap.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, 12)
    .map(([tag, entry]) => {
      const item = document.createElement('li');
      item.textContent = `${tag}：${entry.count} 个，${formatBytes(entry.bytes)}`;
      return item;
    }));
  if (!elements.storageTags.children.length) {
    const item = document.createElement('li');
    item.textContent = '暂无标签';
    elements.storageTags.append(item);
  }

  elements.storageLargest.replaceChildren(...[...state.themes]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 6)
    .map(theme => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'card-title';
      button.textContent = `${theme.name || '未命名主题'} · ${formatBytes(theme.bytes)}`;
      button.addEventListener('click', () => selectDetail(theme.id));
      item.append(button);
      return item;
    }));
  if (!elements.storageLargest.children.length) {
    const item = document.createElement('li');
    item.textContent = '暂无主题';
    elements.storageLargest.append(item);
  }
}

function selectDetail(id) {
  state.activeId = id;
  for (const card of elements.list.querySelectorAll('.theme-card')) {
    card.classList.toggle('selected', state.selected.has(card.dataset.id));
  }
  renderDetail();
}

function renderDetail() {
  stopPreviews('detail');
  const theme = state.themes.find(item => item.id === state.activeId);
  if (!theme) {
    elements.detail.innerHTML = '<h2 id="detail-title">主题详情</h2><p class="muted">选择一个主题以预览或编辑。</p>';
    return;
  }
  elements.detail.replaceChildren();
  const heading = document.createElement('h2');
  heading.id = 'detail-title';
  heading.textContent = theme.name || '未命名主题';
  elements.detail.append(heading);

  const preview = document.createElement('div');
  preview.className = 'detail-preview';
  preview.append(buildPreviewMedia(theme, 'detail'));
  elements.detail.append(preview);

  const fields = document.createElement('div');
  fields.className = 'detail-fields';
  fields.innerHTML = `
    <div class="field"><label for="detail-name">名称</label><input id="detail-name" type="text" value="${escapeHtml(theme.name)}"></div>
    <div class="field"><label for="detail-tags">标签（逗号或空格分隔）</label><input id="detail-tags" type="text" value="${escapeHtml(theme.tags.join(', '))}"></div>
    <label class="select-all"><input id="detail-favorite" type="checkbox" ${theme.favorite ? 'checked' : ''}><span>收藏此主题</span></label>
  `;
  elements.detail.append(fields);

  const info = document.createElement('ul');
  info.className = 'detail-list';
  info.innerHTML = `
    <li>标识：${escapeHtml(theme.id)}</li>
    <li>类型：${theme.type === 'video' ? '视频' : '图片'}${theme.effects ? ' · 含特效' : ''}</li>
    <li>来源：${theme.builtin ? '内置' : '用户主题'}${theme.current ? ' · 当前启用' : ''}</li>
    <li>大小：${formatBytes(theme.bytes)}</li>
    <li>保存时间：${formatTime(theme.savedAt)}</li>
    <li>最近使用：${formatTime(theme.lastUsedAt)}</li>
    ${theme.type === 'video' && theme.videoPositionSec != null ? `<li>播放位置：${escapeHtml(theme.videoPositionSec)} 秒</li>` : ''}
  `;
  elements.detail.append(info);

  const actions = document.createElement('div');
  actions.className = 'detail-actions';
  const save = button('保存信息', () => editDetail(theme));
  save.className = 'button button-primary';
  const apply = button('启用主题', () => applyThemes([theme.id]));
  const remove = button('删除主题', () => deleteThemes([theme.id]));
  remove.className = 'button button-danger';
  save.disabled = remove.disabled = theme.builtin;
  for (const input of fields.querySelectorAll('input')) input.disabled = theme.builtin;
  apply.disabled = theme.missing;
  actions.append(save, apply, remove);
  if (theme.type === 'video') {
    const previewButton = button('播放预览', () => toggleDetailVideo(theme), 'detail-preview-toggle');
    actions.append(previewButton);
  }
  elements.detail.append(actions);

  if (theme.missing && theme.local && /^[-a-zA-Z0-9_]+$/.test(theme.id)) {
    const command = `beauticode-desktop themes relink --host ${state.host} --id ${theme.id} --file PATH`;
    const box = document.createElement('div');
    box.className = 'relink-box';
    box.innerHTML = `
      <strong>媒体文件缺失</strong>
      <p>先预览重新定位，确认无误后追加 <code>--confirm</code>。下方填写本地文件路径可自动填入命令。</p>
      <label for="relink-file">本地媒体路径</label>
      <input id="relink-file" type="text" placeholder="例如：D:\\Media\\wallpaper.png">
      <code id="relink-command">${escapeHtml(command)}</code>
      <div class="relink-actions">
        <button id="relink-copy" class="button button-small" type="button">复制预览命令</button>
        <button id="relink-confirm-copy" class="button button-small" type="button">复制确认命令</button>
      </div>
    `;
    elements.detail.append(box);
    const fileInput = byId('relink-file');
    const commandNode = byId('relink-command');
    const updateCommand = confirmed => {
      const file = fileInput.value.trim();
      const suffix = confirmed ? ' --confirm' : '';
      const pathArg = file && !/["`$%\r\n!]/.test(file) ? ` "${file}"` : ' PATH';
      const text = `beauticode-desktop themes relink --host ${state.host} --id ${theme.id} --file${pathArg}${suffix}`;
      commandNode.textContent = text;
      return text;
    };
    fileInput.addEventListener('input', () => updateCommand(false));
    byId('relink-copy').addEventListener('click', () => copyCommand(updateCommand(false)));
    byId('relink-confirm-copy').addEventListener('click', () => copyCommand(updateCommand(true)));
  }
}

function button(label, handler, id) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'button button-small';
  node.textContent = label;
  if (id) node.id = id;
  node.addEventListener('click', handler);
  return node;
}

function toggleDetailVideo(theme) {
  const media = elements.detail.querySelector('video[data-preview-scope="detail"]');
  const toggle = byId('detail-preview-toggle');
  if (!media || !toggle) return;
  if (media.paused) {
    media.play().then(() => { toggle.textContent = '暂停预览'; }).catch(() => {
      setStatus('视频预览无法播放，请检查媒体文件或使用 Doctor 排查。', true);
    });
  } else {
    media.pause();
    toggle.textContent = '播放预览';
  }
}

async function copyCommand(text) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus('命令已复制到剪贴板');
  } catch {
    setStatus('无法访问剪贴板，请手动复制命令文本。', true);
  }
}

function editDetail(theme) {
  const name = byId('detail-name').value.trim();
  const tags = parseTags(byId('detail-tags').value);
  const favorite = byId('detail-favorite').checked;
  if (!name) {
    setStatus('主题名称不能为空。', true);
    byId('detail-name').focus();
    return;
  }
  changeLibrary('edit', [theme.id], { name, tags, favorite }, { success: '主题信息已保存' });
}

function confirmAction(title, message, note, okLabel) {
  return new Promise(resolve => {
    state.confirmResolver = resolve;
    elements.confirmTitle.textContent = title;
    elements.confirmMessage.textContent = message;
    elements.confirmNote.textContent = note;
    elements.confirmOk.textContent = okLabel;
    elements.confirmDialog.showModal();
    elements.confirmCancel.focus();
  });
}

function finishConfirm(result) {
  if (!state.confirmResolver) return;
  const resolve = state.confirmResolver;
  state.confirmResolver = null;
  if (elements.confirmDialog.open) elements.confirmDialog.close();
  resolve(result);
}

async function applyThemes(ids) {
  const ok = await changeLibrary('apply', ids, undefined, {
    status: '正在启用主题…',
    statusDone: '主题已设为当前启用，请重新打开客户端以生效',
    success: '已更新启用主题。请重新打开客户端以应用新的背景。',
  });
  if (ok) {
    for (const id of ids) {
      const theme = state.themes.find(item => item.id === id);
      if (theme) selectDetail(id);
    }
  }
}

async function deleteThemes(ids) {
  const ok = await confirmAction(
    '确认删除主题',
    `即将删除 ${ids.length} 个主题记录。`,
    '将保留可恢复的备份和原始媒体。当前背景仍会显示，删除后无法从列表再次选择。',
    '删除',
  );
  if (!ok) return;
  await changeLibrary('delete', ids, undefined, {
    status: '正在删除主题…',
    success: '主题已删除，已自动生成可恢复备份。',
  });
}

function openBatchPanel(mode) {
  state.batchMode = mode;
  elements.batchPanel.open = true;
  elements.batchPanelTitle.textContent = mode === 'tag' ? '批量编辑标签' : '批量重命名';
  elements.batchName.value = '';
  elements.batchTags.value = '';
  elements.batchName.parentElement.hidden = mode !== 'rename';
  elements.batchTags.parentElement.hidden = mode !== 'tag';
  (mode === 'rename' ? elements.batchName : elements.batchTags).focus();
}

function closeBatchPanel() {
  state.batchMode = '';
  elements.batchPanel.open = false;
  elements.batchName.value = '';
  elements.batchTags.value = '';
}

async function handleBatchSubmit(event) {
  event.preventDefault();
  const ids = [...state.selected];
  if (!ids.length || !state.batchMode) return;
  if (state.batchMode === 'rename') {
    const prefix = elements.batchName.value.trim();
    if (!prefix) {
      setStatus('请输入名称前缀。', true);
      elements.batchName.focus();
      return;
    }
    if (!await confirmAction('批量重命名', `为 ${ids.length} 个主题按选择顺序编号。`,
      '将保留一份操作前的备份。', '继续')) return;
    const names = ids.map((_, i) => prefix + ' ' + String(i + 1).padStart(2, '0'));
    if (!await changeLibrary('edit', ids, { names }, { success: '批量重命名已完成' })) return;
  } else if (state.batchMode === 'tag') {
    const tags = parseTags(elements.batchTags.value);
    const ok = await confirmAction(
      '批量编辑标签',
      `将为 ${ids.length} 个主题设置标签${tags.length ? `：${tags.join('、')}` : '（清空标签）'}。`,
      '此操作会覆盖所选主题原有标签，并自动生成可恢复备份。',
      '继续',
    );
    if (!ok) return;
    if (!await changeLibrary('edit', ids, { tags }, { success: '批量标签已更新' })) return;
  }
  closeBatchPanel();
}

function focusCard(direction, current) {
  const cards = [...elements.list.querySelectorAll('.theme-card')];
  if (!cards.length) return;
  const index = cards.indexOf(current);
  const columns = Math.max(1, CARD_COLUMNS());
  let next = index;
  if (direction === 'Home') next = 0;
  else if (direction === 'End') next = cards.length - 1;
  else if (direction === 'ArrowRight') next = Math.min(cards.length - 1, index + 1);
  else if (direction === 'ArrowLeft') next = Math.max(0, index - 1);
  else if (direction === 'ArrowDown') next = Math.min(cards.length - 1, index + columns);
  else if (direction === 'ArrowUp') next = Math.max(0, index - columns);
  const target = cards[next];
  if (target) {
    const focusable = target.querySelector('.card-title');
    focusable?.focus();
    selectDetail(target.dataset.id);
  }
}

elements.refresh.addEventListener('click', () => loadLibrary());
elements.search.addEventListener('input', render);
for (const control of [elements.filterType, elements.filterTag, elements.filterStatus, elements.sort]) {
  control.addEventListener('change', render);
}
elements.selectAll.addEventListener('change', () => {
  const visibleIds = [...elements.list.querySelectorAll('.theme-card')].filter(card => !card.querySelector('.card-select').disabled).map(card => card.dataset.id);
  if (elements.selectAll.checked) for (const id of visibleIds) state.selected.add(id);
  else for (const id of visibleIds) state.selected.delete(id);
  render();
});
elements.batchApply.addEventListener('click', () => applyThemes([...state.selected]));
elements.batchFavorite.addEventListener('click', () => changeLibrary('edit', [...state.selected], { favorite: true }, { success: '已批量加入收藏' }));
elements.batchUnfavorite.addEventListener('click', () => changeLibrary('edit', [...state.selected], { favorite: false }, { success: '已批量取消收藏' }));
elements.batchTag.addEventListener('click', () => openBatchPanel('tag'));
elements.batchRename.addEventListener('click', () => openBatchPanel('rename'));
elements.batchDelete.addEventListener('click', () => deleteThemes([...state.selected]));
elements.batchForm.addEventListener('submit', handleBatchSubmit);
elements.batchCancel.addEventListener('click', closeBatchPanel);
elements.confirmCancel.addEventListener('click', () => finishConfirm(false));
elements.confirmOk.addEventListener('click', () => finishConfirm(true));
elements.confirmDialog.addEventListener('cancel', event => {
  event.preventDefault();
  finishConfirm(false);
});
elements.list.addEventListener('keydown', event => {
  if (!REARS.has(event.key)) return;
  const card = event.target.closest('.theme-card');
  if (!card) return;
  event.preventDefault();
  focusCard(event.key, card);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && elements.batchPanel.open && !elements.confirmDialog.open) {
    closeBatchPanel();
  }
});

loadLibrary();
