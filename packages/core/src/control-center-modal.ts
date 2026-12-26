import { CONTROL_CENTER_MODAL_CSS } from "./control-center-styles.js";

export const CONTROL_CENTER_BINDING = "__beauticodeControlCenter" as const;
export const CONTROL_CENTER_UI_REV = 11;

export type ControlCenterHostId =
  | "codex"
  | "dsh"
  | "workbuddy"
  | "cursor"
  | "doubao"
  | "doubaowork";

export interface ControlCenterModalOptions {
  host: ControlCenterHostId;
  transport: "binding" | "fetch";
  fetchUrl?: string;
  previewBaseUrl?: string;
}

const HOST_LABELS: Record<ControlCenterHostId, string> = {
  codex: "Codex",
  dsh: "DSH",
  workbuddy: "WorkBuddy",
  cursor: "Cursor",
  doubao: "豆包",
  doubaowork: "DoubaoWork",
};

/**
 * Build the idempotent, disposable in-app Control Center modal IIFE injected
 * into any of the 6 desktop agent hosts. Never pops open an external browser;
 * exposes `window.BeauticodeControlCenter.open({ tab })`.
 */
export function buildControlCenterModalScript(options: ControlCenterModalOptions): string {
  const cfg = {
    rev: CONTROL_CENTER_UI_REV,
    host: options.host,
    hostLabel: HOST_LABELS[options.host] ?? options.host,
    hostLabels: HOST_LABELS,
    transport: options.transport,
    binding: CONTROL_CENTER_BINDING,
    fetchUrl: options.fetchUrl || "/__beauticode/ui/cc",
    previewBaseUrl: options.previewBaseUrl || "/__beauticode/ui/cc-preview",
  };
  return `(() => {
"use strict";
const CFG = ${JSON.stringify(cfg)};
const existingRoot = document.getElementById("beauticode-control-center");
const existingStyle = document.querySelector('style[data-beauticode-cc="true"]');
const existingInput = document.getElementById("beauticode-cc-preview-input");
if (
  window.__beauticodeControlCenterRev === CFG.rev &&
  window.__beauticodeControlCenterHost === CFG.host &&
  window.BeauticodeControlCenter &&
  existingRoot && existingRoot.isConnected &&
  existingStyle && existingStyle.isConnected &&
  existingInput && existingInput.isConnected
) return "already-installed";
try { window.__beauticodeControlCenterDispose?.(); } catch {}

let disposed = false;
let modalSession = 0;
const aborter = new AbortController();
const pending = new Map();
const thumbCache = new Map();
const inFlightPreviews = new Map();
const activeFetchAborters = new Set();
let repairTimer;
let repairSeq = 0;
const previewQueue = [];
let previewBusy = false;
let previewEpoch = 0;
let activePreviewInput = null;

function revokeIfBlob(url) {
  if (typeof url === "string" && url.startsWith("blob:")) {
    try { URL.revokeObjectURL(url); } catch {}
  }
}

function setThumbCache(key, url) {
  const prev = thumbCache.get(key);
  if (prev && prev !== url) revokeIfBlob(prev);
  thumbCache.delete(key);
  while (thumbCache.size >= 60) {
    const oldestKey = thumbCache.keys().next().value;
    if (oldestKey === undefined) break;
    revokeIfBlob(thumbCache.get(oldestKey));
    thumbCache.delete(oldestKey);
  }
  thumbCache.set(key, url);
}

function getThumbCache(key) {
  if (!thumbCache.has(key)) return null;
  const val = thumbCache.get(key);
  thumbCache.delete(key);
  thumbCache.set(key, val);
  return val;
}

function previewCacheKey(theme) {
  const version = theme.previewVersion
    ? String(theme.previewVersion)
    : (String(theme.savedAt || "") + ":" + String(Number(theme.bytes) || 0) + ":" + String(theme.fileHint || ""));
  return String(theme.host || CFG.host) + ":" + String(theme.id || "") + ":" + version;
}

function createRpcError(payload, fallback = "操作失败") {
  const msg = (payload && typeof payload === "object" && (payload.error || payload.message))
    ? String(payload.error || payload.message)
    : String(fallback || "操作失败");
  const err = new Error(msg);
  if (payload && typeof payload === "object") err.payload = payload;
  return err;
}

window.__beauticodeControlCenterRev = CFG.rev;
window.__beauticodeControlCenterHost = CFG.host;
window.__beauticodeControlCenterReply = (id, ok, payload) => {
  const item = pending.get(id);
  if (!item) return;
  pending.delete(id);
  if (item.timer) clearTimeout(item.timer);
  const businessOk = ok === true && Boolean(payload && typeof payload === "object" && payload.ok !== false);
  if (businessOk) item.resolve(payload);
  else item.reject(createRpcError(payload, "操作失败"));
};

const style = document.querySelector('style[data-beauticode-cc="true"]') || document.createElement("style");
style.dataset.beauticodeCc = "true";
style.textContent = ${JSON.stringify(CONTROL_CENTER_MODAL_CSS)};
document.head.appendChild(style);

const previewInput = document.getElementById("beauticode-cc-preview-input") || document.createElement("input");
previewInput.id = "beauticode-cc-preview-input";
previewInput.type = "file";
previewInput.setAttribute("aria-hidden", "true");
previewInput.tabIndex = -1;
if (!previewInput.isConnected) document.body.appendChild(previewInput);

const root = document.getElementById("beauticode-control-center") || document.createElement("div");
root.id = "beauticode-control-center";
root.setAttribute("data-bc-ui", "true");
root.hidden = true;
root.innerHTML =
  '<div class="bcc-shell" role="dialog" aria-labelledby="bcc-title">' +
    '<header class="bcc-header">' +
      '<div class="bcc-brand">' +
        '<span class="bcc-logo" aria-hidden="true">bC</span>' +
        '<div class="bcc-title-wrap">' +
          '<h2 id="bcc-title" class="bcc-title">beautiCode 控制中心</h2>' +
          '<span class="bcc-host-pill">' + esc(CFG.hostLabel) + '</span>' +
        '</div>' +
      '</div>' +
      '<nav class="bcc-nav" role="tablist" aria-label="控制中心功能">' +
        '<button type="button" class="bcc-tab" role="tab" data-bcc-tab="library" aria-selected="true">我的主题库</button>' +
        '<button type="button" class="bcc-tab" role="tab" data-bcc-tab="doctor" aria-selected="false"><span>诊断与修复</span><span class="bcc-dot" data-bcc-health-dot hidden></span></button>' +
      '</nav>' +
      '<div class="bcc-head-right">' +
        '<span class="bcc-divider" aria-hidden="true"></span>' +
        '<button type="button" class="bcc-ext-btn" data-bcc-tab="online" aria-pressed="false" title="外部在线皮肤站点（独立查找源）">外部皮肤站 ↗</button>' +
        '<button type="button" class="bcc-close" data-bcc-act="close" aria-label="关闭控制中心">×</button>' +
      '</div>' +
    '</header>' +
    '<div class="bcc-body">' +
      '<section class="bcc-pane" data-bcc-pane="library">' +
        '<div class="bcc-toolbar">' +
          '<input type="search" class="bcc-search" data-bcc-search placeholder="搜索本地皮肤名称、标签…" aria-label="搜索本地主题" />' +
          '<div class="bcc-chips" data-bcc-type-chips>' +
            '<button type="button" class="bcc-chip" data-bcc-filter="all" data-active="true">全部</button>' +
            '<button type="button" class="bcc-chip" data-bcc-filter="image">图片</button>' +
            '<button type="button" class="bcc-chip" data-bcc-filter="video">视频</button>' +
            '<button type="button" class="bcc-chip" data-bcc-filter="favorite">收藏</button>' +
            '<button type="button" class="bcc-chip" data-bcc-filter="missing">缺失</button>' +
          '</div>' +
          '<div class="bcc-chips" data-bcc-scope-chips>' +
            '<button type="button" class="bcc-chip" data-bcc-scope="current" data-active="true">当前宿主</button>' +
            '<button type="button" class="bcc-chip" data-bcc-scope="all">全部宿主</button>' +
          '</div>' +
          '<button type="button" class="bcc-btn bcc-btn-primary" data-bcc-act="import-image">+ 导入图片</button>' +
          '<button type="button" class="bcc-btn" data-bcc-act="import-video">+ 导入视频</button>' +
          '<button type="button" class="bcc-btn" data-bcc-act="clear-bg">清除背景</button>' +
          '<button type="button" class="bcc-btn" data-bcc-act="snapshots" hidden>回收站</button>' +
        '</div>' +
        '<div class="bcc-scroll"><div class="bcc-grid" data-bcc-lib-grid></div></div>' +
      '</section>' +
      '<section class="bcc-pane" data-bcc-pane="doctor" hidden>' +
        '<div class="bcc-toolbar">' +
          '<span style="font-weight:600">6 宿主运行体检与一键修复</span>' +
          '<span style="margin-left:auto;display:flex;gap:8px;flex-wrap:wrap">' +
            '<button type="button" class="bcc-btn" data-bcc-act="doctor-refresh">重新体检</button>' +
            '<button type="button" class="bcc-btn" data-bcc-act="doctor-copy">复制报告</button>' +
            (CFG.host === "dsh" ? "" : '<button type="button" class="bcc-btn bcc-btn-primary" data-bcc-act="repair-all">一键配置 / 修复全部</button>') +
          '</span>' +
        '</div>' +
        '<div class="bcc-doc-advice" data-bcc-receipt role="status" hidden></div>' +
        '<div class="bcc-scroll" data-bcc-doctor-wrap></div>' +
      '</section>' +
      '<section class="bcc-pane" data-bcc-pane="online" hidden>' +
        '<div class="bcc-toolbar">' +
          '<input type="search" class="bcc-search" data-bcc-online-q placeholder="搜索外部皮肤站（hnnulwh.cn）…" aria-label="搜索外部皮肤站" />' +
          '<div class="bcc-chips" data-bcc-online-chips>' +
            '<button type="button" class="bcc-chip" data-bcc-online-type="" data-active="true">全部</button>' +
            '<button type="button" class="bcc-chip" data-bcc-online-type="image">图片</button>' +
            '<button type="button" class="bcc-chip" data-bcc-online-type="video">视频</button>' +
          '</div>' +
          '<button type="button" class="bcc-btn" data-bcc-act="online-retry">刷新外部站</button>' +
          '<button type="button" class="bcc-btn bcc-btn-primary" data-bcc-act="back-library">返回我的主题库</button>' +
        '</div>' +
        '<div class="bcc-scroll" data-bcc-online-wrap></div>' +
      '</section>' +
    '</div>' +
    '<footer class="bcc-footer">' +
      '<span class="bcc-toast" data-bcc-toast>本地主题库已就绪，切换背景立即生效。</span>' +
      '<span data-bcc-meta></span>' +
    '</footer>' +
    '<div class="bcc-submodal" data-bcc-submodal hidden></div>' +
  '</div>';
if (!root.isConnected) document.body.appendChild(root);

const shell = root.querySelector(".bcc-shell");
const libGrid = root.querySelector("[data-bcc-lib-grid]");
const docWrap = root.querySelector("[data-bcc-doctor-wrap]");
const onlineWrap = root.querySelector("[data-bcc-online-wrap]");
const searchInput = root.querySelector("[data-bcc-search]");
const onlineInput = root.querySelector("[data-bcc-online-q]");
const toastEl = root.querySelector("[data-bcc-toast]");
const metaEl = root.querySelector("[data-bcc-meta]");
const healthDot = root.querySelector("[data-bcc-health-dot]");
const snapshotsBtn = root.querySelector('[data-bcc-act="snapshots"]');
const submodal = root.querySelector("[data-bcc-submodal]");

const state = {
  tab: "library",
  scope: "current",
  filter: "all",
  query: "",
  themes: [],
  supportsSnapshots: false,
  doctor: null,
  doctorReportText: "",
  onlineLoaded: false,
  onlineState: "idle",
  onlineError: "",
  onlineSkins: [],
  onlineCanInstall: true,
  onlineType: "",
  busy: false,
  returnFocus: null,
};

function esc(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function setToast(text, kind = "info") {
  toastEl.textContent = String(text || "");
  toastEl.dataset.kind = kind;
}
function syncTone() {
  const html = document.documentElement;
  const body = document.body;
  const dark = html.getAttribute("data-bc-resolved-tone") === "dark" ||
    html.getAttribute("data-bc-theme") === "dark" ||
    html.getAttribute("data-bc-theme") === "high-contrast" ||
    html.getAttribute("data-theme") === "dark" ||
    html.classList.contains("dark") ||
    body?.hasAttribute("data-ds-dark-theme") ||
    body?.getAttribute("data-theme") === "dark" ||
    body?.classList.contains("dark") ||
    (!html.classList.contains("light") && html.getAttribute("data-bc-resolved-tone") !== "light" &&
      html.getAttribute("data-bc-light") !== "true" &&
      window.matchMedia?.("(prefers-color-scheme: dark)")?.matches);
  root.dataset.bccTone = dark ? "dark" : "light";
}

function transportHeaders(extra) {
  const base = (window.__beauticodeTransport && typeof window.__beauticodeTransport.headers === "function")
    ? (window.__beauticodeTransport.headers() || {})
    : {};
  return Object.assign({}, base, extra || {});
}

function callRpc(action, payload = {}, timeoutMs = 45000, externalSignal = null) {
  if (CFG.transport === "fetch") {
    const controller = new AbortController();
    activeFetchAborters.add(controller);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    const transportFetch = (window.__beauticodeTransport && window.__beauticodeTransport.fetch) || fetch;
    return transportFetch(CFG.fetchUrl, {
      method: "POST",
      headers: transportHeaders({ "content-type": "application/json" }),
      credentials: "same-origin",
      mode: "same-origin",
      body: JSON.stringify({ action, payload }),
      signal: controller.signal,
    }).then(async (res) => {
      const data = await res.json().catch(() => ({ ok: false, error: "响应解析失败" }));
      if (!res.ok || !data || typeof data !== "object" || data.ok === false) {
        throw createRpcError(data, "请求失败");
      }
      return data;
    }).finally(() => {
      if (timer) clearTimeout(timer);
      activeFetchAborters.delete(controller);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    });
  }
  const fn = window[CFG.binding];
  if (typeof fn !== "function") return Promise.reject(new Error("未连接到 beautiCode 守护进程。"));
  const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random());
  return new Promise((resolve, reject) => {
    if (externalSignal?.aborted) {
      reject(new Error("操作已取消。"));
      return;
    }
    const onExternalAbort = () => {
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      if (item.timer) clearTimeout(item.timer);
      reject(new Error("操作已取消。"));
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = timeoutMs > 0 ? setTimeout(() => {
      pending.delete(id);
      externalSignal?.removeEventListener("abort", onExternalAbort);
      reject(new Error("操作超时，请稍后重试。"));
    }, timeoutMs) : null;
    pending.set(id, {
      resolve: (val) => { externalSignal?.removeEventListener("abort", onExternalAbort); resolve(val); },
      reject: (err) => { externalSignal?.removeEventListener("abort", onExternalAbort); reject(err); },
      timer,
    });
    try {
      fn(JSON.stringify({ id, action, payload }));
    } catch (error) {
      pending.delete(id);
      if (timer) clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
      reject(error);
    }
  });
}

async function readPreviewFileAsThumbnail(previewInput) {
  const file = previewInput.files && previewInput.files[0];
  if (!file) return null;
  const blobUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error("decode-failed"));
      node.src = blobUrl;
    });
    const maxW = 360, maxH = 225;
    const scale = Math.min(1, maxW / (img.naturalWidth || maxW), maxH / (img.naturalHeight || maxH));
    const w = Math.max(1, Math.round((img.naturalWidth || maxW) * scale));
    const h = Math.max(1, Math.round((img.naturalHeight || maxH) * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.78);
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(blobUrl);
    previewInput.value = "";
  }
}

function enqueuePreview(theme, imgEl) {
  const key = previewCacheKey(theme);
  const cached = getThumbCache(key);
  if (cached) {
    imgEl.src = cached;
    imgEl.hidden = false;
    return;
  }
  const existingFlight = inFlightPreviews.get(key);
  if (existingFlight) {
    existingFlight.targets.add(imgEl);
    return;
  }
  if (CFG.transport === "fetch") {
    const epoch = previewEpoch;
    const controller = new AbortController();
    activeFetchAborters.add(controller);
    const targets = new Set([imgEl]);
    const transportFetch = (window.__beauticodeTransport && window.__beauticodeTransport.fetch) || fetch;
    const previewUrl = CFG.previewBaseUrl + "?host=" + encodeURIComponent(theme.host) + "&id=" + encodeURIComponent(theme.id);
    const promise = transportFetch(previewUrl, {
      method: "GET",
      headers: transportHeaders(),
      credentials: "same-origin",
      mode: "same-origin",
      signal: controller.signal,
    }).then((r) => (r.ok ? r.blob() : null)).then((blob) => {
      if (!blob) return;
      if (disposed || epoch !== previewEpoch) return;
      const objUrl = URL.createObjectURL(blob);
      if (disposed || epoch !== previewEpoch) {
        revokeIfBlob(objUrl);
        return;
      }
      setThumbCache(key, objUrl);
      for (const target of targets) {
        if (target.isConnected) {
          target.src = objUrl;
          target.hidden = false;
        }
      }
    }).catch(() => {}).finally(() => {
      activeFetchAborters.delete(controller);
      if (inFlightPreviews.get(key)?.promise === promise) inFlightPreviews.delete(key);
    });
    inFlightPreviews.set(key, { promise, targets, controller });
    return;
  }
  const targets = new Set([imgEl]);
  inFlightPreviews.set(key, { promise: null, targets, controller: null });
  previewQueue.push({ theme, key, targets, epoch: previewEpoch });
  void drainPreviewQueue();
}

async function drainPreviewQueue() {
  if (previewBusy || disposed || root.hidden) return;
  previewBusy = true;
  try {
    while (previewQueue.length && !disposed && !root.hidden) {
      const job = previewQueue.shift();
      let delivery = null;
      if (!job) continue;
      try {
        if (job.epoch !== previewEpoch) continue;
        const liveTargets = [...job.targets].filter((el) => el.isConnected);
        if (!liveTargets.length) continue;
        const existing = getThumbCache(job.key);
        if (existing) {
          for (const el of liveTargets) {
            el.src = existing;
            el.hidden = false;
          }
          continue;
        }
        const deliveryId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
        delivery = previewInput.cloneNode(false);
        delivery.id = "beauticode-cc-preview-" + deliveryId;
        delivery.hidden = true;
        document.body.appendChild(delivery);
        activePreviewInput = delivery;
        const res = await callRpc("preview", { host: job.theme.host, themeId: job.theme.id, deliveryId }, 12000);
        if (disposed || job.epoch !== previewEpoch) continue;
        let url = null;
        if (res?.mode === "data-url" && typeof res.dataUrl === "string") {
          url = res.dataUrl;
        } else if (res?.mode === "file-input") {
          url = await readPreviewFileAsThumbnail(delivery);
        }
        if (url) {
          if (disposed || job.epoch !== previewEpoch) {
            revokeIfBlob(url);
            continue;
          }
          setThumbCache(job.key, url);
          for (const el of job.targets) {
            if (el.isConnected) {
              el.src = url;
              el.hidden = false;
            }
          }
        }
      } catch { /* fallback badge remains visible */ }
      finally {
        delivery?.remove();
        if (activePreviewInput === delivery) activePreviewInput = null;
        if (inFlightPreviews.get(job.key)?.targets === job.targets) inFlightPreviews.delete(job.key);
      }
    }
  } finally {
    previewBusy = false;
    if (previewQueue.length && !disposed && !root.hidden) {
      void drainPreviewQueue();
    }
  }
}

function formatBytes(n) {
  const num = Number(n) || 0;
  if (num <= 0) return "";
  if (num < 1024 * 1024) return Math.max(1, Math.round(num / 1024)) + " KB";
  return (num / (1024 * 1024)).toFixed(1) + " MB";
}

function filteredThemes() {
  const q = state.query.trim().toLowerCase();
  return state.themes.filter((item) => {
    if (state.filter === "image" && item.type !== "image") return false;
    if (state.filter === "video" && item.type !== "video") return false;
    if (state.filter === "favorite" && !item.favorite) return false;
    if (state.filter === "missing" && !item.missing) return false;
    if (q) {
      const hay = [item.name, item.hostLabel, item.fileHint || "", ...(item.tags || [])].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function cancelInFlightPreviews() {
  previewEpoch += 1;
  activePreviewInput?.remove();
  activePreviewInput = null;
  previewQueue.length = 0;
  for (const flight of inFlightPreviews.values()) {
    try { flight.controller?.abort(); } catch {}
  }
  inFlightPreviews.clear();
}

function renderLibrary() {
  cancelInFlightPreviews();
  const list = filteredThemes();
  libGrid.textContent = "";
  const total = state.themes.length;
  metaEl.textContent = (state.scope === "all" ? "跨宿主共 " : CFG.hostLabel + " 共 ") + total + " 个本地主题";
  snapshotsBtn.hidden = !state.supportsSnapshots;
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "bcc-empty";
    empty.style.gridColumn = "1 / -1";
    empty.innerHTML = total === 0
      ? '<strong>当前还没有本地保存的皮肤主题</strong><span>点击上方「+ 导入图片」或「+ 导入视频」立即添加，也可以切换到「全部宿主」复用其他客户端已保存的壁纸。</span>'
      : '<strong>没有匹配的皮肤主题</strong><span>试试清空搜索词或切换筛选条件。</span>';
    libGrid.appendChild(empty);
    return;
  }
  for (const item of list) {
    const card = document.createElement("article");
    card.className = "bcc-card";
    const crossHost = item.host !== CFG.host;
    const canEdit = !item.builtin && (!crossHost || (CFG.host !== "dsh" && (item.host === "codex" || item.host === "dsh")));
    card.dataset.current = String(Boolean(item.current && !crossHost));
    const kindText = item.type === "video" ? "视频" : item.type === "scene" ? "场景" : "图片";
    const sizeText = formatBytes(item.bytes);
    const metaTags = [
      '<span class="bcc-tag">' + esc(kindText) + '</span>',
      crossHost ? '<span class="bcc-tag">' + esc(item.hostLabel) + '</span>' : '',
      item.builtin ? '<span class="bcc-tag">内置</span>' : (item.local ? '<span class="bcc-tag">本地引用</span>' : '<span class="bcc-tag">托管</span>'),
      sizeText ? '<span class="bcc-tag">' + esc(sizeText) + '</span>' : '',
      ...(item.tags || []).slice(0, 3).map((t) => '<span class="bcc-tag">#' + esc(t) + '</span>'),
    ].filter(Boolean).join("");
    card.innerHTML =
      '<div class="bcc-thumb">' +
        '<div class="bcc-thumb-fallback">' +
          '<span style="font-size:20px">' + (item.type === "video" ? "▶" : "▣") + '</span>' +
          '<span>' + esc(item.missing ? "原文件缺失" : kindText + "壁纸") + '</span>' +
        '</div>' +
        '<img alt="" hidden />' +
        '<div class="bcc-thumb-badges">' +
          '<span>' +
            (item.current ? (crossHost ? '<span class="bcc-pill">该宿主在用</span>' : '<span class="bcc-pill bcc-pill-active">当前使用</span>') : '') +
            (item.missing ? ' <span class="bcc-pill bcc-pill-warn">文件缺失</span>' : '') +
          '</span>' +
          (canEdit ? '<button type="button" class="bcc-fav" data-bcc-fav="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '" aria-pressed="' + String(Boolean(item.favorite)) + '" title="收藏 / 取消收藏">' + (item.favorite ? "★" : "☆") + '</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="bcc-card-body">' +
        '<h3 class="bcc-card-title" title="' + esc(item.name) + '">' + esc(item.name) + '</h3>' +
        '<div class="bcc-meta">' + metaTags + '</div>' +
        '<div class="bcc-card-actions">' +
          (item.missing && item.relinkable && (!crossHost || CFG.host !== "dsh")
            ? '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-relink="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '" data-bcc-kind="' + esc(item.type) + '">重新关联文件</button>'
            : '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-apply="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '"' + (item.missing ? ' disabled' : '') + '>' + (crossHost ? '应用到 ' + esc(CFG.hostLabel) : (item.current ? '重新应用' : '应用')) + '</button>') +
          (canEdit ? '<button type="button" class="bcc-btn bcc-btn-sm" data-bcc-edit="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '">编辑</button>' : '') +
          (!item.builtin && !crossHost ? '<button type="button" class="bcc-btn bcc-btn-danger bcc-btn-sm" data-bcc-del="' + esc(item.id) + '" data-bcc-host="' + esc(item.host) + '">删除</button>' : '') +
        '</div>' +
      '</div>';
    libGrid.appendChild(card);
    const imgEl = card.querySelector("img");
    if (item.hasPreview && !item.missing && imgEl) {
      enqueuePreview(item, imgEl);
    }
  }
}

function doctorLevel(code) {
  if (["OK", "CLEARED", "NO_BACKGROUND"].includes(code)) return { level: "ok", label: code === "OK" ? "运行正常" : code === "CLEARED" ? "已清除背景" : "未选背景" };
  if (["NOT_INSTALLED", "UNSUPPORTED", "CLIENT_CDP_DISABLED"].includes(code)) return { level: "muted", label: code === "NOT_INSTALLED" ? "未安装" : code === "CLIENT_CDP_DISABLED" ? "官方禁用调试端口" : "不支持" };
  if (["NOT_RUNNING", "STARTING", "UNVERIFIED"].includes(code)) return { level: "warn", label: code === "NOT_RUNNING" ? "未启动" : code === "STARTING" ? "待连接" : "待复查" };
  return { level: "bad", label: "需要修复" };
}

function updateHealthDot() {
  if (!state.doctor?.hosts) { healthDot.hidden = true; return; }
  const active = state.doctor.hosts.filter((h) => !["NOT_INSTALLED", "UNSUPPORTED", "CLIENT_CDP_DISABLED"].includes(h.code));
  const bad = active.some((h) => doctorLevel(h.code).level === "bad");
  const currentHost = active.find((h) => h.host === CFG.host);
  const warn = Boolean(currentHost && doctorLevel(currentHost.code).level === "warn");
  healthDot.hidden = false;
  healthDot.dataset.level = bad ? "bad" : warn ? "warn" : "ok";
}

function renderDoctor() {
  docWrap.textContent = "";
  if (!state.doctor) {
    docWrap.innerHTML = '<div class="bcc-empty"><strong>正在体检全部 6 个桌面宿主…</strong><span>检查安装接线、守护进程、CDP 端口、入口锚点与壁纸渲染状态。</span></div>';
    return;
  }
  const rows = [...(state.doctor.hosts || [])].sort((a, b) => (a.host === CFG.host ? -1 : b.host === CFG.host ? 1 : 0));
  const installed = rows.filter((r) => !["NOT_INSTALLED", "UNSUPPORTED"].includes(r.code));
  const okCount = installed.filter((r) => doctorLevel(r.code).level === "ok").length;
  const issueCount = installed.filter((r) => doctorLevel(r.code).level === "bad").length;

  const summary = document.createElement("div");
  summary.className = "bcc-doctor-summary";
  summary.innerHTML =
    '<div>' +
      '<strong>已检测到 ' + installed.length + ' 个客户端 · ' + okCount + ' 个健康' + (issueCount ? ' · ' + issueCount + ' 个需修复' : '') + '</strong>' +
      '<div style="font-size:12px;color:var(--bcc-muted);margin-top:2px">beautiCode ' + esc(state.doctor.version || "") + ' · Node ' + esc(state.doctor.node || "") + ' · ' + esc(state.doctor.platform || "") + '</div>' +
    '</div>' +
    '<span class="bcc-status-pill" data-level="' + (issueCount ? "bad" : "ok") + '">' + (issueCount ? '发现可一键修复项' : '环境状态良好') + '</span>';
  docWrap.appendChild(summary);

  const grid = document.createElement("div");
  grid.className = "bcc-doctor-grid";
  for (const row of rows) {
    const meta = doctorLevel(row.code);
    const ev = row.evidence || {};
    const chips = [
      ev.guardian && ev.guardian !== "unknown" ? "守护:" + (ev.guardian === "running" ? "运行中" : ev.guardian === "not-applicable" ? "插件" : "未运行") : "",
      ev.cdp && ev.cdp !== "unknown" ? "CDP:" + (ev.cdp === "connected" ? "已连" : "未连") : "",
      ev.entry === true || ev.entry === "visible" ? "入口:可见" : ev.entry === false ? "入口:缺失" : "",
      ev.mediaVisible === true ? "壁纸:可见" : ev.mediaVisible === false ? "壁纸:未显示" : "",
      ev.occluded === true ? "遮挡:有" : ev.occluded === false ? "遮挡:无" : "",
    ].filter(Boolean);

    const actions = [];
    const canRepair = CFG.host !== "dsh" || row.host === CFG.host;
    if (canRepair && ["NOT_CONFIGURED", "RUNTIME_MISSING", "RUNTIME_DIFFERENT", "GUARDIAN_FAILED", "INJECTION_FAILED", "RESTORE_FAILED", "CONFIG_INVALID", "UI_CHANGED", "OCCLUDED"].includes(row.code)) {
      actions.push('<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-repair="install-host" data-bcc-host="' + esc(row.host) + '">一键修复配置</button>');
    }
    if (canRepair && ["NOT_RUNNING", "STARTING"].includes(row.code) && row.host !== "dsh") {
      actions.push('<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-repair="quick-launch" data-bcc-host="' + esc(row.host) + '">背景版启动</button>');
    }
    if (row.code === "MEDIA_MISSING") {
      actions.push('<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-jump-missing="true">去主题库重连</button>');
    }
    if (canRepair && !["NOT_INSTALLED", "UNSUPPORTED", "NOT_CONFIGURED", "CLIENT_CDP_DISABLED"].includes(row.code)) {
      actions.push('<button type="button" class="bcc-btn bcc-btn-sm" data-bcc-repair="backup" data-bcc-host="' + esc(row.host) + '">备份配置</button>');
    }
    if (row.code === "UNVERIFIED") {
      actions.push('<button type="button" class="bcc-btn bcc-btn-sm" data-bcc-act="doctor-refresh">重新体检</button>');
    }

    const card = document.createElement("article");
    card.className = "bcc-doc-card";
    card.dataset.currentHost = String(row.host === CFG.host);
    card.innerHTML =
      '<div class="bcc-doc-head">' +
        '<div class="bcc-doc-name"><span>' + esc(CFG.hostLabels[row.host] || row.host) + '</span>' + (row.host === CFG.host ? '<span class="bcc-host-pill">当前宿主</span>' : '') + '</div>' +
        '<span class="bcc-status-pill" data-level="' + meta.level + '">' + esc(meta.label) + ' · ' + esc(row.code) + '</span>' +
      '</div>' +
      '<p class="bcc-doc-reason">' + esc(row.reason) + '</p>' +
      '<p class="bcc-doc-advice">' + esc(row.advice) + '</p>' +
      (chips.length ? '<div class="bcc-evidence">' + chips.map((c) => '<span class="bcc-tag">' + esc(c) + '</span>').join("") + '</div>' : '') +
      (actions.length ? '<div class="bcc-doc-actions">' + actions.join("") + '</div>' : '');
    grid.appendChild(card);
  }
  docWrap.appendChild(grid);
}

function renderOnline() {
  onlineWrap.textContent = "";
  const banner = document.createElement("div");
  banner.className = "bcc-banner";
  banner.innerHTML = '<span>独立外部皮肤查找源（hnnulwh.cn），与本地「我的主题库」完全隔离，互不影响。</span>';
  onlineWrap.appendChild(banner);
  if (state.onlineState === "loading") {
    const el = document.createElement("div");
    el.className = "bcc-empty";
    el.innerHTML = '<strong>正在连接外部皮肤站…</strong><span>最多等待 30 秒，超时自动停止，不会阻塞本地功能。</span>';
    onlineWrap.appendChild(el);
    return;
  }
  if (state.onlineError) {
    const el = document.createElement("div");
    el.className = "bcc-empty";
    el.innerHTML = '<strong>外部皮肤站当前不可达</strong><span>' + esc(state.onlineError) + '</span>';
    onlineWrap.appendChild(el);
    return;
  }
  if (!state.onlineSkins.length) {
    const el = document.createElement("div");
    el.className = "bcc-empty";
    el.innerHTML = '<strong>外部目录暂无匹配皮肤</strong><span>可以直接回到「我的主题库」使用本地壁纸。</span>';
    onlineWrap.appendChild(el);
    return;
  }
  const grid = document.createElement("div");
  grid.className = "bcc-grid";
  for (const skin of state.onlineSkins) {
    const card = document.createElement("article");
    card.className = "bcc-card";
    card.innerHTML =
      '<div class="bcc-thumb"><div class="bcc-thumb-fallback"><span style="font-size:20px">' + (skin.type === "video" ? "▶" : "▣") + '</span><span>' + esc(skin.type === "video" ? "在线视频" : "在线图片") + '</span></div></div>' +
      '<div class="bcc-card-body">' +
        '<h3 class="bcc-card-title" title="' + esc(skin.name) + '">' + esc(skin.name) + '</h3>' +
        '<div class="bcc-card-actions">' +
          (state.onlineCanInstall
            ? '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-bcc-online-install="' + esc(skin.id) + '">下载并应用</button>'
            : '<span class="bcc-tag">当前环境暂不支持应用内安装</span>') +
        '</div>' +
      '</div>';
    grid.appendChild(card);
  }
  onlineWrap.appendChild(grid);
}

let librarySeq = 0;
let doctorSeq = 0;
let onlineSeq = 0;
let onlineAbort = null;
let doctorAbort = null;

function replaceDiagnosis(report) {
  doctorSeq += 1;
  doctorAbort?.abort();
  state.doctor = report;
  state.doctorReportText = "";
}

async function schedulePostRepairRecheck(follow = true) {
  if (CFG.host === "dsh" || disposed || root.hidden) return;
  const seq = ++repairSeq;
  clearTimeout(repairTimer);
  const line = root.querySelector("[data-bcc-receipt]");
  const poll = () => { repairTimer = setTimeout(() => void schedulePostRepairRecheck(true), 4000); };
  try {
    const { receipt } = await callRpc("repair-status", {}, 5000);
    if (seq !== repairSeq || disposed || root.hidden) return;
    if (!receipt) {
      line.hidden = true;
      if (follow) void loadDoctor(false, true);
      return;
    }
    const labels = { pending:"执行中", ready:"已完成", failed:"失败", "partial-failed":"部分失败",
      "installed-pending-verify":"已安装，待核实", "guardian-not-ready":"守护尚未就绪",
      "client-blocked":"客户端阻止接入", "all-skipped":"全部跳过", unverified:"未收到结果，请重新体检" };
    const rows = (receipt.hosts || []).map(row => (CFG.hostLabels[row.host] || row.host) + " " + row.code);
    line.textContent = "上次后台修复（" + new Date(receipt.at).toLocaleString() + "）" +
      (labels[receipt.state] || "待核实") + (rows.length ? " · " + rows.join("、") : "");
    line.hidden = false;
    if (receipt.state === "pending") poll();
    else if (follow) void loadDoctor(false, true);
  } catch {
    if (seq !== repairSeq || disposed || root.hidden || !follow) return;
    line.hidden = false;
    line.textContent = "暂时无法获取后台修复结果，将在重连后重新查询。";
    poll();
  }
}

async function loadLibrary() {
  const seq = ++librarySeq;
  try {
    const res = await callRpc("library", { scope: state.scope }, 15000);
    if (seq !== librarySeq || disposed || root.hidden) return;
    state.themes = Array.isArray(res.themes) ? res.themes : [];
    state.supportsSnapshots = Boolean(res.supportsSnapshots);
    renderLibrary();
  } catch (error) {
    if (seq !== librarySeq || disposed || root.hidden) return;
    setToast(error.message || "读取主题库失败。", "error");
  }
}

async function loadDoctor(silent = false, force = false) {
  const seq = ++doctorSeq;
  if (doctorAbort) {
    try { doctorAbort.abort(); } catch {}
  }
  const ac = new AbortController();
  doctorAbort = ac;
  if (!silent) {
    state.doctor = null;
    state.doctorReportText = "";
    renderDoctor();
    setToast("正在体检全部 6 个宿主…");
  }
  try {
    const res = await callRpc("doctor", { force }, 50000, ac.signal);
    if (seq !== doctorSeq || disposed || root.hidden) return;
    state.doctor = res.report || null;
    state.doctorReportText = res.text || "";
    updateHealthDot();
    if (state.tab === "doctor") renderDoctor();
    if (!silent) setToast("体检完成。", "ok");
  } catch (error) {
    if (seq !== doctorSeq || disposed || root.hidden) return;
    if (!silent) {
      docWrap.innerHTML = '<div class="bcc-empty"><strong>诊断服务暂不可用</strong><span>' + esc(error.message) + '</span></div>';
      setToast(error.message || "诊断失败。", "error");
    }
  } finally {
    if (doctorAbort === ac) doctorAbort = null;
  }
}

async function loadOnline() {
  const seq = ++onlineSeq;
  if (onlineAbort) {
    try { onlineAbort.abort(); } catch {}
  }
  const ac = new AbortController();
  onlineAbort = ac;
  state.onlineLoaded = true;
  state.onlineState = "loading";
  state.onlineError = "";
  renderOnline();
  try {
    const res = await callRpc("online-catalog", { q: onlineInput.value.trim(), type: state.onlineType }, 32000, ac.signal);
    if (seq !== onlineSeq || disposed || root.hidden) return;
    state.onlineSkins = Array.isArray(res.skins) ? res.skins : [];
    state.onlineCanInstall = res.canInstall !== false;
    state.onlineState = "ready";
    renderOnline();
  } catch (error) {
    if (seq !== onlineSeq || disposed || root.hidden) return;
    state.onlineSkins = [];
    state.onlineState = "error";
    state.onlineError = error.message || "无法连接外部皮肤站，不影响本地主题库使用。";
    renderOnline();
  } finally {
    if (onlineAbort === ac) onlineAbort = null;
  }
}

function switchTab(next) {
  state.tab = next;
  for (const btn of root.querySelectorAll("[data-bcc-tab]")) {
    const active = btn.dataset.bccTab === next;
    if (btn.getAttribute("role") === "tab") btn.setAttribute("aria-selected", String(active));
    else btn.setAttribute("aria-pressed", String(active));
  }
  for (const pane of root.querySelectorAll("[data-bcc-pane]")) {
    pane.hidden = pane.dataset.bccPane !== next;
  }
  if (next === "library") renderLibrary();
  if (next === "doctor") {
    if (!state.doctor) void loadDoctor(false);
    else renderDoctor();
  }
  if (next === "online" && !state.onlineLoaded) void loadOnline();
}

function openSubmodal(html, onBind) {
  submodal.innerHTML = '<div class="bcc-subcard">' + html + '</div>';
  submodal.hidden = false;
  const closeSub = () => { submodal.hidden = true; submodal.textContent = ""; };
  submodal.onclick = (e) => { if (e.target === submodal) closeSub(); };
  onBind(submodal.querySelector(".bcc-subcard"), closeSub);
}

function openEditModal(theme) {
  // Match the desktop Manager's quoted tag grammar, including doubled quotes.
  const originalTags = (theme.tags || []).map((tag) =>
    /[，,"\\s]/u.test(tag) ? '"' + tag.replaceAll('"', '""') + '"' : tag).join(", ");
  openSubmodal(
    '<h3>编辑主题信息</h3>' +
    '<label class="bcc-field"><span>主题名称</span><input type="text" data-sub-name maxlength="80" value="' + esc(theme.name) + '" /></label>' +
    '<label class="bcc-field"><span>标签（空格或逗号分隔，多词标签用双引号）</span><input type="text" data-sub-tags value="' + esc(originalTags) + '" placeholder="例如：二次元, 夜景, 护眼" /></label>' +
    '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-cancel>取消</button><button type="button" class="bcc-btn bcc-btn-primary" data-sub-save>保存修改</button></div>',
    (card, closeSub) => {
      const nameInput = card.querySelector("[data-sub-name]");
      const tagsInput = card.querySelector("[data-sub-tags]");
      card.querySelector("[data-sub-cancel]").onclick = closeSub;
      card.querySelector("[data-sub-save]").onclick = async () => {
        const name = nameInput.value.trim();
        if (!name) { setToast("主题名不能为空。", "error"); nameInput.focus(); return; }
        const patch = { host: theme.host, themeId: theme.id, name };
        if (tagsInput.value !== originalTags) {
          const tokens = tagsInput.value.match(/"(?:[^"]|"")*"|[^,，\\s]+/gu) || [];
          const tags = [...new Set(tokens.map((t) => t.length >= 2 && t.startsWith('"') && t.endsWith('"')
            ? t.slice(1,-1).replaceAll('""','"') : t).map((t) => t.trim()).filter(Boolean))];
          if (tags.length > 12) { setToast("最多 12 个标签。", "error"); tagsInput.focus(); return; }
          patch.tags = tags;
        }
        await runBusy("正在保存主题信息…", async () => {
          await callRpc("edit", patch);
          closeSub();
          setToast("已更新「" + name + "」。", "ok");
          await loadLibrary();
        });
      };
      nameInput.focus();
      nameInput.select();
    },
  );
}

async function openSnapshotsModal() {
  const session = modalSession;
  await runBusy("正在查询可恢复主题快照…", async () => {
    const res = await callRpc("snapshots", { host: CFG.host }, 15000);
    if (disposed || root.hidden || session !== modalSession) return;
    const list = Array.isArray(res.snapshots) ? res.snapshots : [];
    openSubmodal(
      '<h3>回收站（可恢复已删除主题）</h3>' +
      (list.length
        ? '<div style="display:flex;flex-direction:column;gap:8px;max-height:280px;overflow:auto">' +
          list.map((snap) => {
            const themes = Array.isArray(snap.themes) ? snap.themes : [];
            const restorable = themes.filter((t) => t.restorable !== false);
            const label = restorable.length
              ? "可恢复 " + restorable.length + " 项：" + restorable.map((t) => t.name || t.id).join("、")
              : themes.length
                ? "全部已存在（共 " + themes.length + " 项，不会覆盖）"
                : "包含 " + (snap.count ?? 0) + " 个主题";
            return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid var(--bcc-border);border-radius:10px">' +
              '<div style="min-width:0"><div style="font-weight:600;font-size:12.5px">' + esc(snap.snapshot) + '</div><div style="font-size:11px;color:var(--bcc-muted)">' + esc(label) + '</div></div>' +
              '<button type="button" class="bcc-btn bcc-btn-primary bcc-btn-sm" data-sub-recover="' + esc(snap.snapshot) + '">恢复</button>' +
            '</div>';
          }).join("") + '</div>'
        : '<p style="margin:4px 0;color:var(--bcc-muted);font-size:12.5px">当前没有可恢复的历史快照（新版不再自动保留常驻快照，仅展示本机已有的旧版恢复快照）。</p>') +
      '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-close>关闭</button></div>',
      (card, closeSub) => {
        card.querySelector("[data-sub-close]").onclick = closeSub;
        card.addEventListener("click", async (ev) => {
          const btn = ev.target.closest("[data-sub-recover]");
          if (!btn) return;
          const snapshot = btn.dataset.subRecover;
          closeSub();
          await runBusy("正在恢复已删除主题…", async () => {
            const out = await callRpc("recover", { host: CFG.host, snapshot }, 30000);
            if (out?.diagnosis) { replaceDiagnosis(out.diagnosis); updateHealthDot(); if (state.tab === "doctor") renderDoctor(); }
            setToast(out.message || "已恢复主题。", out?.noChange ? "info" : "ok");
            await loadLibrary();
          });
        });
      },
    );
  });
}

async function importFlow(kind) {
  const session = modalSession;
  await runBusy("正在打开系统文件选择器…", async () => {
    const picked = await callRpc("pick", { kind }, 0);
    if (disposed || root.hidden || session !== modalSession) return;
    if (picked?.cancelled) {
      setToast("已取消文件选择。");
      return;
    }
    if (picked?.applied) {
      setToast(picked.message || "已导入并应用背景。", "ok");
      await loadLibrary();
      document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
      return;
    }
    openSubmodal(
      '<h3>保存为本地皮肤主题</h3>' +
      '<p style="margin:0;font-size:12px;color:var(--bcc-muted);overflow-wrap:anywhere">' + esc(picked.fileName || "") + '</p>' +
      '<label class="bcc-field"><span>主题名称</span><input type="text" data-sub-name maxlength="80" value="' + esc(picked.suggestedName || "新主题") + '" /></label>' +
      '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-cancel>取消</button><button type="button" class="bcc-btn bcc-btn-primary" data-sub-save>保存并立即应用</button></div>',
      (card, closeSub) => {
        const input = card.querySelector("[data-sub-name]");
        card.querySelector("[data-sub-cancel]").onclick = closeSub;
        const submit = async () => {
          const themeName = input.value.trim();
          if (!themeName) { setToast("请先输入主题名称。", "error"); input.focus(); return; }
          closeSub();
          await runBusy("正在保存并应用「" + themeName + "」…", async () => {
            const res = await callRpc("import-selected", { selectionId: picked.selectionId, themeName }, 60000);
            setToast(res.message || "已应用新背景。", "ok");
            await loadLibrary();
            document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
          });
        };
        card.querySelector("[data-sub-save]").onclick = submit;
        input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
        input.focus();
        input.select();
      },
    );
  });
}

async function runBusy(message, fn) {
  if (state.busy) return;
  state.busy = true;
  root.dataset.bccBusy = "true";
  const disabledBtns = [];
  for (const btn of root.querySelectorAll("button:not([data-bcc-act='close'])")) {
    if (!btn.disabled) {
      btn.disabled = true;
      disabledBtns.push(btn);
    }
  }
  setToast(message);
  try {
    await fn();
  } catch (error) {
    const payload = error && typeof error === "object" && error.payload && typeof error.payload === "object"
      ? error.payload
      : null;
    if (payload?.diagnosis) {
      replaceDiagnosis(payload.diagnosis);
      updateHealthDot();
      renderDoctor();
    }
    if (payload?.reconnecting) {
      schedulePostRepairRecheck();
    }
    if (payload?.applied === true) {
      void loadLibrary();
    }
    setToast(error instanceof Error ? error.message : String(error), "error");
  } finally {
    state.busy = false;
    delete root.dataset.bccBusy;
    for (const btn of disabledBtns) {
      if (btn.isConnected) btn.disabled = false;
    }
  }
}

searchInput.addEventListener("input", () => {
  state.query = searchInput.value;
  renderLibrary();
}, { signal: aborter.signal });

onlineInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); void loadOnline(); }
}, { signal: aborter.signal });

root.addEventListener("click", (ev) => {
  if (ev.target === root) { close(); return; }
  const tabBtn = ev.target.closest("[data-bcc-tab]");
  if (tabBtn) { switchTab(tabBtn.dataset.bccTab); return; }
  const filterBtn = ev.target.closest("[data-bcc-filter]");
  if (filterBtn) {
    state.filter = filterBtn.dataset.bccFilter;
    for (const c of root.querySelectorAll("[data-bcc-filter]")) c.dataset.active = String(c === filterBtn);
    renderLibrary();
    return;
  }
  const scopeBtn = ev.target.closest("[data-bcc-scope]");
  if (scopeBtn) {
    state.scope = scopeBtn.dataset.bccScope;
    for (const c of root.querySelectorAll("[data-bcc-scope]")) c.dataset.active = String(c === scopeBtn);
    void loadLibrary();
    return;
  }
  const onlineTypeBtn = ev.target.closest("[data-bcc-online-type]");
  if (onlineTypeBtn) {
    state.onlineType = onlineTypeBtn.dataset.bccOnlineType || "";
    for (const c of root.querySelectorAll("[data-bcc-online-type]")) c.dataset.active = String(c === onlineTypeBtn);
    void loadOnline();
    return;
  }
  const actBtn = ev.target.closest("[data-bcc-act]");
  if (actBtn) {
    const act = actBtn.dataset.bccAct;
    if (act === "close") close();
    else if (act === "back-library") switchTab("library");
    else if (act === "import-image") void importFlow("image");
    else if (act === "import-video") void importFlow("video");
    else if (act === "clear-bg") {
      void runBusy("正在清除当前背景…", async () => {
        const res = await callRpc("clear", {}, 30000);
        setToast(res.message || "已清除背景。", "ok");
        await loadLibrary();
        document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
      });
    } else if (act === "snapshots") void openSnapshotsModal();
    else if (act === "doctor-refresh") void loadDoctor(false, true);
    else if (act === "doctor-copy") {
      const text = state.doctorReportText || JSON.stringify(state.doctor || {}, null, 2);
      navigator.clipboard?.writeText?.(text).then(
        () => setToast("已复制脱敏诊断报告到剪贴板。", "ok"),
        () => setToast("剪贴板不可用，请重试。", "error"),
      );
    } else if (act === "repair-all") {
      void runBusy("正在一键配置并修复本机全部已安装宿主…", async () => {
        const res = await callRpc("repair", { action: "install-all" }, 120000);
        if (res.diagnosis) { replaceDiagnosis(res.diagnosis); updateHealthDot(); renderDoctor(); }
        setToast(res.message || "已完成一键配置。", res.reconnecting || res.warnings?.length ? "info" : "ok");
        if (res.reconnecting) {
          schedulePostRepairRecheck();
        }
      });
    } else if (act === "online-retry") void loadOnline();
    return;
  }
  const applyBtn = ev.target.closest("[data-bcc-apply]");
  if (applyBtn) {
    const themeId = applyBtn.dataset.bccApply;
    const host = applyBtn.dataset.bccHost;
    void runBusy("正在切换背景…", async () => {
      const res = await callRpc("apply", { host, themeId }, 60000);
      setToast(res.message || "已切换背景。", "ok");
      await loadLibrary();
      document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
    });
    return;
  }
  const favBtn = ev.target.closest("[data-bcc-fav]");
  if (favBtn) {
    const themeId = favBtn.dataset.bccFav;
    const host = favBtn.dataset.bccHost;
    const nextFav = favBtn.getAttribute("aria-pressed") !== "true";
    void runBusy("正在更新收藏状态…", async () => {
      await callRpc("edit", { host, themeId, favorite: nextFav }, 15000);
      setToast(nextFav ? "已加入收藏。" : "已取消收藏。", "ok");
      await loadLibrary();
    });
    return;
  }
  const editBtn = ev.target.closest("[data-bcc-edit]");
  if (editBtn) {
    const theme = state.themes.find((t) => t.id === editBtn.dataset.bccEdit && t.host === editBtn.dataset.bccHost);
    if (theme) openEditModal(theme);
    return;
  }
  const delBtn = ev.target.closest("[data-bcc-del]");
  if (delBtn) {
    const theme = state.themes.find((t) => t.id === delBtn.dataset.bccDel && t.host === delBtn.dataset.bccHost);
    if (!theme) return;
    openSubmodal(
      '<h3>删除本地主题</h3>' +
      '<p style="margin:0;font-size:13px;color:var(--bcc-muted)">确定删除「' + esc(theme.name) + '」？本地引用的原始壁纸文件不会被删除。</p>' +
      '<div class="bcc-subactions"><button type="button" class="bcc-btn" data-sub-cancel>取消</button><button type="button" class="bcc-btn bcc-btn-danger" data-sub-confirm>确认删除</button></div>',
      (card, closeSub) => {
        card.querySelector("[data-sub-cancel]").onclick = closeSub;
        card.querySelector("[data-sub-confirm]").onclick = () => {
          closeSub();
          void runBusy("正在删除主题…", async () => {
            const res = await callRpc("delete", { host: theme.host, themeId: theme.id }, 20000);
            setToast(res.message || "已删除主题。", "ok");
            await loadLibrary();
            document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
          });
        };
      },
    );
    return;
  }
  const relinkBtn = ev.target.closest("[data-bcc-relink]");
  if (relinkBtn) {
    void runBusy("请选择新的本地壁纸文件…", async () => {
      const res = await callRpc("relink", { host: relinkBtn.dataset.bccHost, themeId: relinkBtn.dataset.bccRelink, kind: relinkBtn.dataset.bccKind }, 0);
      if (res?.cancelled) {
        setToast(res.message || "已取消重新关联。");
        return;
      }
      setToast(res.message || "已重新关联文件。", "ok");
      await loadLibrary();
    });
    return;
  }
  const repairBtn = ev.target.closest("[data-bcc-repair]");
  if (repairBtn) {
    const action = repairBtn.dataset.bccRepair;
    const host = repairBtn.dataset.bccHost;
    void runBusy("正在执行修复操作…", async () => {
      const res = await callRpc("repair", { action, host }, 120000);
      if (res.diagnosis) { replaceDiagnosis(res.diagnosis); updateHealthDot(); renderDoctor(); }
      setToast(res.message || "操作完成。", res.reconnecting || res.warnings?.length ? "info" : "ok");
      if (res.reconnecting) {
        schedulePostRepairRecheck();
      }
    });
    return;
  }
  if (ev.target.closest("[data-bcc-jump-missing]")) {
    state.filter = "missing";
    for (const c of root.querySelectorAll("[data-bcc-filter]")) c.dataset.active = String(c.dataset.bccFilter === "missing");
    switchTab("library");
    return;
  }
  const onlineInst = ev.target.closest("[data-bcc-online-install]");
  if (onlineInst) {
    const id = onlineInst.dataset.bccOnlineInstall;
    void runBusy("正在从外部皮肤站下载并应用…", async () => {
      try {
        const res = await callRpc("online-install", { id }, 210000);
        setToast(res.message || "已应用外部皮肤。", "ok");
        await loadLibrary();
        document.dispatchEvent(new CustomEvent("beauticode-gallery-installed"));
      } catch (err) {
        const info = err && typeof err === "object" ? (err.payload || err.data) : null;
        if (info && (info.pendingVerify || info.applied)) {
          void loadLibrary().catch(() => {});
        }
        throw err;
      }
    });
  }
}, { signal: aborter.signal });

document.addEventListener("keydown", (ev) => {
  if (disposed || root.hidden) return;
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (!submodal.hidden) { submodal.hidden = true; submodal.textContent = ""; return; }
    close();
  }
}, { capture: true, signal: aborter.signal });

function open(opts = {}) {
  syncTone();
  state.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  root.hidden = false;
  shell.setAttribute("aria-modal", "true");
  const nextTab = opts?.tab === "doctor" || opts?.tab === "online" ? opts.tab : "library";
  switchTab(nextTab);
  void schedulePostRepairRecheck(false);
  const session = modalSession;
  void loadLibrary().then(() => {
    if (session === modalSession && !disposed && !root.hidden && !state.doctor && nextTab !== "doctor") void loadDoctor(true, false);
  });
  searchInput.focus();
  return true;
}

function close() {
  if (root.hidden) return;
  modalSession += 1;
  repairSeq += 1;
  clearTimeout(repairTimer);
  librarySeq += 1;
  doctorSeq += 1;
  onlineSeq += 1;
  if (onlineAbort) { try { onlineAbort.abort(); } catch {} onlineAbort = null; }
  if (doctorAbort) { try { doctorAbort.abort(); } catch {} doctorAbort = null; }
  if (state.onlineState === "loading") {
    state.onlineLoaded = false;
    state.onlineState = "idle";
  }
  cancelInFlightPreviews();
  submodal.hidden = true;
  submodal.textContent = "";
  shell.removeAttribute("aria-modal");
  root.hidden = true;
  const target = state.returnFocus;
  state.returnFocus = null;
  if (target && target.isConnected) target.focus();
}

window.BeauticodeControlCenter = {
  open,
  close,
  isOpen: () => !root.hidden,
  refresh: () => loadLibrary(),
};

window.__beauticodeControlCenterDispose = () => {
  disposed = true;
  modalSession += 1;
  repairSeq += 1;
  clearTimeout(repairTimer);
  librarySeq += 1;
  doctorSeq += 1;
  onlineSeq += 1;
  if (onlineAbort) { try { onlineAbort.abort(); } catch {} onlineAbort = null; }
  if (doctorAbort) { try { doctorAbort.abort(); } catch {} doctorAbort = null; }
  for (const ac of activeFetchAborters) { try { ac.abort(); } catch {} }
  activeFetchAborters.clear();
  aborter.abort();
  for (const [, item] of pending) {
    if (item.timer) clearTimeout(item.timer);
    item.reject(new Error("control-center-disposed"));
  }
  pending.clear();
  cancelInFlightPreviews();
  for (const val of thumbCache.values()) {
    revokeIfBlob(val);
  }
  thumbCache.clear();
  root.remove();
  previewInput.remove();
  style.remove();
  delete window.BeauticodeControlCenter;
  delete window.__beauticodeControlCenterReply;
  delete window.__beauticodeControlCenterDispose;
  delete window.__beauticodeControlCenterRev;
  delete window.__beauticodeControlCenterHost;
};

return "ok";
})();`;
}
