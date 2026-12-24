import { byId, parseTags } from './manager-format.js';
import { stopPreviews } from './manager-preview.js';
import { createCard, renderStorage } from './manager-list.js';
import { clearDetailDrafts, reconcileDetailDrafts, renderDetail } from './manager-detail.js';
import { createControlCenter, hostFromHash, VALID_HOSTS } from './control-center.js';

const elements = Object.fromEntries([
  ['host', 'host-label'], ['banner', 'banner'], ['status', 'status-message'], ['refresh', 'refresh-button'],
  ['search', 'search-input'], ['filterType', 'filter-type'], ['filterTag', 'filter-tag'],
  ['filterStatus', 'filter-status'], ['sort', 'sort-select'], ['selectAll', 'select-all'],
  ['selectionCount', 'selection-count'], ['batchApply', 'batch-apply'], ['batchFavorite', 'batch-favorite'],
  ['batchUnfavorite', 'batch-unfavorite'], ['batchTag', 'batch-tag'], ['batchRename', 'batch-rename'],
  ['batchDelete', 'batch-delete'], ['batchPanel', 'batch-panel'], ['batchPanelTitle', 'batch-panel-title'],
  ['batchForm', 'batch-form'], ['batchSave', 'batch-save'], ['batchName', 'batch-name-input'],
  ['batchTags', 'batch-tags-input'], ['batchCancel', 'batch-cancel'], ['list', 'theme-list'],
  ['emptyState', 'empty-state'], ['resultSummary', 'result-summary'], ['confirmDialog', 'confirm-dialog'],
  ['confirmTitle', 'confirm-title'], ['confirmMessage', 'confirm-message'], ['confirmNote', 'confirm-note'],
  ['confirmCancel', 'confirm-cancel'], ['confirmOk', 'confirm-ok'],
].map(([key, id]) => [key, byId(id)]));

const state = {
  host: '', requestedHost: hostFromHash(), multiHost: false, customRoot: true,
  revision: '', themes: [], selected: new Set(), activeId: null,
  batchMode: '', pendingBatch: null, requestSequence: 0,
  loading: false, refreshRequired: false, confirmResolver: null,
};

const NAVIGATION_KEYS = new Set(['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End']);
const CARD_COLUMNS = () => getComputedStyle(elements.list).gridTemplateColumns.split(' ').length;

function normalizedThemes(data) {
  if (!data || !Array.isArray(data.themes)) throw new Error('主题库响应缺少 themes 列表');
  return data.themes.map(theme => ({
    ...theme,
    name: String(theme.name ?? ''),
    type: ['video', 'scene'].includes(theme.type) ? theme.type : 'image',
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
    elements.banner.classList.remove('error', 'success', 'warning');
    elements.banner.textContent = '';
    return;
  }
  elements.banner.hidden = false;
  elements.banner.className = `banner ${kind}`;
  elements.banner.textContent = message;
}

function showLibrary(payload) {
  const themes = normalizedThemes(payload);
  const validIds = new Set(themes.map(theme => theme.id));
  const nextHost = String(payload.host || '');
  if (state.host !== nextHost || (state.pendingBatch && !state.pendingBatch.every(id => validIds.has(id)))) {
    closeBatchPanel();
  } else if (state.pendingBatch) {
    state.selected = new Set(state.pendingBatch);
  }
  state.host = nextHost;
  state.multiHost = Boolean(payload.multiHost);
  state.customRoot = payload.customRoot !== false;
  state.revision = String(payload.revision || '');
  state.themes = themes;
  state.selected = new Set([...state.selected].filter(id => validIds.has(id)));
  state.pendingBatch = null;
  reconcileDetailDrafts(state.host, themes);
  if (state.activeId && !validIds.has(state.activeId)) state.activeId = null;
  elements.host.textContent = state.host ? `宿主：${state.host}` : '宿主未指定';
  state.refreshRequired = false;
  controlCenter.syncActiveHost(state.host, state.multiHost);
  render();
  showDetail();
}

async function loadLibrary(options = {}) {
  const sequence = ++state.requestSequence;
  setBusy(true, options.silent ? '' : '正在读取主题库…');
  if (!options.silent) setBanner('');
  try {
    const queryHost = options.host ?? state.requestedHost;
    const url = queryHost ? `./library?host=${encodeURIComponent(queryHost)}` : './library';
    const response = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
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
    showLibrary(payload);
    const corruptCount = Number.isInteger(payload.corruptCount) && payload.corruptCount > 0 ? payload.corruptCount : 0;
    const hasMissing = state.themes.some(theme => theme.missing);
    if (corruptCount && hasMissing) {
      setBanner(`已隔离 ${corruptCount} 个损坏的主题配置（未自动修改，暂不认定当前主题归属）；另有缺失媒体主题，请选择该主题查看修复建议或使用诊断 Doctor。`);
    } else if (corruptCount) {
      setBanner(`有 ${corruptCount} 个主题配置损坏，已保留原文件。可查看其余主题，写入前请先备份并修复损坏项。`);
    } else if (hasMissing) {
      setBanner('检测到缺失媒体主题。请选择该主题查看修复建议，或使用诊断 Doctor 进一步排查。');
    }
    setStatus(options.silent ? '' : `已加载 ${state.themes.length} 个主题${corruptCount ? `（已隔离 ${corruptCount} 个损坏配置）` : ''}`);
  } catch (error) {
    if (sequence !== state.requestSequence) return;
    setBanner(`加载失败：${error.message}`, 'error');
    setStatus('无法读取主题库，请检查本地服务后重试。', true);
  } finally {
    if (sequence === state.requestSequence) setBusy(false);
  }
}

function requireRefresh(message, keepBatchDraft = false) {
  state.refreshRequired = true;
  setBanner(message, 'error');
  setStatus(message, true);
  if (keepBatchDraft && state.batchMode) state.pendingBatch = [...state.selected];
  else closeBatchPanel();
  lockDetailActions();
  return false;
}

function lockDetailActions() {
  for (const button of document.querySelectorAll('#detail-panel .detail-actions button')) button.disabled = true;
}

function clearCommittedDrafts(action, ids, options) {
  if (options.committedFields) clearDetailDrafts(ids, options.committedFields);
  else if (action === 'delete') clearDetailDrafts(ids);
}

async function changeLibrary(action, ids, patch, options = {}) {
  if (state.loading || state.refreshRequired) return false;
  setBusy(true, options.status || '正在提交修改…');
  try {
    const response = await fetch('./change', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        ...(state.requestedHost ? { host: state.requestedHost } : {}),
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
    if (payload?.committed && payload.refreshFailed) {
      clearCommittedDrafts(action, ids, options);
      return requireRefresh('修改已保存，但列表刷新失败。请刷新查看结果，无需重复提交。', false);
    }
    if (!response.ok && payload?.error) {
      setBanner(`操作失败：${payload.error}`, 'error');
      setStatus('操作失败，请检查提示。', true);
      return false;
    }
    if (!response.ok || !Array.isArray(payload?.themes)) {
      return requireRefresh('提交结果不确定，请先刷新核对。', true);
    }
    clearCommittedDrafts(action, ids, options);
    showLibrary(payload);
    setBanner(payload.cleanupPending ? '主题已启用，临时备份未能清理，无需重复启用。' : (options.success || ''),
      payload.cleanupPending ? 'warning' : (options.success ? 'success' : ''));
    setStatus(options.statusDone || '操作完成');
    return true;
  } catch {
    return requireRefresh('提交结果不确定，请先刷新核对。', true);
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

function setSelected(id, checked) {
  if (checked) state.selected.add(id);
  else state.selected.delete(id);
  syncSelectionControls([...elements.list.querySelectorAll('.theme-card')]);
}

function showDetail() {
  const theme = state.themes.find(item => item.id === state.activeId);
  const scope = { host: state.host, customRoot: state.customRoot };
  const pickRelink = state.multiHost || !state.customRoot ? target => controlCenter.pickRelink(target) : null;
  renderDetail(theme, scope, { changeLibrary, applyThemes, deleteThemes, pickRelink, setStatus });
  if (state.refreshRequired) lockDetailActions();
}

function render() {
  stopPreviews('card');
  renderTagFilter();
  const themes = visibleThemes();
  elements.resultSummary.textContent = `显示 ${themes.length} / ${state.themes.length} 个主题`;
  const actions = { selectDetail, setSelected, changeLibrary, applyThemes };
  elements.list.replaceChildren(...themes.map(theme => createCard(theme, actions)));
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
  renderStorage(state.themes, selectDetail);
}

function syncSelectionControls(cards) {
  elements.batchSave.disabled = state.loading || state.refreshRequired;
  if (state.refreshRequired) {
    for (const button of elements.list.querySelectorAll('[data-mutation]')) button.disabled = true;
  }
  const visibleIds = cards.filter(card => !card.querySelector('.card-select').disabled).map(card => card.dataset.id);
  const selectedVisible = visibleIds.filter(id => state.selected.has(id));
  elements.selectAll.checked = visibleIds.length > 0 && selectedVisible.length === visibleIds.length;
  elements.selectAll.indeterminate = selectedVisible.length > 0 && selectedVisible.length < visibleIds.length;
  const count = state.selected.size;
  elements.selectionCount.textContent = count ? `已选择 ${count} 个主题` : '未选择主题';
  for (const button of [elements.batchApply, elements.batchFavorite, elements.batchUnfavorite, elements.batchTag, elements.batchRename, elements.batchDelete]) {
    button.disabled = count === 0 || state.loading || state.refreshRequired;
  }
  elements.batchApply.disabled ||= count !== 1 || state.themes.some(t => state.selected.has(t.id) && t.missing);
}

function selectDetail(id) {
  if (state.activeId === id) return;
  state.activeId = id;
  for (const card of elements.list.querySelectorAll('.theme-card')) {
    card.classList.toggle('selected', state.selected.has(card.dataset.id));
  }
  showDetail();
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
  state.pendingBatch = null;
  state.batchMode = '';
  elements.batchPanel.open = false;
  elements.batchName.value = '';
  elements.batchTags.value = '';
}

async function handleBatchSubmit(event) {
  event.preventDefault();
  if (state.loading || state.refreshRequired) return;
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
    if (!await changeLibrary('edit', ids, { names }, { success: '批量重命名已完成', committedFields: ['name'] })) return;
  } else if (state.batchMode === 'tag') {
    const tags = parseTags(elements.batchTags.value);
    const ok = await confirmAction(
      '批量编辑标签',
      `将为 ${ids.length} 个主题设置标签${tags.length ? `：${tags.join('、')}` : '（清空标签）'}。`,
      '此操作会覆盖所选主题原有标签，并自动生成可恢复备份。',
      '继续',
    );
    if (!ok) return;
    if (!await changeLibrary('edit', ids, { tags }, { success: '批量标签已更新', committedFields: ['tags'] })) return;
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

const controlCenter = createControlCenter({
  selectHost(nextHost) {
    if (!VALID_HOSTS.has(nextHost)) return;
    state.requestedHost = nextHost;
    if (location.hash !== `#host=${nextHost}`) history.replaceState(null, '', `#host=${nextHost}`);
    state.selected.clear(); state.activeId = null;
    void loadLibrary({ host: nextHost });
  },
  reloadLibrary: () => loadLibrary({ silent: true }),
  focusMissingThemes() {
    elements.filterStatus.value = 'missing'; render();
    const firstMissing = state.themes.find(item => item.missing);
    if (firstMissing) selectDetail(firstMissing.id);
    elements.list.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  },
  confirmAction, setBanner, setStatus,
});
window.addEventListener('hashchange', () => {
  const next = hostFromHash();
  if (next && state.multiHost && next !== state.host) { state.requestedHost = next; void loadLibrary({ host: next }); }
});
elements.refresh.addEventListener('click', () => { void loadLibrary(); void controlCenter.refreshDiagnosis(); });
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
elements.batchFavorite.addEventListener('click', () => changeLibrary('edit', [...state.selected], { favorite: true }, { success: '已批量加入收藏', committedFields: ['favorite'] }));
elements.batchUnfavorite.addEventListener('click', () => changeLibrary('edit', [...state.selected], { favorite: false }, { success: '已批量取消收藏', committedFields: ['favorite'] }));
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
  if (!NAVIGATION_KEYS.has(event.key)) return;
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
void controlCenter.refreshDiagnosis();
