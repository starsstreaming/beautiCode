import { PREVIEW_SCRIPT } from "./control-center-preview.js";
import { VIEWS_SCRIPT } from "./control-center-views.js";
import { ACTIONS_SCRIPT } from "./control-center-actions.js";
import { CONTROL_CENTER_MODAL_CSS } from "./control-center-styles.js";

export const CONTROL_CENTER_BINDING = "__beauticodeControlCenter" as const;
export const CONTROL_CENTER_UI_REV = 13;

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

${PREVIEW_SCRIPT}${VIEWS_SCRIPT}${ACTIONS_SCRIPT}function open(opts = {}) {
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
  const initial = nextTab === "doctor" ? root.querySelector('[data-bcc-pane="doctor"] [data-bcc-act="doctor-refresh"]')
    : nextTab === "online" ? onlineInput : searchInput;
  initial.focus();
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
