import { byId, formatBytes, formatTime, typeLabel } from './manager-format.js';
import { buildPreviewMedia } from './manager-preview.js';

const elements = {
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
};

export function createCard(theme, { selectDetail, setSelected, changeLibrary, applyThemes }) {
  const card = document.createElement('article');
  card.className = 'theme-card';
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
    `<span class="badge">${typeLabel(theme.type)}</span>`,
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
    card.classList.toggle('selected', checkbox.checked);
    setSelected(theme.id, checkbox.checked);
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
  favorite.dataset.mutation = 'favorite';
  favorite.textContent = theme.favorite ? '取消收藏' : '收藏';
  favorite.addEventListener('click', () => changeLibrary('edit', [theme.id], { favorite: !theme.favorite }, {
    success: theme.favorite ? '已取消收藏' : '已加入收藏',
    committedFields: ['favorite'],
  }));
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'button button-small';
  apply.dataset.mutation = 'apply';
  apply.textContent = '启用';
  apply.disabled = theme.missing || theme.type === 'scene';
  if (theme.type === 'scene') apply.title = '请在原客户端启用动态场景';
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

export function renderStorage(themes, selectDetail) {
  const total = themes.length;
  const totalBytes = themes.reduce((sum, theme) => sum + theme.bytes, 0);
  const imageBytes = themes.filter(theme => theme.type === 'image').reduce((sum, theme) => sum + theme.bytes, 0);
  const videoBytes = themes.filter(theme => theme.type === 'video').reduce((sum, theme) => sum + theme.bytes, 0);
  const missing = themes.filter(theme => theme.missing).length;
  elements.storageTotal.textContent = String(total);
  elements.storageBytes.textContent = formatBytes(totalBytes);
  elements.storageTypes.textContent = ['image', 'video', 'scene'].map(type => themes.filter(theme => theme.type === type).length).join(' / ');
  elements.storageMissing.textContent = String(missing);
  elements.storageImageBytes.textContent = formatBytes(imageBytes);
  elements.storageVideoBytes.textContent = formatBytes(videoBytes);
  const max = Math.max(totalBytes, 1);
  elements.barImage.value = Math.round(imageBytes / max * 100);
  elements.barVideo.value = Math.round(videoBytes / max * 100);

  const tagMap = new Map();
  for (const theme of themes) {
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

  elements.storageLargest.replaceChildren(...[...themes]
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
