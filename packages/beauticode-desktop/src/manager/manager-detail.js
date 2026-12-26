import { canRelink, relinkCommand, rootHint } from './relink.js';
import { byId, escapeHtml, formatBytes, formatTime, formatTags, parseTags, typeLabel } from './manager-format.js';
import { buildPreviewMedia, stopPreviews } from './manager-preview.js';

const detail = byId('detail-panel');
const detailDrafts = new Map();
let draftHost = '';
const submitting = new Map();

// Snapshot what was on screen when the write began. Input events can still
// arrive while the server is saving, including edits back to the old value.
export function beginDetailWrite(ids, themes, patch = {}) {
  for (const theme of themes) {
    if (!ids.includes(theme.id)) continue;
    const d = detailDrafts.get(theme.id);
    const name = patch.names?.[ids.indexOf(theme.id)] ?? patch.name ?? theme.name;
    submitting.set(theme.id, {
      saved: {name, tags: patch.tags ?? theme.tags, favorite: patch.favorite ?? !!theme.favorite},
      name: d?.name ?? theme.name,
      tagsText: d?.tagsText ?? formatTags(theme.tags),
      favorite: d?.favorite ?? !!theme.favorite,
    });
  }
}

export function endDetailWrite() {
  submitting.clear();
}

export function reconcileDetailDrafts(host, themes) {
  if (draftHost !== host) {
    detailDrafts.clear();
    draftHost = host;
    return;
  }
  const byIdMap = new Map(themes.map(theme => [theme.id, theme]));
  for (const [id, draft] of detailDrafts) {
    const theme = byIdMap.get(id);
    if (!theme || theme.builtin) {
      detailDrafts.delete(id);
      continue;
    }
    const serverTagsText = formatTags(theme.tags);
    const serverTagsKey = JSON.stringify(theme.tags);
    const serverFavorite = Boolean(theme.favorite);
    if (theme.name !== draft.baseName) {
      draft.baseName = draft.name = theme.name;
      draft.dirty.name = false;
    }
    if (serverTagsKey !== draft.baseTagsKey) {
      draft.baseTagsKey = serverTagsKey;
      draft.baseTagsText = draft.tagsText = serverTagsText;
      draft.dirty.tags = false;
    }
    if (serverFavorite !== draft.baseFavorite) {
      draft.baseFavorite = draft.favorite = serverFavorite;
      draft.dirty.favorite = false;
    }
    if (!draft.dirty.name && !draft.dirty.tags && !draft.dirty.favorite) detailDrafts.delete(id);
  }
}

export function clearDetailDrafts(ids, fields = ['name', 'tags', 'favorite'], themes = [], removed = false) {
  const updated = new Map(themes.map(t => [t.id, t]));
  for (const id of ids) {
    const draft = detailDrafts.get(id);
    if (!draft) continue;
    if (removed) { detailDrafts.delete(id); continue; }
    const sent = submitting.get(id);
    const saved = updated.get(id) ?? sent?.saved;
    for (const field of fields) {
      const key = field === 'tags' ? 'tagsText' : field;
      const editedLater = sent && draft[key] !== sent[key];
      const otherText = draft.dirty[field] && saved && (
        (field === 'name' && draft.name.trim() !== saved.name) ||
        (field === 'tags' && JSON.stringify(parseTags(draft.tagsText)) !== JSON.stringify(saved.tags))
      );
      if (sent && saved && (editedLater || otherText)) {
        if (field === 'tags') {
          draft.baseTagsKey = JSON.stringify(saved.tags);
          draft.baseTagsText = formatTags(saved.tags);
        } else if (field === 'favorite') draft.baseFavorite = Boolean(saved.favorite);
        else draft.baseName = saved.name;
        draft.dirty[field] = draft[key] !== (field === 'tags' ? draft.baseTagsText : saved[field]);
      } else draft.dirty[field] = false;
    }
    if (!draft.dirty.name && !draft.dirty.tags && !draft.dirty.favorite) {
      detailDrafts.delete(id);
    } else {
      if (!draft.dirty.name) draft.name = draft.baseName;
      if (!draft.dirty.tags) draft.tagsText = draft.baseTagsText;
      if (!draft.dirty.favorite) draft.favorite = draft.baseFavorite;
    }
  }
}

function updateDetailDraft(theme, baseTagsText, baseTagsKey) {
  const nameEl = byId('detail-name');
  const tagsEl = byId('detail-tags');
  const favEl = byId('detail-favorite');
  if (!nameEl || !tagsEl || !favEl) return;
  const existing = detailDrafts.get(theme.id);
  const baseName = existing ? existing.baseName : theme.name;
  const baseTags = existing ? existing.baseTagsText : baseTagsText;
  const tagsKey = existing ? existing.baseTagsKey : baseTagsKey;
  const baseFavorite = existing ? existing.baseFavorite : Boolean(theme.favorite);
  const name = nameEl.value;
  const tagsText = tagsEl.value;
  const favorite = favEl.checked;
  const dirty = { name: name !== baseName, tags: tagsText !== baseTags, favorite: favorite !== baseFavorite };
  if (!dirty.name && !dirty.tags && !dirty.favorite && !submitting.has(theme.id)) {
    detailDrafts.delete(theme.id);
    return;
  }
  detailDrafts.set(theme.id, { baseName, baseTagsText: baseTags, baseTagsKey: tagsKey, baseFavorite, name, tagsText, favorite, dirty });
}

export function renderDetail(theme, scope, { changeLibrary, applyThemes, deleteThemes, setStatus }) {
  stopPreviews('detail');
  if (!theme) {
    detail.innerHTML = '<h2 id="detail-title">主题详情</h2><p class="muted">选择一个主题以预览或编辑。</p>';
    return;
  }
  detail.replaceChildren();
  const heading = document.createElement('h2');
  heading.id = 'detail-title';
  heading.textContent = theme.name || '未命名主题';
  detail.append(heading);

  const preview = document.createElement('div');
  preview.className = 'detail-preview';
  preview.append(buildPreviewMedia(theme, 'detail'));
  detail.append(preview);

  const serverTagsText = formatTags(theme.tags);
  const serverTagsKey = JSON.stringify(theme.tags);
  const draft = !theme.builtin ? detailDrafts.get(theme.id) : null;
  const nameValue = draft?.dirty.name ? draft.name : theme.name;
  const tagsValue = draft?.dirty.tags ? draft.tagsText : serverTagsText;
  const favoriteValue = draft?.dirty.favorite ? draft.favorite : Boolean(theme.favorite);
  const fields = document.createElement('div');
  fields.className = 'detail-fields';
  fields.innerHTML = `
    <div class="field"><label for="detail-name">名称</label><input id="detail-name" type="text" value="${escapeHtml(nameValue)}"></div>
    <div class="field"><label for="detail-tags">标签（逗号或空格分隔，复合标签用英文双引号）</label><input id="detail-tags" type="text" value="${escapeHtml(tagsValue)}"></div>
    <label class="select-all"><input id="detail-favorite" type="checkbox" ${favoriteValue ? 'checked' : ''}><span>收藏此主题</span></label>
  `;
  if (!theme.builtin) {
    const syncDraft = () => updateDetailDraft(theme, serverTagsText, serverTagsKey);
    fields.addEventListener('input', syncDraft);
    fields.addEventListener('change', syncDraft);
  }
  detail.append(fields);

  const info = document.createElement('ul');
  info.className = 'detail-list';
  info.innerHTML = `
    <li>标识：${escapeHtml(theme.id)}</li>
    <li>类型：${typeLabel(theme.type)}${theme.effects ? ' · 含特效' : ''}</li>
    <li>来源：${theme.builtin ? '内置' : '用户主题'}${theme.current ? ' · 当前启用' : ''}</li>
    <li>大小：${formatBytes(theme.bytes)}</li>
    <li>保存时间：${escapeHtml(formatTime(theme.savedAt))}</li>
    <li>最近使用：${escapeHtml(formatTime(theme.lastUsedAt))}</li>
    ${theme.type === 'video' && theme.videoPositionSec != null ? `<li>播放位置：${escapeHtml(theme.videoPositionSec)} 秒</li>` : ''}
  `;
  detail.append(info);

  const actions = document.createElement('div');
  actions.className = 'detail-actions';
  const save = button('保存信息', () => editDetail(theme, changeLibrary, setStatus));
  save.className = 'button button-primary';
  const apply = button('启用主题', () => applyThemes([theme.id]));
  const remove = button('删除主题', () => deleteThemes([theme.id]));
  remove.className = 'button button-danger';
  save.disabled = remove.disabled = theme.builtin;
  for (const input of fields.querySelectorAll('input')) input.disabled = theme.builtin;
  apply.disabled = theme.missing || theme.type === 'scene';
  if (theme.type === 'scene') {
    apply.title = '请在原客户端启用动态场景';
    info.append(Object.assign(document.createElement('li'), { textContent: apply.title }));
  }
  actions.append(save, apply, remove);
  if (theme.type === 'video' && !theme.missing && theme.preview) {
    const previewButton = button('播放预览', () => toggleDetailVideo(setStatus), 'detail-preview-toggle');
    actions.append(previewButton);
  }
  detail.append(actions);

  if (!theme.missing) return;
  if (!canRelink(theme)) {
    const advice = document.createElement('p');
    advice.textContent = '请从已验证的备份恢复媒体，或在客户端中重新导入。';
    detail.append(advice);
  } else {
    const command = relinkCommand(scope, theme.id);
    const box = document.createElement('div');
    box.className = 'relink-box';
    box.innerHTML = `
      <strong>媒体文件缺失</strong>
      ${scope.customRoot ? `<p>${rootHint}</p>` : ''}
      <p>先预览重新定位，确认无误后追加 <code>--confirm</code>。下方填写本地文件路径可自动填入命令。</p>
      <label for="relink-file">本地媒体路径</label>
      <input id="relink-file" type="text" placeholder="例如：D:\\Media\\wallpaper.png">
      <code id="relink-command">${escapeHtml(command)}</code>
      <div class="relink-actions">
        <button id="relink-copy" class="button button-small" type="button">复制预览命令</button>
        ${scope.customRoot ? '' : '<button id="relink-confirm-copy" class="button button-small" type="button">复制确认命令</button>'}
      </div>
    `;
    detail.append(box);
    const fileInput = byId('relink-file');
    const commandNode = byId('relink-command');
    const updateCommand = confirmed => {
      const file = fileInput.value.trim();
      const text = relinkCommand(scope, theme.id, file, confirmed);
      commandNode.textContent = text;
      return text;
    };
    fileInput.addEventListener('input', () => updateCommand(false));
    byId('relink-copy').addEventListener('click', () => copyCommand(updateCommand(false), setStatus));
    byId('relink-confirm-copy')?.addEventListener('click', () => copyCommand(updateCommand(true), setStatus));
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

function toggleDetailVideo(setStatus) {
  const media = detail.querySelector('video[data-preview-scope="detail"]');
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

async function copyCommand(text, setStatus) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus('命令已复制到剪贴板');
  } catch {
    setStatus('无法访问剪贴板，请手动复制命令文本。', true);
  }
}

function editDetail(theme, changeLibrary, setStatus) {
  const name = byId('detail-name').value.trim();
  const tags = parseTags(byId('detail-tags').value);
  const favorite = byId('detail-favorite').checked;
  if (!name) {
    setStatus('主题名称不能为空。', true);
    byId('detail-name').focus();
    return;
  }
  changeLibrary('edit', [theme.id], { name, tags, favorite }, {
    success: '主题信息已保存',
    committedFields: ['name', 'tags', 'favorite'],
  });
}
