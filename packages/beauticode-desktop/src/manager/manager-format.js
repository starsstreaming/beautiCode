export function byId(id) {
  return document.getElementById(id);
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

export function formatBytes(bytes) {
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

export function formatTime(value) {
  if (!value) return '从未';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('zh-CN', { hour12: false });
}

// Server-valid labels may contain whitespace, both comma forms, and quotes.
// Bare words keep the old UI shorthand. Quoted labels escape " as "".
export function formatTags(tags) {
  return tags.map(tag => /[，,"\s]/u.test(tag) ? '"' + tag.replaceAll('"', '""') + '"' : tag).join(', ');
}

export function parseTags(raw) {
  const tokens = String(raw || '').match(/"(?:[^"]|"")*"(?=$|[,，\s])|[^,，\s]+/gu) ?? [];
  return [...new Set(tokens.map(token => token.length >= 2 && token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1).replaceAll('""', '"') : token).map(tag => tag.trim()).filter(Boolean))];
}

export function typeLabel(type) {
  return type === 'video' ? '视频' : type === 'scene' ? '动态场景' : '图片';
}
