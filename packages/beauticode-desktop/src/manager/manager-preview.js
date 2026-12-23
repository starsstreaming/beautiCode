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

export function buildPreviewMedia(theme, scope) {
  if (theme.missing || !theme.preview) {
    const fallback = document.createElement('div');
    fallback.className = 'preview-fallback';
    fallback.textContent = theme.missing ? '媒体缺失，请查看修复建议' : '预览暂不可用';
    return fallback;
  }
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
      if (!media.isConnected || !media.hasAttribute('src')) return;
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
        if (media.isConnected && media.hasAttribute('src')) {
          media.currentTime = Math.min(Number(theme.videoPositionSec), media.duration || Number(theme.videoPositionSec));
        }
      }, { once: true });
    }
    media.addEventListener('error', () => {
      if (!media.isConnected || !media.hasAttribute('src')) return;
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

export function stopPreviews(scope) {
  const selector = scope ? `[data-preview-scope="${scope}"]` : '[data-preview-scope]';
  for (const media of document.querySelectorAll(selector)) {
    visibility.unobserve(media);
    release(media);
  }
}
