/**
 * background-bar.ts — WorkBuddy 侧栏「自定义背景」注入模块（v6 · 宿主菜单项风格）
 *
 * beautiCode 的 WorkBuddy 适配层功能块：payload 字符串由 scripts/wb-cdp-runner.mjs
 * 通过 `Runtime.evaluate` 注入。壁纸与三滑杆由守护落盘 state.json 恢复。
 *
 * UI 交互（v5→v6）：点击「自定义背景」浮出弹窗，复刻宿主用户名菜单（.user-menu-popover
 * 实测配方：portal 到 body、fixed、z-index:1100、宽 320、圆角 16px、0.5px 描边、
 * 双层投影、padding 4px 0、从触发器上方弹出；深 bg rgb(36,36,36) / 浅 html.light 变体）。
 * v6 变更（用户要求）：
 *   - 菜单项**复用宿主类** user-menu-item / user-menu-item-icon（hover 免费继承）
 *   - **无小字注释**：每项只有「图标 + 标题 + 右侧控件」
 *   - **每项之间都有分隔线**（复用宿主 user-menu-separator）
 *   - 每项前有同风格小图标：16×16、currentColor、1.3 圆头描边（与侧栏条目图标同族）
 *
 * 视频显示协议（不可动）：契约 poster-first —— video 默认 opacity:0，须 <html> 带
 *   data-bc-active=true + data-bc-media=video + data-bc-video-ready=true（首帧呈现）才显示；
 *   此时 img display:none（视频压过图片的层级设计）。
 *
 * 文件选择（跨系统）：面板发 __bcPickRequest，守护开系统原生选择器
 *   （macOS osascript / Windows PowerShell -STA / Linux zenity→kdialog），
 *   路径经 CDP DOM.setFileInputFiles 塞回隐藏 input → change → blob: URL。
 *
 * 真实锚点（CDP 探查运行时 DOM）：.conversation-list / .conversation-list-tabs /
 *   .conversation-list-tab-button；asar 里的 cb-sidebar-nav 当前视图不渲染，不可用作选择器。
 */

import { ensureBackgroundStage, observeWallpaperReadiness } from './background-stage.js';
import { LIGHT_THEME_ROOT } from './theme-selectors.js';

/** 注入节点共用的 data-bc-injected 值。 */
import { IMAGE_EXTENSIONS, SKIN_ID_PATTERN, VIDEO_EXTENSIONS } from "@beauticode/core";

export const BACKGROUND_BAR_STYLE_ID = 'beauticode-workbuddy-bg';

/**
 * payload 世代戳：每次改 payload 内容时递增。守卫用它判断页面上的注入
 * 是否为「当前代」——旧代按钮的闭包攥着已分离的节点引用，必须全拆重建。
 */
export const BACKGROUND_BAR_VERSION = 'v10.17';

/** 注入 IIFE 字符串；幂等（守卫同时校验 entry 是否仍在 DOM，侧栏收起/重挂后可重建）。 */
export const BACKGROUND_BAR_INJECTION: string = (function () {
  return `(function () {
var BC = ${JSON.stringify(BACKGROUND_BAR_STYLE_ID)};
var BUILD = ${JSON.stringify(BACKGROUND_BAR_VERSION)};
${ensureBackgroundStage.toString()}
${observeWallpaperReadiness.toString()}

var list = document.querySelector('.conversation-list');
var tabs = list && list.querySelector('.conversation-list-tabs');
if (!list || !tabs) return 'no-list-found';

// ── 幂等守卫（版本感知）：「存在」不等于「健康」——旧代 payload 装的按钮，
//    闭包里攥着已被新版重装删掉的节点引用（点它 = 对空气开关，实测踩过）。
//    所以必须校验 <html> 上的版本戳；版本不符/节点缺失 → 全拆重建（舞台与媒体保留）。
var verAlive = document.documentElement.getAttribute('data-bc-bg-ver');
var entryAlive = document.getElementById(BC + '-entry');
var panelAlive = document.getElementById(BC + '-panel');
if (window.__bcBackgroundDemoInstalled && verAlive === BUILD && entryAlive && panelAlive) {
  window.__bcEnsureWallpaperStage();
  return 'already-installed';
}
if (window.__bcDisposeBar) window.__bcDisposeBar(true);
else if (window.__bcCancelPendingMedia) window.__bcCancelPendingMedia();
var barEvents = new AbortController(), focusTimer, settlingTimer, ownedStage;
window.__bcEnsureWallpaperStage = stageEl;
var retainedVideo = stageEl().querySelector('video.bc-media');
if (retainedVideo && !retainedVideo.__bcStopEnergy) retainedVideo.__bcStopEnergy = bindSmartEnergy(retainedVideo);
window.__bcBackgroundDemoInstalled = true;

// 全拆：入口/面板/样式（含重复安装产生的多份同 id 节点）；舞台与媒体保留
document.querySelectorAll(
  '[id="' + BC + '-entry"],[id="' + BC + '-panel"],[id="' + BC + '-style"]'
).forEach(function (n) { n.remove(); });
document.querySelectorAll('[data-bc-injected="' + BC + '"]').forEach(function (n) {
  if (n.closest('#beauticode-bg-stage')) return;
  if (n.tagName === 'IMG' || n.tagName === 'VIDEO') return;
  n.remove();
});

// ── 样式：舞台协议层 + 弹窗表面（宿主 popover 配方） ──
var styleEl = document.createElement('style');
styleEl.id = BC + '-style';
styleEl.setAttribute('data-bc-injected', BC);
styleEl.textContent = [
  '#beauticode-bg-stage{background-color:#101114}',
  // 蒙版：!important 压过契约的字面量规则（html:root 前缀特异性更高，不用 !important 赢不了）；
  // 颜色跟主题（深=黑纱 / 浅=白纱），浓度由滑杆驱动的 --bc-scrim-val 控制；
  // 未动滑杆时回落到主题默认——浅色 0.48 与 codex 的出厂白纱一致（浅色下可读性靠它，不靠面板白底）
  'html:root #beauticode-bg-stage::after{background:rgba(0,0,0,var(--bc-scrim-val,0)) !important}',
  'html.light #beauticode-bg-stage::after{background:rgba(255,255,255,var(--bc-scrim-val,0.48)) !important}',
  '#beauticode-bg-stage .bc-media{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}',
  'html[data-bc-bg-blur] #beauticode-bg-stage .bc-media{filter:blur(var(--bc-bg-blur,0px))}',
  // 弹窗表面（宿主 popover 配方实测值，深/浅两套）
  '.beauticode-popover{position:fixed;z-index:1100;width:320px;max-height:min(600px,calc(100vh - 90px));overflow-y:auto;overflow-x:hidden;' +
    'padding:4px 0;border-radius:16px;background:rgb(36,36,36);color:rgba(228,228,228,.92);' +
    'box-shadow:color(srgb 0 0 0/.4) 0 24px 48px -8px,color(srgb 0 0 0/.3) 0 6px 12px -4px;' +
    'outline:.5px solid rgba(255,255,255,.14);outline-offset:-.5px;' +
    'font:15px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;display:none}',
  'html.light .beauticode-popover{background:rgb(252,252,252);color:rgba(28,28,30,.92);' +
    'box-shadow:color(srgb 0 0 0/.14) 0 24px 48px -8px,color(srgb 0 0 0/.1) 0 6px 12px -4px;' +
    'outline-color:rgba(0,0,0,.1)}',
  // 菜单项（复用宿主 user-menu-item / user-menu-item-icon / user-menu-separator）
  '.beauticode-popover,.beauticode-popover *{box-sizing:border-box}',
  '.beauticode-popover .user-menu-item{display:flex;align-items:center;gap:10px;width:100%;padding:8px 16px;margin:0}',
  '.beauticode-popover .user-menu-item:hover{background:rgba(255,255,255,.06)}',
  'html.light .beauticode-popover .user-menu-item:hover{background:rgba(0,0,0,.05)}',
  '.beauticode-popover .user-menu-item-icon{display:flex;flex:none;color:inherit;opacity:.9}',
  '.beauticode-popover .user-menu-item-icon svg{width:16px;height:16px;display:block}',
  '.beauticode-popover .bc-title{flex:1;font-size:13px;font-weight:500;min-width:0}',
  '.beauticode-popover .bc-ctl{flex:none;display:flex;align-items:center;gap:6px;max-width:60%}',
  '.beauticode-popover .bc-sliderval{min-width:2.6em;font-size:11px;opacity:.62;text-align:right;font-variant-numeric:tabular-nums}',
  '.beauticode-popover input[type=range]{width:96px;max-width:100%;accent-color:currentColor;cursor:pointer}',
  '.beauticode-popover .bc-pill{padding:4px 11px;border-radius:999px;border:1px solid rgba(255,255,255,.14);' +
    'background:rgba(255,255,255,.08);color:inherit;font:12px inherit;cursor:pointer;white-space:nowrap}',
  '.beauticode-popover .bc-pill:hover{background:rgba(255,255,255,.15)}',
  'html.light .beauticode-popover .bc-pill{border-color:rgba(0,0,0,.16);background:rgba(0,0,0,.06)}',
  'html.light .beauticode-popover .bc-pill:hover{background:rgba(0,0,0,.12)}',
  '.beauticode-popover .bc-lock{font:10px ui-monospace,monospace;opacity:.65;border:1px solid currentColor;border-radius:999px;padding:3px 9px;white-space:nowrap}',
        // 皮肤中心浮窗（DSH gallery 对齐；配色/字体/圆角与弹窗同族）
  '.beauticode-gal{position:fixed;inset:0;z-index:3000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55)}',
  '.beauticode-gal[hidden]{display:none}',
  '.beauticode-gal .bcg-panel{width:min(880px,calc(100vw - 32px));height:min(640px,calc(100vh - 32px));display:flex;flex-direction:column;border-radius:20px;background:rgb(36,36,36);color:rgba(228,228,228,.92);outline:.5px solid rgba(255,255,255,.14);overflow:hidden;font:15px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}',
  'html.light .beauticode-gal .bcg-panel{background:rgb(252,252,252);color:rgba(28,28,30,.92);outline-color:rgba(0,0,0,.1)}',
  '.beauticode-gal .bcg-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:.5px solid rgba(255,255,255,.12)}',
  'html.light .beauticode-gal .bcg-head{border-bottom-color:rgba(0,0,0,.1)}',
  '.beauticode-gal .bcg-head h2{margin:0;font-size:15px;font-weight:500}',
  '.beauticode-gal .bcg-head input,.beauticode-gal .bcg-head select{height:30px;padding:0 8px;border:.5px solid rgba(255,255,255,.14);border-radius:10px;background:rgba(255,255,255,.08);color:inherit;font:inherit;font-size:13px}',
  '.beauticode-gal .bcg-head input:focus,.beauticode-gal .bcg-head select:focus{outline:none;box-shadow:0 0 0 2px rgba(255,255,255,.2)}',
  'html.light .beauticode-gal .bcg-head input,html.light .beauticode-gal .bcg-head select{background:rgba(0,0,0,.05);border-color:rgba(0,0,0,.14)}',
  '.beauticode-gal .bcg-grid{flex:1;overflow:auto;padding:12px;display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px;align-content:start}',
  '.beauticode-gal .bcg-card{border:.5px solid rgba(255,255,255,.14);border-radius:14px;overflow:hidden;background:rgba(255,255,255,.04);color:inherit;text-align:left;cursor:pointer;padding:0;font:inherit}',
  '.beauticode-gal .bcg-card:hover{background:rgba(255,255,255,.09)}',
  'html.light .beauticode-gal .bcg-card{background:rgba(0,0,0,.03)}',
  'html.light .beauticode-gal .bcg-card:hover{background:rgba(0,0,0,.07)}',
  '.beauticode-gal .bcg-card img,.beauticode-gal .bcg-card video{width:100%;aspect-ratio:16/10;object-fit:cover;display:block;background:rgb(24,24,24)}',
  '.beauticode-gal .bcg-card span{display:block;padding:8px 10px;font-size:13px}',
  '.beauticode-gal .bcg-msg,.beauticode-gal .bcg-foot{padding:0 14px 12px;color:rgba(228,228,228,.55);font-size:12px;line-height:18px}',
  'html.light .beauticode-gal .bcg-msg,html.light .beauticode-gal .bcg-foot{color:rgba(28,28,30,.55)}',
  '.beauticode-gal .bcg-foot a{color:inherit}',
  '.beauticode-gal .bcg-close{margin-left:auto;height:30px;padding:0 12px;border:.5px solid rgba(255,255,255,.14);border-radius:10px;background:rgba(255,255,255,.08);color:inherit;font:inherit;font-size:13px;cursor:pointer}',
  '.beauticode-gal .bcg-close:hover{background:rgba(255,255,255,.15)}',
  'html.light .beauticode-gal .bcg-close{background:rgba(0,0,0,.05);border-color:rgba(0,0,0,.14)}',
  // 主题命名与已保存主题选择：沿用 WorkBuddy popover 的深浅色配方。
  '.beauticode-theme-dialog{position:fixed;inset:0;z-index:3200;display:grid;place-items:center;padding:24px;background:rgba(0,0,0,.55)}',
  '.beauticode-theme-dialog[hidden]{display:none}',
  '.beauticode-theme-card{display:flex;flex-direction:column;gap:12px;width:min(420px,calc(100vw - 48px));max-height:min(600px,calc(100vh - 48px));padding:18px;border-radius:18px;background:rgb(36,36,36);color:rgba(228,228,228,.92);outline:.5px solid rgba(255,255,255,.14);box-shadow:color(srgb 0 0 0/.4) 0 24px 48px -8px;font:15px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}',
  'html.light .beauticode-theme-card{background:rgb(252,252,252);color:rgba(28,28,30,.92);outline-color:rgba(0,0,0,.1)}',
  '.beauticode-theme-card h2{margin:0;font-size:16px;font-weight:600}',
  '.beauticode-theme-file,.beauticode-theme-empty,.beauticode-theme-error{margin:0;font-size:12px;line-height:18px;opacity:.65;overflow-wrap:anywhere}',
  '.beauticode-theme-error{color:#ff8f8f;opacity:1}',
  '.beauticode-theme-card input{height:38px;padding:0 11px;border:.5px solid rgba(255,255,255,.18);border-radius:10px;background:rgba(255,255,255,.08);color:inherit;font:inherit}',
  'html.light .beauticode-theme-card input{background:rgba(0,0,0,.05);border-color:rgba(0,0,0,.16)}',
  '.beauticode-theme-actions{display:flex;justify-content:flex-end;gap:8px}',
  '.beauticode-theme-actions button,.beauticode-theme-row{cursor:pointer;border:.5px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:inherit;font:inherit}',
  '.beauticode-theme-actions button{height:34px;padding:0 13px;border-radius:10px}',
  '.beauticode-theme-actions button[data-theme-confirm]{background:rgba(255,255,255,.16)}',
  'html.light .beauticode-theme-actions button,html.light .beauticode-theme-row{border-color:rgba(0,0,0,.14);background:rgba(0,0,0,.04)}',
  '.beauticode-theme-list{display:flex;flex-direction:column;gap:8px;overflow:auto;min-height:0}',
  '.beauticode-theme-row{display:flex;align-items:center;gap:10px;width:100%;min-height:46px;padding:8px 11px;border-radius:12px;text-align:left}',
  '.beauticode-theme-row:hover{background:rgba(255,255,255,.12)}',
  'html.light .beauticode-theme-row:hover{background:rgba(0,0,0,.08)}',
  '.beauticode-theme-dot{width:8px;height:8px;border-radius:50%;background:transparent;border:1px solid currentColor;flex:none}',
  '.beauticode-theme-row[data-active="true"] .beauticode-theme-dot{background:#27d7a1;border-color:#27d7a1}',
  '.beauticode-theme-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.beauticode-theme-kind{font-size:11px;opacity:.58}',
].join('').replaceAll('html.light', ${JSON.stringify(LIGHT_THEME_ROOT)});
document.head.appendChild(styleEl);

// ── 侧栏条目 ─────────────────────────────────────────────────────────
var btn = document.createElement('button');
btn.type = 'button';
btn.id = BC + '-entry';
btn.setAttribute('data-bc-injected', BC);
btn.setAttribute('aria-expanded', 'false');
btn.className = 'conversation-list-tab-button conversation-list-tab-button-box';
// 图标对齐宿主 tab 统一风格：16x16 填充式 wb-icon，svg 直接作为按钮首子元素
btn.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 16 16" fill="currentColor" xmlns="http://www.w3.org/2000/svg" width="16" height="16" class="wb-icon" aria-hidden="true"><path fill-rule="evenodd" d="M3.6 2.4h8.8A2.2 2.2 0 0 1 14.6 4.6v6.8a2.2 2.2 0 0 1-2.2 2.2H3.6a2.2 2.2 0 0 1-2.2-2.2V4.6a2.2 2.2 0 0 1 2.2-2.2Zm0 1.4a.8.8 0 0 0-.8.8v6.8c0 .44.36.8.8.8h8.8c.44 0 .8-.36.8-.8V4.6a.8.8 0 0 0-.8-.8H3.6Z"/><circle cx="5.9" cy="6.1" r="1.05"/><path d="M3.9 11.7l2.7-2.8a.9.9 0 0 1 1.3 0l1.05 1.1 1.75-1.95a.9.9 0 0 1 1.34 0l2 2.25v.4H3.9Z"/></svg>');
var labelEl = document.createElement('span');
labelEl.className = 'conversation-list-tab-button-label';
labelEl.textContent = '自定义背景';
btn.appendChild(labelEl);
// 用户要求：放在「更多」前面；找不到则退回末尾
var moreBtn = null;
tabs.querySelectorAll('.conversation-list-tab-button').forEach(function (b) {
  var lbl = b.querySelector('.conversation-list-tab-button-label');
  if (lbl && lbl.textContent.trim() === '更多') moreBtn = b;
});
if (moreBtn) tabs.insertBefore(btn, moreBtn); else tabs.appendChild(btn);

// ── 弹窗（portal 到 body，复刻宿主 popover） ─────────────────────────
var pop = document.createElement('div');
pop.className = 'beauticode-popover';
pop.id = BC + '-panel';
pop.setAttribute('data-bc-injected', BC);
pop.setAttribute('role', 'menu');
pop.setAttribute('aria-label', '背景');

// 菜单项构造：图标（宿主 user-menu-item-icon 槽）+ 标题 + 右侧控件
function iconSvg(inner) {
  return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
}
var ICONS = {
  dim: iconSvg('<circle cx="8" cy="8" r="5.2"/><path d="M8 2.8a5.2 5.2 0 0 1 0 10.4z" fill="currentColor" stroke="none"/>'),
  blur: iconSvg('<path d="M8 2.6c2.5 2.6 3.9 4.4 3.9 6.1a3.9 3.9 0 1 1-7.8 0c0-1.7 1.4-3.5 3.9-6.1z"/>'),
  sound: iconSvg('<path d="M3.2 6.3v3.4h2.1L8.4 12.4V3.6L5.3 6.3H3.2z"/><path d="M10.4 5.6a3.2 3.2 0 0 1 0 4.8"/><path d="M12 4.1a5.3 5.3 0 0 1 0 7.8"/>'),
  media: iconSvg('<rect x="2.4" y="3.4" width="11.2" height="9.2" rx="1.6"/><path d="M2.4 10.2l3-2.6 2.4 2 2.2-2.4 3.2 3"/><circle cx="6.2" cy="6.2" r=".9" fill="currentColor" stroke="none"/>'),
  clear: iconSvg('<path d="M3.1 4.6h9.8"/><path d="M6.3 4.6V3.3h3.4v1.3"/><path d="M4.4 4.6l.6 8h6l.6-8"/><path d="M6.7 6.9v3.8M9.3 6.9v3.8"/>'),
  lock: iconSvg('<path d="M2.8 8 8 5.1 13.2 8 8 10.9z"/><path d="M2.8 10.9 8 13.8 13.2 10.9"/>'),
  store: iconSvg('<path fill-rule="evenodd" d="M8 1.2c1.66 0 3 1.34 3 3v.8h1.9c.66 0 1.2.54 1.2 1.2v6.6c0 1.33-1.08 2.4-2.4 2.4H4.3c-1.32 0-2.4-1.07-2.4-2.4V6.2c0-.66.54-1.2 1.2-1.2H5v-.8c0-1.66 1.34-3 3-3Zm0 1.3c-.94 0-1.7.76-1.7 1.7v.8h3.4v-.8c0-.94-.76-1.7-1.7-1.7Z"/>')
};
function menuItem(iconInner, title, control, clickable) {
  var r = document.createElement('div');
  r.className = 'user-menu-item';
  if (clickable) r.setAttribute('role', 'menuitem');
  var ic = document.createElement('span');
  ic.className = 'user-menu-item-icon';
  ic.innerHTML = iconSvg(iconInner);
  r.appendChild(ic);
  var titleEl = document.createElement('span');
  titleEl.className = 'bc-title';
  titleEl.textContent = title;
  r.appendChild(titleEl);
  if (control) {
    var ctl = document.createElement('span');
    ctl.className = 'bc-ctl';
    ctl.appendChild(control);
    r.appendChild(ctl);
  }
  return r;
}
function pill(text2, act) {
  var b = document.createElement('button');
  b.type = 'button';
  b.className = 'bc-pill';
  b.setAttribute('data-act', act);
  b.textContent = text2;
  return b;
}
function slider(cls, label) {
  var s = document.createElement('input');
  s.type = 'range'; s.className = cls; s.min = '0'; s.max = '100'; s.step = '1';
  s.value = cls === 'bc-dim-slider' ? '49' : '0'; s.setAttribute('aria-label', label);
  return s;
}
function sliderValue() {
  var v = document.createElement('span');
  v.className = 'bc-sliderval';
  v.textContent = '0%';
  return v;
}

// 每项之间都有分隔线（用户要求）
// 控件先声明为外层变量（监听器在后面引用它们——v6 曾因内联进表达式导致
// "dimSlider is not defined"，payload 每次执行即崩、监听器从未挂上）
var dimSlider = slider('bc-dim-slider', '背景阴影');
dimSlider.value = '49';
var dimValue = sliderValue();
dimValue.textContent = '49%';
dimValue.setAttribute('data-id', 'dimValue');
pop.appendChild(menuItem(ICONS.dim, '背景阴影', (function(){ var w = document.createElement('span'); w.style.cssText = 'display:flex;align-items:center;gap:6px'; w.appendChild(dimSlider); w.appendChild(dimValue); return w; })()));
var blurSlider = slider('bc-blur-slider', '背景磨砂');
var blurValue = sliderValue();
blurValue.textContent = '0%';
blurValue.setAttribute('data-id', 'blurValue');
pop.appendChild(menuItem(ICONS.blur, '背景磨砂', (function(){ var w = document.createElement('span'); w.style.cssText = 'display:flex;align-items:center;gap:6px'; w.appendChild(blurSlider); w.appendChild(blurValue); return w; })()));
// 面板透明度滑杆（用户要求移到「背景磨砂」下面，且可调）：
// 'input' 只更新标签；松手（change）才挂请求 —— 守护按新 α 重造覆盖层（字面量必须重生成）
var alphaSlider = slider('bc-alpha-slider', '面板透明度');
var alphaValue = sliderValue();
alphaSlider.value = '100';
alphaValue.textContent = '100%';
alphaValue.setAttribute('data-id', 'alphaValue');
pop.appendChild(menuItem(ICONS.lock, '面板透明度', (function(){ var w = document.createElement('span'); w.style.cssText = 'display:flex;align-items:center;gap:6px'; w.appendChild(alphaSlider); w.appendChild(alphaValue); return w; })()));
var soundBtn = pill('已关', 'sound');
soundBtn.setAttribute('aria-pressed', 'false');
soundBtn.setAttribute('data-id', 'soundBtn');
pop.appendChild(menuItem(ICONS.sound, '声音', soundBtn, true));
pop.appendChild(menuItem(ICONS.media, '导入背景', pill('选择文件', 'media'), true));
var themesBtn = pill('选择', 'themes');
themesBtn.setAttribute('data-id', 'themesBtn');
pop.appendChild(menuItem(ICONS.media, '已保存主题', themesBtn, true));
var capacityWarning = document.createElement('div');
capacityWarning.setAttribute('role', 'alert');
capacityWarning.hidden = true;
pop.appendChild(capacityWarning);
pop.appendChild(menuItem(ICONS.store, '皮肤中心', pill('打开', 'store'), true));
pop.appendChild(menuItem(ICONS.store, '主题库与诊断', pill('打开', 'control-center'), true));
pop.appendChild(menuItem(ICONS.clear, '清除背景', pill('清除', 'clear'), true));

// 隐藏文件输入框（离屏定位；原生选择 → DOM.setFileInputFiles → change → blob）
var fileInput = document.createElement('input');
fileInput.type = 'file';
fileInput.setAttribute('data-id', 'fileInput');
fileInput.accept = ${JSON.stringify([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS].join(','))};
fileInput.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
pop.appendChild(fileInput);
fileInput.addEventListener('change', function (ev) {
  if (ev.target.files && ev.target.files[0]) requestThemeName(ev.target.files[0]);
  ev.target.value = '';
});

document.body.appendChild(pop);

// ── 皮肤中心浮窗（DSH gallery 对齐） ──
var GPORT = parseInt('__BC_GALLERY_PORT__', 10) || 9337;
var GTOKEN = __BC_GALLERY_TOKEN__;
var CENTER_URL = __BC_CENTER_URL__;
// The runner may mount this entry before the gallery listener has selected a
// free port. Keep the entry usable immediately, then update its connection
// details idempotently once the local service is ready.
window.__bcUpdateGalleryConfig = function (next) {
  if (!next || typeof next !== 'object') return false;
  if (Number.isInteger(Number(next.port)) && Number(next.port) > 0) GPORT = Number(next.port);
  if (typeof next.token === 'string' && next.token) GTOKEN = next.token;
  if (typeof next.centerUrl === 'string') CENTER_URL = next.centerUrl;
  if (typeof gal !== 'undefined' && gal && !gal.hidden) galLoad();
  return true;
};
function safeCenterUrl(raw) {
  try {
    var parsed = new URL(String(raw || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch { return ''; }
}
function galleryUrl(pathname, extra) {
  var u = 'http://127.0.0.1:' + GPORT + pathname + '?t=' + encodeURIComponent(GTOKEN);
  if (extra) u += extra;
  return u;
}
var gal = document.createElement('div');
gal.className = 'beauticode-gal';
gal.setAttribute('data-bc-injected', BC);
gal.hidden = true;
gal.innerHTML = '<div class="bcg-panel" role="dialog" aria-modal="true"><div class="bcg-head"><h2>皮肤中心</h2><input class="bcg-q" placeholder="搜索"><select class="bcg-type"><option value="">全部</option><option value="image">图片</option><option value="video">视频</option></select><button type="button" class="bcg-close">关闭</button></div><div class="bcg-grid"></div><p class="bcg-msg"></p><p class="bcg-foot"></p></div>';
document.body.appendChild(gal);
var galGrid = gal.querySelector('.bcg-grid');
var galMsg = gal.querySelector('.bcg-msg');
var galFoot = gal.querySelector('.bcg-foot');
var galBusy = false;
function galRender(list) {
  galGrid.textContent = '';
  list.forEach(function (s2) {
    var card = document.createElement('button');
    card.type = 'button';
    card.className = 'bcg-card';
    card.dataset.id = String(s2.id || '');
    card.dataset.name = String(s2.name || '');
    var media = document.createElement(s2.type === 'video' ? 'video' : 'img');
    if (s2.type === 'video') { media.muted = true; media.preload = 'metadata'; }
    else { media.alt = ''; }
    media.src = galleryUrl('/media', '&id=' + encodeURIComponent(s2.id || ''));
    var span = document.createElement('span');
    span.textContent = s2.name + (s2.type === 'video' ? ' · 视频' : '');
    card.appendChild(media);
    card.appendChild(span);
    galGrid.appendChild(card);
  });
}
function galFootFill() {
  galFoot.textContent = '';
  var href = safeCenterUrl(CENTER_URL);
  if (!href) { galFoot.textContent = '未配置皮肤中心地址。'; return; }
  galFoot.appendChild(document.createTextNode('上传与审核在 '));
  var a = document.createElement('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noreferrer noopener';
  a.textContent = '皮肤中心网站';
  galFoot.appendChild(a);
  galFoot.appendChild(document.createTextNode('。点卡片直接应用到 WorkBuddy。'));
}
function galLoad() {
  galMsg.textContent = '正在读取目录…';
  fetch(galleryUrl('/api/catalog'), { headers: { 'x-beauticode-media-token': GTOKEN } }).then(function (r2) { return r2.json(); }).then(function (d) {
    var q = (gal.querySelector('.bcg-q').value || '').trim();
    var ty = gal.querySelector('.bcg-type').value;
    var list = (d.skins || []).filter(function (s2) { return (!q || s2.name.indexOf(q) >= 0) && (!ty || s2.type === ty); });
    galRender(list);
    galMsg.textContent = list.length ? '' : '目录是空的。';
    galFootFill();
  }).catch(function () {
    galGrid.textContent = '';
    galMsg.textContent = '皮肤中心服务未响应（beautiCode 守护在运行吗？）';
  });
}
function galOpen() { gal.hidden = false; galLoad(); }
function galCloseFn() { gal.hidden = true; }
gal.querySelector('.bcg-close').addEventListener('click', galCloseFn);
gal.addEventListener('click', function (ev) { if (ev.target === gal) galCloseFn(); });
gal.querySelector('.bcg-q').addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); galLoad(); } });
gal.querySelector('.bcg-type').addEventListener('change', function () { galLoad(); });
galGrid.addEventListener('click', function (ev) {
  var card = ev.target.closest('[data-id]');
  if (!card || galBusy) return;
  galBusy = true;
  galMsg.textContent = '正在应用「' + card.dataset.name + '」…';
  fetch(galleryUrl('/apply'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-beauticode-media-token': GTOKEN },
    body: JSON.stringify({ id: card.dataset.id }),
  }).then(function (r2) { return r2.json(); }).then(function (j) {
    galMsg.textContent = j.ok ? '已应用到 WorkBuddy。' : (j.error || '应用失败。');
  }).catch(function () { galMsg.textContent = '应用失败（皮肤中心服务未响应）。'; }).finally(function () { galBusy = false; });
});

// ── 导入命名 + 已保存主题选择 ───────────────────────────────────────
var nameDialog = document.createElement('div');
nameDialog.className = 'beauticode-theme-dialog';
nameDialog.setAttribute('data-bc-injected', BC);
nameDialog.hidden = true;
nameDialog.innerHTML = '<div class="beauticode-theme-card" role="dialog" aria-modal="true" aria-labelledby="bc-theme-name-title"><h2 id="bc-theme-name-title">保存背景主题</h2><p class="beauticode-theme-file"></p><input type="text" maxlength="80" aria-label="主题名称" placeholder="输入主题名称"><p class="beauticode-theme-error" hidden></p><div class="beauticode-theme-actions"><button type="button" data-theme-cancel>取消</button><button type="button" data-theme-confirm>保存并应用</button></div></div>';
document.body.appendChild(nameDialog);
var nameInput = nameDialog.querySelector('input');
var nameFile = nameDialog.querySelector('.beauticode-theme-file');
var nameError = nameDialog.querySelector('.beauticode-theme-error');
var pendingThemeFile = null;
function suggestedThemeName(file) {
  return String(file && file.name || '新背景').replace(/\\.[^.]+$/, '').trim() || '新背景';
}
function cancelThemeName() {
  pendingThemeFile = null;
  window.__bcPendingPickPath = '';
  nameDialog.hidden = true;
}
function requestThemeName(file) {
  pendingThemeFile = file;
  nameFile.textContent = String(file.name || '');
  nameInput.value = suggestedThemeName(file);
  nameError.hidden = true;
  nameError.textContent = '';
  nameDialog.hidden = false;
  closePop();
  clearTimeout(focusTimer);
  focusTimer = setTimeout(function () { nameInput.focus(); nameInput.select(); }, 0);
}
function confirmThemeName() {
  var name = String(nameInput.value || '').trim();
  if (!name) {
    nameError.textContent = '请输入主题名称。';
    nameError.hidden = false;
    nameInput.focus();
    return;
  }
  var file = pendingThemeFile;
  if (!file) { cancelThemeName(); return; }
  var real = String(window.__bcPendingPickPath || '');
  if (!real) {
    nameError.textContent = '无法读取文件路径，请取消后重新选择。';
    nameError.hidden = false;
    return;
  }
  nameDialog.hidden = true;
  pendingThemeFile = null;
  applyBlob(file, name, real);
}
nameDialog.querySelector('[data-theme-cancel]').addEventListener('click', cancelThemeName);
nameDialog.querySelector('[data-theme-confirm]').addEventListener('click', confirmThemeName);
nameInput.addEventListener('keydown', function (ev) {
  if (ev.key === 'Enter') { ev.preventDefault(); confirmThemeName(); }
  else if (ev.key === 'Escape') { ev.preventDefault(); cancelThemeName(); }
});
nameDialog.addEventListener('mousedown', function (ev) { if (ev.target === nameDialog) cancelThemeName(); });

var savedDialog = document.createElement('div');
savedDialog.className = 'beauticode-theme-dialog';
savedDialog.setAttribute('data-bc-injected', BC);
savedDialog.hidden = true;
savedDialog.innerHTML = '<div class="beauticode-theme-card" role="dialog" aria-modal="true" aria-labelledby="bc-saved-title"><h2 id="bc-saved-title">已保存主题</h2><div class="beauticode-theme-list"></div><p class="beauticode-theme-empty" hidden>还没有保存的主题。导入图片或视频后会自动保存。</p><div class="beauticode-theme-actions"><button type="button" data-theme-close>关闭</button></div></div>';
document.body.appendChild(savedDialog);
var savedList = savedDialog.querySelector('.beauticode-theme-list');
var savedEmpty = savedDialog.querySelector('.beauticode-theme-empty');
function themeRows() {
  return Array.isArray(PERSIST && PERSIST.themes) ? PERSIST.themes.filter(function (t) {
    return t && typeof t.id === 'string' && typeof t.name === 'string' && typeof t.path === 'string';
  }) : [];
}
function syncThemesButton() {
  var count = themeRows().length;
  themesBtn.textContent = count ? String(count) + ' 个' : '选择';
}
function renderSavedThemes() {
  var rows = themeRows();
  savedList.textContent = '';
  savedEmpty.hidden = rows.length > 0;
  rows.forEach(function (theme) {
    var row = document.createElement('button');
    row.type = 'button';
    row.className = 'beauticode-theme-row';
    row.dataset.themeId = theme.id;
    row.dataset.active = theme.id === PERSIST.activeThemeId ? 'true' : 'false';
    var dot = document.createElement('span'); dot.className = 'beauticode-theme-dot';
    var title = document.createElement('span'); title.className = 'beauticode-theme-name'; title.textContent = theme.name;
    var kind = document.createElement('span'); kind.className = 'beauticode-theme-kind'; kind.textContent = theme.type === 'video' ? '视频' : '图片';
    row.appendChild(dot); row.appendChild(title); row.appendChild(kind);
    savedList.appendChild(row);
  });
  syncThemesButton();
}
function openSavedThemes() { renderSavedThemes(); savedDialog.hidden = false; closePop(); }
function closeSavedThemes() { savedDialog.hidden = true; }
savedDialog.querySelector('[data-theme-close]').addEventListener('click', closeSavedThemes);
savedDialog.addEventListener('mousedown', function (ev) { if (ev.target === savedDialog) closeSavedThemes(); });
savedList.addEventListener('click', function (ev) {
  var row = ev.target.closest('[data-theme-id]');
  if (!row) return;
  var theme = themeRows().find(function (t) { return t.id === row.dataset.themeId; });
  if (!theme) return;
  closeSavedThemes();
  var kind = theme.type === 'video' ? 'video' : 'image';
  applyUserMedia(theme.path, filePathToUrl(theme.path), kind, function () {
    persistMark(theme.path, theme.id, true);
  }).catch(function () { msg('已保存的背景无法加载。'); });
});

// 文件卡片点击 → 600ms 短沉降幕：产物视图挂载重绘在幕后完成（防进入期频闪）。
// 监听挂在 document 上——聊天里的产物卡片与面板内的卡片都能触发。
document.addEventListener('mousedown', function (ev) {
  if (!ev.target.closest('[class*="artifact-slot-panel__card"]')) return;
  var d = document.documentElement;
  d.setAttribute('data-bc-panel-settling', '1');
  clearTimeout(settlingTimer);
  settlingTimer = setTimeout(function () { d.removeAttribute('data-bc-panel-settling'); }, 600);
}, { signal: barEvents.signal });

// ── 舞台 + 媒体层（契约 poster-first 协议） ─────────────────────────
document.documentElement.setAttribute('data-bc-active', 'true');
// 舞台引用每次实时解析：WorkBuddy 重挂/整页刷新会让闭包捕获的旧节点脱离 DOM
//（恢复写进幽灵节点 = 看起来"没生效"，实测踩过），绝不缓存元素引用
function stageEl() {
  var stage = ensureBackgroundStage(document);
  if (ownedStage && ownedStage !== stage) releaseStage(false);
  ownedStage = stage;
  if (!stage.__bcWallpaperObserver) stage.__bcWallpaperObserver = observeWallpaperReadiness(stage);
  return stage;
}
function releaseStage(keepMedia) {
  if (!ownedStage) return;
  var observer = ownedStage.__bcWallpaperObserver;
  if (observer?.dispose) observer.dispose();
  else observer?.disconnect();
  delete ownedStage.__bcWallpaperObserver;
  if (!keepMedia) ownedStage.querySelectorAll('img.bc-media,video.bc-media').forEach(releaseMedia);
  ownedStage = null;
}
function media(tag) {
  var st = stageEl();
  var el = st.querySelector(tag + '.bc-media');
  if (!el) {
    el = document.createElement(tag);
    el.className = 'bc-media';
    st.appendChild(el);
    applyBlurVar();
  }
  return el;
}
var mediaGeneration = 0, pendingMedia = new Set();
// Standalone renderer payloads share this policy (checked by smart-energy.test.js).
function bindSmartEnergy(video, resume = () => video.play(), pendingStart, onUserPause, onPolicyPause) {
  if (document.documentElement?.getAttribute?.("data-bc-smart-energy") === "off") return;
  let disposed = false, away = false, battery, pausedHere = false;
  let retry, attempts = 0, resuming = false;
  // Media events arrive asynchronously. A pause we queued while hidden
  // can still arrive after play() starts, before a user's own pause.
  let policyPauses = 0, cancelled = false;
  function onPause() {
    if (policyPauses > 0) { policyPauses--; return; }
    if (away || document.hidden || document.visibilityState === "hidden") return;
    cancelled = true;
    pausedHere = false;
    attempts = 0;
    if (retry) clearTimeout(retry);
    retry = null;
    onUserPause?.();
  }
  function interrupted() {
    resuming = false;
    if (disposed || cancelled || !video.paused || video.error || video.ended) return;
    pausedHere = true;
    if (!retry && attempts < 2) {
      attempts++;
      retry = setTimeout(() => { retry = null; sync(); }, 500 * attempts);
    }
  }
  function sync() {
    if (disposed || video.isConnected === false) return;
    const low = battery?.charging === false && battery.level <= 0.2;
    if (away || document.hidden || document.visibilityState === "hidden" || low) {
      if (!video.paused && !video.ended) {
        pausedHere = true;
        policyPauses++;
        onPolicyPause?.();
        video.pause();
      }
    } else if ((pausedHere || (!cancelled && pendingStart?.())) && !resuming) {
      pausedHere = false;
      if (video.paused && !video.ended && !video.error) {
        cancelled = false;
        resuming = true;
        try {
          Promise.resolve(resume()).then(() => {
            resuming = false;
            attempts = 0;
            if (pausedHere) sync();
          }, interrupted);
        } catch { interrupted(); }
      }
    }
  }
  function onPlay() {
    cancelled = false;
    sync();
  }
  const hide = () => { away = true; sync(); };
  const show = () => { away = false; sync(); };
  const view = document.defaultView;
  view?.addEventListener("pagehide", hide);
  view?.addEventListener("pageshow", show);
  document.addEventListener?.("visibilitychange", sync);
  video.addEventListener("play", onPlay);
  video.addEventListener("pause", onPause);
  sync();
  try {
    globalThis.navigator?.getBattery?.().then(manager => {
      if (disposed) return;
      battery = manager;
      battery.addEventListener("chargingchange", sync);
      battery.addEventListener("levelchange", sync);
      sync();
    }).catch(() => {});
  } catch {}
  return () => {
    if (disposed) return;
    disposed = true;
    if (retry) clearTimeout(retry);
    view?.removeEventListener("pagehide", hide);
    view?.removeEventListener("pageshow", show);
    document.removeEventListener?.("visibilitychange", sync);
    video.removeEventListener("play", onPlay);
    video.removeEventListener("pause", onPause);
    battery?.removeEventListener?.("chargingchange", sync);
    battery?.removeEventListener?.("levelchange", sync);
  };
}
function cancelPendingMedia() { mediaGeneration++; pendingMedia.forEach(function(cancel) { cancel(); }); pendingMedia.clear(); }
window.__bcCancelPendingMedia = cancelPendingMedia;
window.__bcDisposeBar = function (keepMedia) {
  if (barEvents.signal.aborted) return;
  barEvents.abort();
  clearTimeout(focusTimer);
  clearTimeout(settlingTimer);
  document.documentElement.removeAttribute('data-bc-panel-settling');
  cancelPendingMedia();
  releaseStage(keepMedia && ownedStage?.isConnected);
};
function releaseMedia(el) {
  if (el.tagName === 'VIDEO') {
    el.__bcStopEnergy?.();
    el.__bcStopReady?.();
    el.pause(); el.removeAttribute('src'); el.load();
  }
  var url = el.dataset && el.dataset.blobUrl;
  if (url) { URL.revokeObjectURL(url); delete el.dataset.blobUrl; }
  el.remove();
}
function clearMedia() {
  cancelPendingMedia();
  var st = stageEl();
  [...st.querySelectorAll('img.bc-media,video.bc-media')].forEach(function (el) {
    releaseMedia(el);
  });
  st.style.backgroundImage = 'none';
  document.documentElement.removeAttribute('data-bc-media');
  document.documentElement.removeAttribute('data-bc-video-ready');
}
function markMedia(kind) {
  document.documentElement.setAttribute('data-bc-media', kind);
  if (kind === 'video') document.documentElement.removeAttribute('data-bc-video-ready');
}
function markVideoReady(el) {
  var generation = mediaGeneration;
  var mark = function () {
    el.__bcStopReady?.();
    if (generation === mediaGeneration && el.isConnected) document.documentElement.setAttribute('data-bc-video-ready', 'true');
  };
  if (el.readyState >= 2) mark();
  else {
    el.addEventListener('loadeddata', mark, { once: true });
    el.addEventListener('playing', mark, { once: true });
    el.__bcStopReady = function () {
      el.removeEventListener('loadeddata', mark);
      el.removeEventListener('playing', mark);
      delete el.__bcStopReady;
    };
  }
}


var muted = retainedVideo ? retainedVideo.muted : true;
retainedVideo = null;
// 用户要求：所有注释性小文字（状态条）一律不展示 —— 守护回填也静默
function msg() {}
function filePathToUrl(p) {
  // Windows 兼容：反斜杠转正斜杠；'C:/foo' 补前导 '/' → file:///C:/foo
  var abs = String(p).replace(/\\\\/g, '/');
  if (abs.charAt(0) !== '/') abs = '/' + abs;
  return 'file://' + encodeURI(abs).replace(/#/g, '%23');
}
function applyBlurVar() {
  var px = (Number(blurSlider.value) / 100) * 9;
  var root = document.documentElement;
  root.style.setProperty('--bc-bg-blur', px.toFixed(2) + 'px');
  if (Number(blurSlider.value) > 0) root.dataset.bcBgBlur = 'true';
  else delete root.dataset.bcBgBlur;
}
function applyMediaUrl(url, kind, wallpaper) {
  clearMedia();

  markMedia(kind);
  if (kind === 'video') {
    var v = media('video');
    v.__bcWallpaper = wallpaper;
    if (url.startsWith('blob:')) v.dataset.blobUrl = url;
    v.muted = true; v.loop = true; v.playsInline = true; v.src = url;
    markVideoReady(v);
    var pr = v.play();
    v.__bcStopEnergy = bindSmartEnergy(v, async () => { await v.play(); v.muted = muted; });
    if (pr && pr.then) {
      // 静音先启动（muted autoplay 永远放行）；播放成功后若用户开了声音再取消静音
      pr.then(function () { if (muted === false) v.muted = false; })
        .catch(function (error) { if (error?.name !== 'AbortError') msg('视频被自动播放策略拦了，点一下页面任意处再试。'); });
    }
    msg('已应用视频背景（' + (muted ? '静音' : '有声') + '）。');
  } else {
    var img = media('img');
    img.__bcWallpaper = wallpaper;
    if (url.startsWith('blob:')) img.dataset.blobUrl = url;
    img.src = url;
    msg('已应用图片背景。');
  }
}
function newThemeId() {
  return 'wb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
function readThemeProvenance(value) {
  if (!value || value.source !== 'hnnulwh' ||
      typeof value.sourceSkinId !== 'string' || !${SKIN_ID_PATTERN}.test(value.sourceSkinId) ||
      typeof value.sourceVersion !== 'string' || !value.sourceVersion.trim()) return null;
  var provenance = { source: value.source, sourceSkinId: value.sourceSkinId, sourceVersion: value.sourceVersion };
  if (typeof value.onlineAvailable === 'boolean') provenance.onlineAvailable = value.onlineAvailable;
  return provenance;
}
function rememberImportedTheme(name, path, kind, source) {
  var rows = themeRows();
  var provenance = readThemeProvenance(source);
  // Each download owns a new file. Keep older files valid for other windows,
  // and update the saved row (including user edits) by catalog identity.
  var index = provenance ? rows.findIndex(function (t) {
    var prior = readThemeProvenance(t.provenance);
    return prior && prior.source === provenance.source && prior.sourceSkinId === provenance.sourceSkinId;
  }) : -1;
  var sameSkin = index >= 0;
  if (!sameSkin) index = rows.findIndex(function (t) { return t.path === path; });
  var theme;
  if (index >= 0) {
    theme = rows[index] = Object.assign({}, rows[index], {
      name: sameSkin ? rows[index].name : name, path: path, type: kind,
    });
  } else {
    if (rows.length >= 200) return null;
    theme = { id: newThemeId(), name: name, path: path, type: kind, savedAt: new Date().toISOString() };
    rows.push(theme);
  }
  if (provenance) theme.provenance = provenance;
  return rows;
}
function applyBlob(file, themeName, realPath) {
  var kind = isVideo(file.name) ? 'video' : isImage(file.name) ? 'image' : null;
  if (!kind) { msg('不支持的格式：' + ${JSON.stringify([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS].join(' / '))}); return; }
  window.__bcPendingPickPath = '';
  // blob URL 用于播放，真实路径用于重启后恢复；两者都在媒体就绪后提交。
  applyUserMedia(realPath, URL.createObjectURL(file), kind, function () {
    persistMark(realPath, null, true, rememberImportedTheme(themeName, realPath, kind), true);
  }).catch(function () { msg('导入的背景无法加载。'); });
}

// 滑杆行为（对齐 DSH console.js：input 即时生效，0 = 自动）
// 阴影驱动 --bc-scrim-val（挂在 <html> 上，由带 !important 的主题感知蒙版规则消费；
// 之前驱动 --bc-dim 的规则被契约的 html:root 字面量规则压死——滑杆因此完全无效）
dimSlider.addEventListener('input', function () {
  var n = Number(dimSlider.value);
  if (!Number.isFinite(n)) return;
  // 线性语义（用户要求）：0% = 无蒙版（原版），往右单调加深；颜色跟主题（深黑/浅白）
  document.documentElement.style.setProperty('--bc-scrim-val', String(n / 100));
  dimValue.textContent = n + '%';
  PERSIST.dim = n;
});
blurSlider.addEventListener('input', function () {
  var n = Number(blurSlider.value);
  if (!Number.isFinite(n)) return;
  applyBlurVar();
  blurValue.textContent = n + '%';
  PERSIST.blur = n;
});
// 面板透明度：'input' 只更新标签；松手（change）挂请求，守护 ≤1.5s 内按新 α 重造
alphaSlider.addEventListener('input', function () {
  var n = Number(alphaSlider.value);
  if (!Number.isFinite(n)) return;
  // 语义：n = 透明度（越高越透）。浮层面的不透明率 = 100 - n，
  // 通过 CSS 变量实时驱动（生成 CSS 时 α 槽已变量化），拖动即生效、零重造。
  alphaValue.textContent = n + '%';
  document.documentElement.style.setProperty('--bc-surface-alpha-pct', (100 - n) + '%');
  PERSIST.alpha = n;
});

// ── 状态记忆：页面维护实时状态，守护轮询落地 state.json，启动时 __bcRestoreState 恢复 ──
// 挂在 window 上跨 payload 重装存活——否则 applyAll 每轮重装都会把状态打回
// nulls，watcher 会把 nulls 覆盖进 state.json（实测把已保存的壁纸冲掉的真凶）
window.__bcPersistStore = window.__bcPersistStore || { wallpaper: null, dim: null, blur: null, alpha: null, cleared: false, themes: [], activeThemeId: null };
var PERSIST = window.__bcPersistStore;
if (!Array.isArray(PERSIST.themes)) PERSIST.themes = [];
if (typeof PERSIST.activeThemeId !== 'string') PERSIST.activeThemeId = null;
syncThemesButton();
window.__bcPersistGet = function () { return JSON.stringify(PERSIST); };
function fitsState(state) {
  return state.themes.length <= 200 && new TextEncoder().encode(JSON.stringify(state)).length <= 256 * 1024;
}
function persistMark(wallpaper, themeId, userApplied, importedRows, fromBlob) {
  var rows = importedRows || themeRows();
  var next = Object.assign({}, PERSIST, { wallpaper: wallpaper, cleared: wallpaper === null, activeThemeId: null, themes: rows });
  if (fromBlob) next.blob = false;
  var index = rows.findIndex(function (t) { return themeId ? t.id === themeId : t.path === wallpaper; });
  if (index >= 0) {
    if (userApplied) rows[index] = Object.assign({}, rows[index], { lastUsedAt: new Date().toISOString() });
    next.activeThemeId = rows[index].id;
  }
  // Stage the entire serialized state. A long path can exceed the byte
  // budget even when the number of saved entries is well below 200.
  var warning = importedRows === null ? '已应用背景，主题已达 200 条，未加入列表。' : '';
  if (!fitsState(next)) {
    next.themes = PERSIST.themes;
    next.activeThemeId = null;
    warning = '已应用背景，配置容量不足，主题信息未保存。';
  }
  if (fitsState(next)) Object.assign(PERSIST, next);
  else warning = '配置容量不足，本次背景仅在当前窗口生效。';
  capacityWarning.textContent = warning;
  capacityWarning.hidden = !warning;
  syncThemesButton();
}
window.__bcStateReadOnly = function () {
  capacityWarning.textContent = '旧配置无法安全载入或超过容量上限（200 条、256 KiB）。已保留原文件，请先备份并修复配置。';
  capacityWarning.hidden = false;
};
window.__bcRestoreState = function (stRaw) {
  try {
    var st = typeof stRaw === 'string' ? JSON.parse(stRaw) : stRaw;
    if (!st || typeof st !== 'object' || Array.isArray(st) ||
        (st.themes != null && (!Array.isArray(st.themes) || st.themes.length > 200)) ||
        new TextEncoder().encode(JSON.stringify(st)).length > 256 * 1024) {
      window.__bcStateReadOnly();
      return false;
    }
    var rawThemes = Array.isArray(st.themes) ? st.themes : [];
    if (rawThemes.some(function (item) {
      return !item || typeof item.path !== 'string' || !item.path.trim() ||
        (item.type != null && item.type !== 'image' && item.type !== 'video');
    })) {
      window.__bcStateReadOnly();
      return false;
    }
    var seenThemeIds = Object.create(null);
    PERSIST.themes = rawThemes.map(function (t, index) {
      var kind = t.type === 'video' || isVideo(t.path) ? 'video' : 'image';
      var id = typeof t.id === 'string' && t.id ? t.id : 'legacy-' + index + '-' + String(t.path).length;
      if (seenThemeIds[id]) id += '-' + index;
      seenThemeIds[id] = true;
      var theme = {
        id: id,
        name: typeof t.name === 'string' && t.name.trim() ? t.name.trim().slice(0, 80) : String(t.path).split(/[\\\\/]/).pop().replace(/\\.[^.]+$/, ''),
        path: t.path,
        type: kind,
      };
      var provenance = readThemeProvenance(t.provenance);
      if (typeof t.favorite === 'boolean') theme.favorite = t.favorite;
      if (Array.isArray(t.tags)) theme.tags = t.tags.filter(function(tag) {
        return typeof tag === 'string' && tag.trim() && tag.length <= 24;
      }).slice(0, 12);
      if (typeof t.lastUsedAt === 'string') theme.lastUsedAt = t.lastUsedAt;
      if (typeof t.savedAt === 'string') theme.savedAt = t.savedAt;
      if (provenance) theme.provenance = provenance;
      return theme;
    });
    PERSIST.activeThemeId = typeof st.activeThemeId === 'string' && PERSIST.themes.some(function (t) { return t.id === st.activeThemeId; })
      ? st.activeThemeId : null;
    if (!PERSIST.activeThemeId && st.wallpaper) {
      var activeByPath = PERSIST.themes.find(function (t) { return t.path === st.wallpaper; });
      if (activeByPath) PERSIST.activeThemeId = activeByPath.id;
    }
    syncThemesButton();
    if (!savedDialog.hidden) renderSavedThemes();
    var qs = function (sel) { return document.querySelector('#beauticode-workbuddy-bg-panel ' + sel); };
    // 值相同就不设置/不派发事件——调和每 tick 调用时不再无谓跳动、不干扰拖动中的滑杆
    if (st.dim != null) { var d2 = qs('.bc-dim-slider'); if (d2 && d2.value !== String(st.dim)) { d2.value = String(st.dim); d2.dispatchEvent(new Event('input')); } }
    if (st.blur != null) { var b2 = qs('.bc-blur-slider'); if (b2 && b2.value !== String(st.blur)) { b2.value = String(st.blur); b2.dispatchEvent(new Event('input')); } }
    if (st.alpha != null) { var a2 = qs('.bc-alpha-slider'); if (a2 && a2.value !== String(st.alpha)) { a2.value = String(st.alpha); a2.dispatchEvent(new Event('input')); } }
    var hasMediaEl = (function () { var s2 = document.getElementById('beauticode-bg-stage'); return !!(s2 && s2.querySelector('img.bc-media,video.bc-media')); })();
    if (st.wallpaper && (st.wallpaper !== PERSIST.wallpaper || !hasMediaEl)) applyPath(st.wallpaper, PERSIST.activeThemeId);
    else if (!st.wallpaper && st.cleared) { clearMedia(); persistMark(null); }
    return true;
  } catch (e) { window.__bcStateReadOnly(); return false; }
};

// ── 弹窗开关（对齐用户名菜单：点击开合、点外部/Esc 关闭、从触发器上方弹出） ──
function openPop() {
  pop.style.display = 'block';
  var r = btn.getBoundingClientRect();
  var pw = pop.offsetWidth || 320, ph = pop.offsetHeight || 480;
  var x = Math.max(12, Math.min(r.left, innerWidth - pw - 12));
  var y = r.top - ph - 10;
  if (y < 12) y = Math.min(r.bottom + 10, innerHeight - ph - 12);
  pop.style.left = Math.round(x) + 'px';
  pop.style.top = Math.round(Math.max(12, y)) + 'px';
  btn.classList.add('conversation-list-tab-button--active');
  btn.setAttribute('aria-expanded', 'true');
}
function closePop() {
  pop.style.display = 'none';
  btn.classList.remove('conversation-list-tab-button--active');
  btn.setAttribute('aria-expanded', 'false');
}
btn.addEventListener('click', function (ev) {
  ev.preventDefault(); ev.stopPropagation();
  if (pop.style.display === 'block') closePop(); else openPop();
});
document.addEventListener('mousedown', function (ev) {
  if (pop.style.display !== 'block') return;
  if (pop.contains(ev.target) || btn.contains(ev.target)) return;
  closePop();
}, { signal: barEvents.signal });
document.addEventListener('keydown', function (ev) {
  if (ev.key === 'Escape' && !nameDialog.hidden) { cancelThemeName(); return; }
  if (ev.key === 'Escape' && !savedDialog.hidden) { closeSavedThemes(); return; }
  if (ev.key === 'Escape' && !gal.hidden) { gal.hidden = true; return; }
  if (ev.key === 'Escape' && pop.style.display === 'block') closePop();
}, { signal: barEvents.signal });

pop.addEventListener('click', function (ev) {
  var el = ev.target.closest('[data-act]');
  if (!el) return;
  var act = el.getAttribute('data-act');
  if (act === 'media') {
    window.__bcPickRequest = 1;
    msg('正在打开系统文件选择器…（由 beautiCode 守护接管）');
  }
  else if (act === 'sound') {
    muted = !muted;
    var v0 = stageEl().querySelector('video.bc-media'); if (v0) v0.muted = muted;
    soundBtn.textContent = muted ? '已关' : '已开';
    soundBtn.setAttribute('aria-pressed', muted ? 'false' : 'true');
    msg(muted ? '声音已关。' : '声音已开（当前视频已同步）。');
  }
  else if (act === 'store') {
    galOpen();
  }
  else if (act === 'control-center') {
    closePop();
    if (window.BeauticodeControlCenter) {
      window.BeauticodeControlCenter.open({ tab: 'library' });
    } else {
      window.__bcControlCenterRequest = Date.now();
      msg('控制中心组件加载中…');
    }
  }
  else if (act === 'themes') {
    openSavedThemes();
  }
  else if (act === 'clear') {
    clearMedia();

    persistMark(null);
    PERSIST.blob = false;
    msg('已清除背景。');
  }
});

// 守护回填入口：原生选择器选中的路径 / 守护侧主动应用
var activeApplyRequestId = null;
var committedApplyRequests = new Set();
var failedApplyRequests = new Set();
function rememberApplyRequest(set, id) {
  if (!id) return;
  set.add(id);
  if (set.size > 32) {
    var first = set.values().next().value;
    if (first) set.delete(first);
  }
}
function __bcMarkApplyStart(reqId) {
  activeApplyRequestId = reqId;
}
function __bcMarkApplyCommitted(reqId) {
  rememberApplyRequest(committedApplyRequests, reqId);
  if (activeApplyRequestId === reqId) activeApplyRequestId = null;
}
function __bcMarkApplyFailed(reqId) {
  if (activeApplyRequestId === reqId) activeApplyRequestId = null;
  rememberApplyRequest(failedApplyRequests, reqId);
}
function applyGalleryPath(p, meta) {
  var kind = isVideo(p) ? 'video' : isImage(p) ? 'image' : null;
  var reqId = meta && typeof meta.requestId === 'string' ? meta.requestId : null;
  if (!kind) {
    if (typeof __bcMarkApplyFailed === 'function') __bcMarkApplyFailed(reqId);
    return Promise.reject(Object.assign(new Error('不认识的皮肤媒体格式。'), { notCommitted: true }));
  }
  if (typeof __bcMarkApplyStart === 'function') __bcMarkApplyStart(reqId);
  return applyUserMedia(p, filePathToUrl(p), kind, function () {
    var name = String(meta && meta.themeName || '皮肤主题').trim().slice(0, 80);
    persistMark(p, null, true, rememberImportedTheme(name, p, kind, meta && meta.provenance));
    if (typeof __bcMarkApplyCommitted === 'function') __bcMarkApplyCommitted(reqId);
  }).catch(function (error) {
    if (typeof __bcMarkApplyFailed === 'function') __bcMarkApplyFailed(reqId);
    throw error;
  });
}

function applyUserMedia(p, url, kind, commit, validateOnly) {
  if (!validateOnly) cancelPendingMedia();
  var generation = mediaGeneration;
  var st = validateOnly ? null : stageEl();
  var el = document.createElement(kind === 'video' ? 'video' : 'img');
  el.className = 'bc-media'; el.setAttribute('data-bc-injected', BC);
  el.__bcWallpaper = p;
  if (url.startsWith('blob:')) el.dataset.blobUrl = url;
  if (kind === 'video') { el.muted = true; el.loop = true; el.playsInline = true; el.preload = 'auto'; }
  return new Promise(function (resolve, reject) {
    var done = false, timer;
    function detach() { clearTimeout(timer); pendingMedia.delete(cancel); el.removeEventListener('load', ok); el.removeEventListener('loadeddata', ok); el.removeEventListener('error', bad); }
    function fail(error) { if (done) return; done = true; detach(); releaseMedia(el); reject(error); }
    function cancel() { fail(new Error('媒体选择已取消或过期。')); }
    timer = setTimeout(function() { fail(new Error('皮肤媒体加载超时。')); }, 30000);
    pendingMedia.add(cancel);
    var ok = function () {
      if (done) return;
      if (generation !== mediaGeneration || (st && !st.isConnected)) { cancel(); return; }
      done = true;
      detach();
      try {
        if (validateOnly) {
          commit();
          releaseMedia(el);
          resolve(true);
          return;
        }
        var old = Array.from(st.querySelectorAll('img.bc-media,video.bc-media'));
        var ready = old.find(function (item) {
          return item.tagName === 'VIDEO' ? item.readyState >= 2 : item.complete && item.naturalWidth > 0;
        });
        // A ready stage can survive reinjection from an older payload generation.
        var previous = ready && (ready.__bcWallpaper || PERSIST.wallpaper);
        st.appendChild(el);
        commit();
        markMedia(kind);
        if (kind === 'video') {
          markVideoReady(el);
          el.play().then(function () { el.muted = muted; }).catch(function () {});
          el.__bcStopEnergy = bindSmartEnergy(el, async () => { await el.play(); el.muted = muted; });
        }
        old.forEach(releaseMedia);
        if (previous && previous !== p && typeof window.__bcRecordBackgroundSwitch === 'function') {
          try { window.__bcRecordBackgroundSwitch(JSON.stringify({ previous: previous, next: p })); }
          catch (error) { /* The CDP binding is optional during guardian reconnect. */ }
        }
        resolve(true);
      } catch (error) {
        releaseMedia(el);
        reject(error);
      }
    };
    var bad = function () { fail(new Error('皮肤媒体加载失败。')); };
    if (kind === 'video') { el.addEventListener('loadeddata', ok, { once: true }); el.addEventListener('error', bad, { once: true }); } else { el.addEventListener('load', ok, { once: true }); el.addEventListener('error', bad, { once: true }); }
    el.src = url;
  });
}
window.__bcApplyBackgroundPath = function (p, meta) {
  try {
    if (meta && meta.themeId) {
      var row = themeRows().find(function (t) { return t.id === meta.themeId && t.path === p; });
      if (!row) return Promise.resolve(false);
      return applyUserMedia(p, filePathToUrl(p), row.type, function () { persistMark(p, row.id, true); });
    }
    return meta && meta.themeName ? applyGalleryPath(String(p), meta) : (applyPath(String(p)), Promise.resolve(true));
  } catch (e) { return Promise.reject(e); }
};
window.__bcCancelBackgroundApply = function (requestId, filePath) {
  if (requestId && committedApplyRequests.has(requestId)) return { status: 'committed' };
  if (requestId && failedApplyRequests.has(requestId)) return { status: 'failed-not-committed' };
  if (requestId && activeApplyRequestId === requestId) {
    activeApplyRequestId = null;
    cancelPendingMedia();
    return { status: 'cancelled-not-committed' };
  }
  if (filePath && PERSIST.wallpaper === filePath) return { status: 'committed' };
  return { status: 'unknown' };
};
window.__bcControlEditTheme = function (id, patch) {
  var rows = themeRows();
  var idx = rows.findIndex(function (t) { return t.id === id; });
  if (idx < 0) return { ok: false, error: '未找到主题。' };
  var next = Object.assign({}, rows[idx]);
  if (patch && typeof patch.name === 'string') next.name = patch.name;
  if (patch && typeof patch.favorite === 'boolean') next.favorite = patch.favorite;
  if (patch && Array.isArray(patch.tags)) next.tags = patch.tags;
  rows[idx] = next;
  if (!fitsState(Object.assign({}, PERSIST, {themes: rows}))) return {ok:false, error:'配置容量不足，主题信息未保存。'};
  PERSIST.themes = rows;
  syncThemesButton();
  return { ok: true, message: '已更新主题信息。' };
};
window.__bcControlDeleteTheme = function (id) {
  var rows = themeRows().filter(function (t) { return t.id !== id; });
  if (rows.length === themeRows().length) return { ok: false, error: '未找到主题。' };
  var nextActive = PERSIST.activeThemeId === id ? null : PERSIST.activeThemeId;
  persistMark(PERSIST.wallpaper, nextActive, false, rows);
  return { ok: true, message: '已删除主题。' };
};
window.__bcControlRelinkTheme = function (id, nextPath) {
  var rows = themeRows();
  var idx = rows.findIndex(function (t) { return t.id === id; });
  if (idx < 0) return { ok: false, error: '未找到主题。' };
  if ((isVideo(nextPath) ? 'video' : isImage(nextPath) ? 'image' : null) !== rows[idx].type)
    return {ok:false, error:'媒体类型与原主题不一致。'};
  var prevPath = rows[idx].path;
  var kind = rows[idx].type;
  function isCurrent() {
    return !PERSIST.cleared && (PERSIST.activeThemeId ? PERSIST.activeThemeId === id : PERSIST.wallpaper === prevPath);
  }
  var active = isCurrent();
  function candidate() {
    var latest = themeRows();
    var pos = latest.findIndex(function (t) { return t.id === id && t.path === prevPath && t.type === kind; });
    if (pos < 0 || isCurrent() !== active) throw new Error('主题已变化，请重新选择。');
    latest[pos] = Object.assign({}, latest[pos], { path: String(nextPath) });
    var next = Object.assign({}, PERSIST, { themes: latest });
    if (active) next.wallpaper = String(nextPath);
    if (!fitsState(next)) throw new Error('配置容量不足，未重新关联。');
    return next;
  }
  try { candidate(); } catch (error) { return { ok: false, error: error.message }; }
  return applyUserMedia(nextPath, filePathToUrl(nextPath), kind, function () {
    Object.assign(PERSIST, candidate());
    syncThemesButton();
  }, !active).then(function () {
    return { ok: true, message: '已重新关联壁纸文件。' };
  }, function (error) { return { ok: false, error: error.message }; });
};
window.__bcControlClear = function () {
  clearMedia();
  persistMark(null);
  PERSIST.blob = false;
  return { ok: true, message: '已清除背景。' };
};
// 安装完成即自愈：WorkBuddy 重挂侧栏会重建弹窗/舞台（回默认），这里主动从
// store 恢复一次——重装即恢复，不依赖守护轮询的时机（时机盲区实测卡死在默认）
try { if (PERSIST.wallpaper) window.__bcRestoreState(JSON.parse(JSON.stringify(PERSIST))); } catch (e) {}
window.__bcBackgroundMsg = function (t) { try { msg(String(t)); } catch (e) {} };
function applyPath(p, themeId) {
  if (isImage(p)) { applyMediaUrl(filePathToUrl(p), 'image', p); persistMark(p, themeId); }
  else if (isVideo(p)) { applyMediaUrl(filePathToUrl(p), 'video', p); persistMark(p, themeId); }
  else msg('不支持的格式：' + ${JSON.stringify([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS].join(' / '))});
}
function isImage(p) { return ${JSON.stringify(IMAGE_EXTENSIONS)}.indexOf('.'+String(p).split('.').pop().toLowerCase())!==-1; }
function isVideo(p) { return ${JSON.stringify(VIDEO_EXTENSIONS)}.indexOf('.'+String(p).split('.').pop().toLowerCase())!==-1; }

document.documentElement.setAttribute('data-bc-workbuddy-bg', 'installed');
document.documentElement.setAttribute('data-bc-bg-ver', BUILD);
return 'ok';
})();
`;
})();

/**
 * 清理一行命令（任何控制台都能跑）：删除注入节点、解除守卫、卸掉 html 属性。
 */
export const BACKGROUND_BAR_CLEANUP: string =
  `(() => {
if (window.__beauticodeControlCenterDispose) window.__beauticodeControlCenterDispose();
if (window.__bcDisposeBar) window.__bcDisposeBar(false);
else if (window.__bcCancelPendingMedia) window.__bcCancelPendingMedia();
document.querySelectorAll('#beauticode-bg-stage img.bc-media,#beauticode-bg-stage video.bc-media').forEach(function(n){if(n.tagName==='VIDEO'){n.pause();n.removeAttribute('src');n.load()}if(n.dataset.blobUrl)URL.revokeObjectURL(n.dataset.blobUrl);n.remove()});
delete window.__bcCancelPendingMedia;
delete window.__bcDisposeBar;
delete window.__bcEnsureWallpaperStage;
delete window.__bcRestoreState;
delete window.__bcStateReadOnly;
delete window.__bcPersistGet;
const root = document.querySelectorAll('[data-bc-injected="${BACKGROUND_BAR_STYLE_ID}"]');
root.forEach(function (n) { if (n && n.parentNode) n.parentNode.removeChild(n); });
delete window.__bcBackgroundDemoInstalled;
delete window.__bcApplyBackgroundPath;
delete window.__bcCancelBackgroundApply;
delete window.__bcBackgroundMsg;
delete window.__bcPickRequest;
delete window.__bcPendingPickPath;
delete window.__bcUpdateGalleryConfig;
delete window.__bcControlEditTheme;
delete window.__bcControlDeleteTheme;
delete window.__bcControlRelinkTheme;
delete window.__bcControlClear;
delete window.__bcControlCenterRequest;
document.documentElement.removeAttribute('data-bc-workbuddy-bg');
document.documentElement.removeAttribute('data-bc-active');
document.documentElement.removeAttribute('data-bc-media');
document.documentElement.removeAttribute('data-bc-video-ready');
document.documentElement.style.removeProperty('--bc-surface-alpha-pct');
return 'cleaned';
})();`;
