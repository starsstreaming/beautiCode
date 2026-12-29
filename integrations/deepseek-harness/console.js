(() => {
  "use strict";
  if (window.__beauticodeConsoleLoaded) return;
  window.__beauticodeConsoleLoaded = true;

  // Saved backgrounds are listed one category at a time, split by the media
  // kind the host already reports for each saved theme.
  const THEME_CATEGORIES = [
    { id: "image", label: "图片" },
    { id: "video", label: "视频" },
  ];
  let themeCategory = "image";
  let themeCategoryPinned = false;
  // One dialog has to offer both kinds, so the accept list carries both. Every
  // mainstream browser filters by it and still reports the picked file's own
  // name, which is what decides image vs video on the host.
  const MEDIA_ACCEPT =
    ".jpg,.jpeg,.png,.webp,.avif,.mp4,.mov," +
    "image/jpeg,image/png,image/webp,image/avif,video/mp4,video/quicktime";

  const style = document.createElement("style");
  style.dataset.beauticodeConsole = "true";
  style.textContent = `
#beauticode-console-page{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary)}
#beauticode-console-page[hidden],#beauticode-console-page [hidden]{display:none !important}
#beauticode-console-page *{box-sizing:border-box;font-family:inherit}
#beauticode-console-page .bc-page-title{margin:0;font-size:18px;font-weight:600;line-height:26px}
#beauticode-console-page .bc-page-intro{margin:0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}
#beauticode-console-page .bc-group{display:flex;flex-direction:column}
#beauticode-console-page .bc-row{display:flex;align-items:center;gap:8px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
#beauticode-console-page .bc-row-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0;padding-right:48px}
#beauticode-console-page .bc-row-title{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}
#beauticode-console-page .bc-row-desc{color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;line-height:18px}
#beauticode-console-page .bc-control{display:inline-flex;flex:none;align-items:center;gap:8px}
#beauticode-console-page .bc-pill{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:72px;height:36px;padding:0 14px;border:0;border-radius:18px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;font-weight:400;line-height:22px}
#beauticode-console-page .bc-pill:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
#beauticode-console-page .bc-pill-primary{background:var(--dsw-alias-button-primary-fill,#2563eb);color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}
#beauticode-console-page .bc-pill-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#1d4ed8)}
#beauticode-dsh-sidebar-entry{box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:8px;width:100%;height:36px;margin-bottom:4px;padding:0 12px;border:0;border-radius:10px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;font-weight:400;line-height:20px;text-align:left;transition:background .15s ease}
#beauticode-dsh-sidebar-entry:hover{background:var(--dsw-specific-sidebar-nav-item-hover,var(--dsw-alias-interactive-bg-hover))}
#beauticode-dsh-sidebar-entry svg{flex:none;display:block}
#beauticode-dsh-sidebar-entry span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#beauticode-console-page .bc-pill.on::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}
#beauticode-console-page .bc-link{cursor:pointer;height:auto;padding:0;border:0;border-radius:6px;background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;text-decoration:underline;text-underline-offset:3px}
#beauticode-console-page .bc-link:hover{color:var(--dsw-alias-label-primary)}
#beauticode-console-page .bc-slider{display:inline-flex;align-items:center;gap:8px;height:36px;padding:0 14px;border-radius:18px;background:var(--dsw-alias-bg-module-platform)}
/* Every slider shares one geometry. The rows differ only in the key they
   write, so a per-row selector list would drift the moment a row is added -
   the reset arrows below already shipped that defect once. */
#beauticode-console-page .bc-range{-webkit-appearance:none;appearance:none;width:120px;height:4px;margin:0;padding:0;border-radius:999px;background:var(--dsw-alias-border-l3);cursor:pointer}
#beauticode-console-page .bc-range::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:var(--dsw-alias-border-l3)}
#beauticode-console-page .bc-range::-webkit-slider-thumb{-webkit-appearance:none;width:14px;height:14px;margin-top:-5px;border:.5px solid var(--dsw-alias-border-l4);border-radius:50%;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-shadow-lv1);cursor:pointer}
#beauticode-console-page .bc-range-value{min-width:2.6em;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;text-align:right}
/* The 高级设置 heading takes the 已保存的背景 title recipe: 13px/600 on the
   primary label, with the same 7px baseline gap. */
#beauticode-console-page .bc-group-head{display:flex;align-items:baseline;gap:7px;padding:16px 0 0}
#beauticode-console-page .bc-group-title{color:var(--dsw-alias-label-primary);margin:0;font-size:13px;font-weight:600;line-height:20px}
/* A row-level note that only matters while its control is unavailable (the
   page blur needs the page channel on). */
#beauticode-console-page .bc-row-hint{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-label-tertiary));font-size:12px;font-weight:400;line-height:18px}
/* A pill whose switch is unavailable for the current configuration. */
#beauticode-console-page .bc-pill:disabled{opacity:.38;cursor:default}
/* All reset arrows share one appearance. bc-dim-reset used to be missing from
   this sheet entirely, so the shadow row rendered a raw UA button next to the
   styled blur row; keep the selectors together so they cannot drift again. */
#beauticode-console-page .bc-readability-reset,#beauticode-console-page .bc-page-material-reset,#beauticode-console-page .bc-dim-reset,#beauticode-console-page .bc-blur-reset,#beauticode-console-page .bc-alpha-step-reset,#beauticode-console-page .bc-blur-step-reset,#beauticode-console-page .bc-max-blur-reset,#beauticode-console-page .bc-page-blur-reset{cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:8px;background:0 0;color:var(--dsw-alias-label-tertiary)}
#beauticode-console-page .bc-readability-reset:hover,#beauticode-console-page .bc-page-material-reset:hover,#beauticode-console-page .bc-dim-reset:hover,#beauticode-console-page .bc-blur-reset:hover,#beauticode-console-page .bc-alpha-step-reset:hover,#beauticode-console-page .bc-blur-step-reset:hover,#beauticode-console-page .bc-max-blur-reset:hover,#beauticode-console-page .bc-page-blur-reset:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
#beauticode-console-page .bc-page-blur-reset:disabled{opacity:.38;cursor:default}
/* Title and tabs. The tab row is the one Settings -> 插件 puts above its two
   pages: a hairline rule with the tabs on it, the active one in label-primary
   with a 2px underline. */
#beauticode-console-page .bc-theme-head{align-items:baseline;gap:7px;padding:0 2px;display:flex}
#beauticode-console-page .bc-theme-title{color:var(--dsw-alias-label-primary);margin:0;font-size:13px;font-weight:600;line-height:20px}
#beauticode-console-page .bc-theme-count{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;font-size:12px;line-height:18px}
#beauticode-console-page .bc-tabs{border-bottom:.5px solid var(--dsw-alias-border-l2);align-items:flex-end;gap:22px;margin-top:6px;display:flex}
#beauticode-console-page .bc-tab{color:var(--dsw-alias-label-tertiary);font:inherit;cursor:pointer;background:0 0;border:0;padding:7px 1px 9px;font-size:13px;line-height:20px;position:relative}
#beauticode-console-page .bc-tab:hover,#beauticode-console-page .bc-tab[data-active="true"]{color:var(--dsw-alias-label-primary)}
#beauticode-console-page .bc-tab[data-active="true"]:after{background:var(--dsw-alias-label-primary);content:"";border-radius:2px 2px 0 0;height:2px;position:absolute;bottom:-1px;left:0;right:0}
#beauticode-console-page .bc-tab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;color:var(--dsw-alias-label-primary);border-radius:2px}
#beauticode-console-page .bc-theme-panel{min-width:0;padding-top:2px}
/* Rows follow the model rows in Settings -> 模型: each saved background is a
   card wrapped in a rounded outline, the source reads as a bordered tag, and
   the background in use carries the same 8px green state dot those rows use. */
#beauticode-console-page .bc-theme-list{display:flex;flex-direction:column;gap:8px;max-height:280px;margin:12px 0 0;padding:0;overflow:auto;scrollbar-width:thin}
#beauticode-console-page .bc-theme-row{box-sizing:border-box;display:flex;align-items:center;gap:8px;border:.5px solid var(--dsw-alias-border-l4);border-radius:16px;background:0 0;padding:12px 14px}
#beauticode-console-page .bc-theme-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
#beauticode-console-page .bc-theme-item{cursor:pointer;display:flex;align-items:center;gap:6px;flex:1;min-width:0;padding:0;border:0;border-radius:8px;background:0 0;color:var(--dsw-alias-label-primary);font:inherit;text-align:left}
#beauticode-console-page .bc-theme-item:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-border-l3);outline:none}
#beauticode-console-page .bc-theme-name{min-width:0;font-size:14px;font-weight:500;line-height:22px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#beauticode-console-page .bc-source{flex:none;border:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);border-radius:4px;padding:1px 6px;font-size:11px;line-height:16px}
#beauticode-console-page .bc-theme-dot{box-sizing:border-box;corner-shape:round;border-radius:50%;flex:none;display:inline-block;width:8px;height:8px;background:var(--dsw-alias-state-success-primary)}
#beauticode-console-page .bc-theme-del{cursor:pointer;flex:none;box-sizing:border-box;width:28px;height:28px;margin-left:auto;padding:0;border:0;border-radius:6px;background:0 0;color:var(--dsw-alias-label-tertiary);font-size:15px;line-height:28px;text-align:center}
#beauticode-console-page .bc-theme-del:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-interactive-bg-hover-danger)}
#beauticode-console-page .bc-theme-del:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-border-l3);outline:none}
#beauticode-console-page .bc-btn:disabled,#beauticode-console-page .bc-tab:disabled,#beauticode-console-page .bc-theme-item:disabled,#beauticode-console-page .bc-theme-del:disabled{opacity:.38;cursor:default}
#beauticode-console-page .bc-msg{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
#beauticode-console-page[data-busy="true"] .bc-page-title::before{content:"";display:inline-block;width:6px;height:6px;margin-right:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary);animation:bc-pulse .9s steps(2,end) infinite}
@keyframes bc-pulse{50%{opacity:.25}}
#beauticode-console-file{position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none}
div[role="dialog"][aria-modal="true"] nav button[data-bc-nav="console"]{box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:8px;width:100%;height:40px;padding:9px 16px 9px 12px;border:0;border-radius:12px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;font-weight:400;line-height:22px;text-align:left}
div[role="dialog"][aria-modal="true"] nav button[data-bc-nav="console"] svg{flex:none;display:block}
div[role="dialog"][aria-modal="true"] nav button[data-bc-nav="console"]:hover{background:var(--dsw-specific-sidebar-nav-item-hover,var(--dsw-alias-interactive-bg-hover))}
div[role="dialog"][aria-modal="true"] nav button[data-bc-nav="console"][aria-current="true"]{background:var(--dsw-specific-sidebar-nav-item-active,var(--dsw-alias-interactive-bg-hover))}
div[role="dialog"][aria-modal="true"][data-bc-page="on"] div[data-slot="settings.section"]{display:none !important}
div[role="dialog"][aria-modal="true"][data-bc-page="on"] nav button[aria-current="true"]:not([data-bc-nav]){background:transparent}
div[role="dialog"][aria-modal="true"][data-bc-page="on"] nav button[aria-current="true"]:not([data-bc-nav]):hover{background:var(--dsw-specific-sidebar-nav-item-hover,var(--dsw-alias-interactive-bg-hover))}
#beauticode-name-dialog{position:fixed;inset:0;z-index:3000;display:grid;place-items:center;padding:24px;background:var(--dsw-alias-bg-mask-1);font:inherit}
#beauticode-name-dialog .bc-name-card{display:flex;flex-direction:column;gap:10px;width:min(380px,calc(100vw - 48px));padding:20px;border:0;border-radius:20px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent)}
#beauticode-name-dialog .bc-name-title{margin:0;font-size:16px;font-weight:600;line-height:24px}
#beauticode-name-dialog .bc-name-file,#beauticode-name-dialog .bc-name-note,#beauticode-name-dialog .bc-name-error{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
#beauticode-name-dialog .bc-name-error{color:var(--dsw-alias-state-error-primary)}
#beauticode-name-dialog input{height:38px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:10px;background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px}
#beauticode-name-dialog input:focus{outline:none;box-shadow:0 0 0 1px var(--dsw-alias-bg-layer-2),0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 80%,transparent)}
#beauticode-name-dialog .bc-name-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}
#beauticode-name-dialog button{cursor:pointer;height:36px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l3);border-radius:10px;background:0 0;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px}
#beauticode-name-dialog button:hover{background:var(--dsw-alias-interactive-bg-hover)}
#beauticode-name-dialog button[data-name="confirm"]{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
#beauticode-name-dialog button[data-name="confirm"]:hover{background:var(--dsw-alias-button-primary-hover)}
`;
  document.head.append(style);

  // The settings dialog is React-rendered and owns its own active section, so we
  // cannot register a real settings page: beauticode-dsh ships no dsh.client
  // entry, and even with one the nav would still be React state. Instead we add
  // our own nav cell and our own section, then take over the visible area while
  // our cell is selected. See setPageActive() for the handoff.
  const navButton = document.createElement("button");
  navButton.type = "button";
  navButton.setAttribute("data-bc-nav", "console");
  navButton.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2" stroke="currentColor" stroke-width="1.25"/>' +
    '<path d="M2.5 11.25 5.6 8.2a1 1 0 0 1 1.35 0L9.2 10.4l1.05-.95a1 1 0 0 1 1.3.04L13.5 11.3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="5.25" cy="6.25" r="1" fill="currentColor"/>' +
    "</svg>" +
    "<span>背景</span>";

  const sidebarEntryBtn = document.createElement("button");
  sidebarEntryBtn.id = "beauticode-dsh-sidebar-entry";
  sidebarEntryBtn.type = "button";
  sidebarEntryBtn.setAttribute("data-bc-ui", "true");
  sidebarEntryBtn.setAttribute("aria-label", "背景与控制中心");
  sidebarEntryBtn.title = "打开 beautiCode 控制中心（主题库 · 诊断修复）";
  sidebarEntryBtn.innerHTML =
    '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2" stroke="currentColor" stroke-width="1.25"/>' +
    '<path d="M2.5 11.25 5.6 8.2a1 1 0 0 1 1.35 0L9.2 10.4l1.05-.95a1 1 0 0 1 1.3.04L13.5 11.3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="5.25" cy="6.25" r="1" fill="currentColor"/>' +
    "</svg>" +
    "<span>背景 · 控制中心</span>";

  // The arrow every reset control in this page renders. One constant keeps the
  // nine rows from carrying nine copies of the same path data.
  const RESET_ICON =
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
    '<path d="M13.2 10.4A5.6 5.6 0 1 1 12.9 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
    '<path d="M13.9 1.7 13.2 5.2l-3.5-.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
    "</svg>";

  const page = document.createElement("div");
  page.id = "beauticode-console-page";
  page.hidden = true;
  page.innerHTML =
    `<h2 class="bc-page-title">背景</h2>
<p class="bc-page-intro">给 DSH 换一张背景图或视频。</p>
<p class="bc-msg" role="status" aria-live="polite" hidden></p>
<div class="bc-group">
<div class="bc-row" data-row="control-center"><div class="bc-row-text">
<span class="bc-row-title">控制中心（我的主题库 · 诊断修复）</span>
<span class="bc-row-desc">搜索跨宿主本地主题、查看体检报告并一键修复</span>
</div><div class="bc-control"><button type="button" class="bc-btn bc-pill bc-pill-primary" data-act="control-center">打开</button></div></div>
<div class="bc-row" data-row="fullscreen"><div class="bc-row-text">
<span class="bc-row-title">全屏显示</span>
<span class="bc-row-desc">隐藏浏览器标签页和地址栏，Esc 退出</span>
</div><div class="bc-control"><button type="button" class="bc-btn bc-pill" data-act="fullscreen" aria-pressed="false">进入全屏</button></div></div>
<div class="bc-row" data-row="page-material"><div class="bc-row-text">
<span class="bc-row-title">页面透明度</span>
<span class="bc-row-desc">给插件页、技能页等页面铺一层灰幕，100% 时关闭</span>
</div><div class="bc-control">
<span class="bc-slider">
<input type="range" class="bc-range bc-page-material-slider" min="0" max="100" step="1" value="70" aria-label="页面透明度"/>
<span class="bc-range-value bc-page-material-value">70%</span>
</span>
<button type="button" class="bc-page-material-reset" data-act="page-material-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
<div class="bc-row" data-row="readability"><div class="bc-row-text">
<span class="bc-row-title">功能面板不透明</span>
<span class="bc-row-desc">遮住设置、弹层、消息编辑栏和提问窗口后方的内容，0% 关闭</span>
</div><div class="bc-control">
<span class="bc-slider">
<input type="range" class="bc-range bc-readability-slider" min="0" max="100" step="1" value="60" aria-label="功能面板不透明"/>
<span class="bc-range-value bc-readability-value">60%</span>
</span>
<button type="button" class="bc-readability-reset" data-act="readability-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
<div class="bc-row"><div class="bc-row-text">
<span class="bc-row-title">背景阴影</span>
<span class="bc-row-desc">压暗背景，让内容更清楚</span>
</div><div class="bc-control">
<span class="bc-slider">
<input type="range" class="bc-range bc-dim-slider" min="0" max="100" step="1" value="49" aria-label="背景阴影"/>
<span class="bc-range-value bc-dim-value">49%</span>
</span>
<button type="button" class="bc-dim-reset" data-act="dim-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
<div class="bc-row"><div class="bc-row-text">
<span class="bc-row-title">背景磨砂</span>
<span class="bc-row-desc">把背景画面磨砂化，界面不受影响</span>
</div><div class="bc-control">
<span class="bc-slider">
<input type="range" class="bc-range bc-blur-slider" min="0" max="100" step="1" value="0" aria-label="背景磨砂"/>
<span class="bc-range-value bc-blur-value">0%</span>
</span>
<button type="button" class="bc-blur-reset" data-act="blur-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
<div class="bc-row"><div class="bc-row-text">
<span class="bc-row-title">声音</span>
<span class="bc-row-desc">播放视频背景的声音</span>
</div><div class="bc-control"><button type="button" class="bc-btn bc-pill" data-act="sound" aria-pressed="false">已关</button></div></div>
</div>
<div class="bc-group" data-group="advanced">
<div class="bc-group-head"><h3 class="bc-group-title">高级设置</h3></div>
<div class="bc-row" data-row="alpha-step"><div class="bc-row-text">
<span class="bc-row-title">材质档位间隔（透明度）</span>
<span class="bc-row-desc">嵌套面板每深一层，不透明度相差多少</span>
</div><div class="bc-control">
<span class="bc-slider">
<input type="range" class="bc-range bc-alpha-step-slider" min="0" max="30" step="1" value="8" aria-label="材质档位间隔（透明度）"/>
<span class="bc-range-value bc-alpha-step-value">8%</span>
</span>
<button type="button" class="bc-alpha-step-reset" data-act="alpha-step-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
<div class="bc-row" data-row="blur-step"><div class="bc-row-text">
<span class="bc-row-title">材质档位间隔（模糊）</span>
<span class="bc-row-desc">每多一层浮层，模糊增加多少</span>
</div><div class="bc-control">
<span class="bc-slider">
<input type="range" class="bc-range bc-blur-step-slider" min="0" max="8" step="1" value="2" aria-label="材质档位间隔（模糊）"/>
<span class="bc-range-value bc-blur-step-value">2px</span>
</span>
<button type="button" class="bc-blur-step-reset" data-act="blur-step-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
<div class="bc-row" data-row="max-blur"><div class="bc-row-text">
<span class="bc-row-title">最大模糊</span>
<span class="bc-row-desc">页面和面板叠加后的模糊上限</span>
</div><div class="bc-control">
<span class="bc-slider">
<input type="range" class="bc-range bc-max-blur-slider" min="0" max="16" step="1" value="8" aria-label="最大模糊"/>
<span class="bc-range-value bc-max-blur-value">8px</span>
</span>
<button type="button" class="bc-max-blur-reset" data-act="max-blur-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
<div class="bc-row" data-row="page-blur"><div class="bc-row-text">
<span class="bc-row-title">页面模糊</span>
<span class="bc-row-desc">给页面加模糊；关闭后页面只保留底色</span>
<span class="bc-row-hint" hidden>需要页面透明度低于 100%</span>
</div><div class="bc-control">
<button type="button" class="bc-pill bc-page-blur-toggle" data-act="page-blur" aria-pressed="true">已开</button>
<button type="button" class="bc-page-blur-reset" data-act="page-blur-reset" aria-label="恢复默认" title="恢复默认">${RESET_ICON}</button>
</div></div>
</div>
<div class="bc-group">
<div class="bc-row"><div class="bc-row-text">
<span class="bc-row-title">导入背景</span>
<span class="bc-row-desc" data-desc="media">支持常见图片格式和 MP4 / MOV 视频</span>
</div><div class="bc-control"><button type="button" class="bc-btn bc-pill" data-act="media">选择文件</button></div></div>
</div>
<div class="bc-group bc-themes" hidden>
<div class="bc-theme-head">
<h3 class="bc-theme-title">已保存的背景</h3>
<span class="bc-theme-count"></span>
</div>
<div class="bc-tabs" role="tablist" aria-label="背景分类">
<button type="button" role="tab" class="bc-tab" data-category="image" data-active="true" aria-selected="true">图片</button>
<button type="button" role="tab" class="bc-tab" data-category="video" aria-selected="false">视频</button>
</div>
<div class="bc-theme-panel">
<div class="bc-theme-list"></div>
<p class="bc-empty" hidden></p>
</div>
</div>
<div class="bc-group">
<div class="bc-row"><div class="bc-row-text">
<span class="bc-row-title">打开皮肤中心</span>
<span class="bc-row-desc">浏览并一键应用在线皮肤</span>
</div><div class="bc-control"><button type="button" class="bc-btn bc-pill" data-act="gallery">打开</button></div></div>
<div class="bc-row"><div class="bc-row-text">
<span class="bc-row-title">清除背景</span>
<span class="bc-row-desc">恢复 DSH 默认外观</span>
</div><div class="bc-control"><button type="button" class="bc-btn bc-pill" data-act="clear">清除</button></div></div>
</div>`;

  const fileInput = document.createElement("input");
  fileInput.id = "beauticode-console-file";
  fileInput.type = "file";
  fileInput.accept = MEDIA_ACCEPT;

  document.body.append(fileInput);

  const soundBtn = page.querySelector('[data-act="sound"]');
  const readabilitySlider = page.querySelector(".bc-readability-slider");
  const readabilityValue = page.querySelector(".bc-readability-value");
  const readabilityReset = page.querySelector('[data-act="readability-reset"]');
  const dimSlider = page.querySelector(".bc-dim-slider");
  const dimValue = page.querySelector(".bc-dim-value");
  const dimReset = page.querySelector('[data-act="dim-reset"]');
  const blurSlider = page.querySelector(".bc-blur-slider");
  const blurValue = page.querySelector(".bc-blur-value");
  const blurReset = page.querySelector('[data-act="blur-reset"]');
  const pageMaterialSlider = page.querySelector(".bc-page-material-slider");
  const pageMaterialValue = page.querySelector(".bc-page-material-value");
  const pageMaterialReset = page.querySelector('[data-act="page-material-reset"]');
  const alphaStepSlider = page.querySelector(".bc-alpha-step-slider");
  const alphaStepValue = page.querySelector(".bc-alpha-step-value");
  const alphaStepReset = page.querySelector('[data-act="alpha-step-reset"]');
  const blurStepSlider = page.querySelector(".bc-blur-step-slider");
  const blurStepValue = page.querySelector(".bc-blur-step-value");
  const blurStepReset = page.querySelector('[data-act="blur-step-reset"]');
  const maxBlurSlider = page.querySelector(".bc-max-blur-slider");
  const maxBlurValue = page.querySelector(".bc-max-blur-value");
  const maxBlurReset = page.querySelector('[data-act="max-blur-reset"]');
  const pageBlurBtn = page.querySelector('[data-act="page-blur"]');
  const pageBlurReset = page.querySelector('[data-act="page-blur-reset"]');
  const pageBlurHint = page.querySelector(".bc-row-hint");
  const fullscreenRow = page.querySelector('[data-row="fullscreen"]');
  const fullscreenBtn = page.querySelector('[data-act="fullscreen"]');
  const themesBox = page.querySelector(".bc-themes");
  const themeList = page.querySelector(".bc-theme-list");
  const themeEmpty = page.querySelector(".bc-empty");
  const themeCount = page.querySelector(".bc-theme-count");
  const themeTabs = Array.from(page.querySelectorAll(".bc-tab"));
  const msgEl = page.querySelector(".bc-msg");
  const mediaBtn = page.querySelector('[data-act="media"]');
  const AUTO_DIM_PERCENT = 49;
  // The field feedback (t17/t18) settled the panel default at 60%: the plate
  // still hides the transcript, but the wallpaper reads through more. A stored
  // value (for example 35) is kept as-is; only unset/reset rows land here.
  const AUTO_READABILITY_PERCENT = 60;
  // Layered material preferences, frozen in docs/adr/0011-dsh-layered-material.md
  // §3.3 (the panel and page-blur defaults were revised by the t17/t18 field
  // feedback). The keys are shared with readability.js: when it is loaded (it
  // always is in the host) the console writes through its API so the ramp, the
  // stored value and the repaint stay one transaction; otherwise the console
  // writes the same keys and the html-level variables itself, which is the
  // ADR's fallback contract. See materialApi().
  const MATERIAL_DEFAULTS = { page: 30, alphaStep: 8, blurStep: 2, maxBlur: 8 };
  const MATERIAL_LIMITS = {
    page: [0, 100],
    alphaStep: [0, 30],
    blurStep: [0, 8],
    maxBlur: [0, 16],
  };
  const MATERIAL_KEYS = {
    page: "beauticode-page-material",
    alphaStep: "beauticode-material-alpha-step",
    blurStep: "beauticode-material-blur-step",
    maxBlur: "beauticode-material-max-blur",
  };
  // The panel channel keeps the key and the helper readability.js already owns.
  const PANEL_KEY = "beauticode-readable-surfaces";
  // Page blur is on by default (t17/t18): only the literal "false" opts out. It
  // is a boolean, not a step, so it keeps its own key outside MATERIAL_KEYS.
  const PAGE_BLUR_KEY = "beauticode-page-blur";
  // The reset arrow and the initial state share this default, so the row can
  // never say "off" while the material still ships on (or the reverse).
  const AUTO_PAGE_BLUR = true;
  const MATERIAL_KEY_LIST = [...Object.values(MATERIAL_KEYS), PANEL_KEY, PAGE_BLUR_KEY];
  // The nested-material direction is fixed to "up" (越上层越实) by t21; the key
  // and the row are gone, and `beauticode-material-direction` is no longer in
  // the storage whitelist, so an old value is simply ignored.
  const material = {
    page: MATERIAL_DEFAULTS.page,
    alphaStep: MATERIAL_DEFAULTS.alphaStep,
    blurStep: MATERIAL_DEFAULTS.blurStep,
    maxBlur: MATERIAL_DEFAULTS.maxBlur,
    pageBlur: AUTO_PAGE_BLUR,
  };
  let busy = false;
  let muted = true;
  let currentThemeId = "";
  // /ui/status reports whether the host lets the browser upload a managed copy.
  // It is true on every non-Windows platform, where /ui/pick can only answer
  // native_picker_unavailable. Cached here so the import buttons can decide
  // synchronously, inside the user gesture. Stay unset until that payload
  // arrives: treating the default as "Windows" would send the first macOS /
  // Linux click through /ui/pick and lose the gesture again.
  let importPolicyReady = false;
  let managedUploadAllowed = false;
  let dialogEl = null;
  let pageActive = false;
  let lastStatus = null;

  // The shadow is always a real percentage: an untouched profile reads the same
  // 49% default the stylesheet falls back to, so the slider, the label and the veil can
  // never disagree about which state the page is in.
  function renderDim() {
    const current = globalThis.BeauticodeBackgroundDim?.get?.() ?? null;
    const percent = current == null ? AUTO_DIM_PERCENT : Math.round(current * 100);
    dimSlider.value = String(percent);
    dimValue.textContent = `${percent}%`;
  }

  // The slider is the single source of truth, like the shadow and blur rows:
  // the label always shows the percentage the protection actually paints. 0% is
  // the opt-out and 60% the shipped default; a stored value wins over both.
  function renderReadability() {
    const current = globalThis.BeauticodeReadableSurfaces?.get?.();
    const percent = Number.isFinite(current) ? Math.round(current) : AUTO_READABILITY_PERCENT;
    if (readabilitySlider.value !== String(percent)) {
      readabilitySlider.value = String(percent);
    }
    const label = `${percent}%`;
    if (readabilityValue.textContent !== label) readabilityValue.textContent = label;
  }

  // Shared by the four material rows: write the value the slider applies, then
  // the label, so no row can keep a private copy of its number.
  function renderRange(slider, labelEl, value, suffix) {
    const text = `${value}${suffix}`;
    if (slider.value !== String(value)) slider.value = String(value);
    if (labelEl.textContent !== text) labelEl.textContent = text;
  }

  function renderMaterial() {
    // The saved page strength is the opacity of the gray scrim.
    renderRange(pageMaterialSlider, pageMaterialValue, 100 - material.page, "%");
    renderRange(alphaStepSlider, alphaStepValue, material.alphaStep, "%");
    renderRange(blurStepSlider, blurStepValue, material.blurStep, "px");
    renderRange(maxBlurSlider, maxBlurValue, material.maxBlur, "px");
    renderPageBlur();
  }

  // The page blur switch is on by default: with no page plate there is nothing
  // for the backplate to sit on, so the row greys out and says why instead of
  // silently storing an option with no effect.
  function renderPageBlur() {
    const available = material.page > 0;
    const label = material.pageBlur ? "已开" : "已关";
    if (pageBlurBtn.textContent !== label) pageBlurBtn.textContent = label;
    pageBlurBtn.setAttribute("aria-pressed", material.pageBlur ? "true" : "false");
    pageBlurBtn.disabled = !available;
    pageBlurReset.disabled = !available;
    if (pageBlurHint.hidden !== available) pageBlurHint.hidden = available;
  }

  // Storage may be denied (private mode, quota) and may hold anything at all.
  // Every read failure and every invalid value falls back to the ADR default;
  // valid numbers are rounded and clamped into the row's own range.
  function readStoredNumber(key, fallback, min, max) {
    let raw = null;
    try {
      raw = globalThis.localStorage?.getItem(key);
    } catch {
      return fallback;
    }
    if (raw == null) return fallback;
    const text = String(raw).trim();
    if (!text) return fallback;
    const n = Number(text);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  // Page blur is on by default: only the literal "false" opts out; a missing
  // key, a denied read and anything else read as "on" (same rule readability.js
  // applies). Keep the two implementations in step - the console uses this only
  // when the live bridge is unavailable.
  function readStoredPageBlur() {
    try {
      return globalThis.localStorage?.getItem(PAGE_BLUR_KEY) !== "false";
    } catch {
      return true;
    }
  }

  // readability.js owns the material: its state, the storage writes and the
  // repaint are one transaction behind this API, so a slider move has to go
  // through it or the in-memory ramp would go stale and overwrite the variables
  // on its next scan. Older plugin builds (and the test harness) expose only
  // get/set for the panel channel; then the console writes the keys and the
  // html-level variables itself, exactly as the ADR specifies.
  function materialApi() {
    const api = globalThis.BeauticodeReadableSurfaces;
    if (!api || typeof api !== "object") return null;
    const complete =
      typeof api.getPage === "function" &&
      typeof api.setPage === "function" &&
      typeof api.getMaterial === "function" &&
      typeof api.setMaterial === "function";
    if (!complete) return null;
    // Probe one read: a bridge that cannot answer is worse than no bridge, and
    // the standalone path below still honors every preference.
    try {
      return Number.isFinite(Number(api.getPage())) ? api : null;
    } catch {
      return null;
    }
  }

  // The page blur has its own two-method bridge: it exists in the
  // layered-material build but not in older plugin versions, and it must keep
  // working even when only one of the two channels is available.
  function pageBlurApi() {
    const api = globalThis.BeauticodeReadableSurfaces;
    if (!api || typeof api !== "object") return null;
    const complete =
      typeof api.getPageBlur === "function" && typeof api.setPageBlur === "function";
    if (!complete) return null;
    // Probe one read, for the same reason materialApi() does: a bridge that
    // cannot answer is worse than no bridge, because it would silently skip
    // publishing the html flag the page blur's CSS needs.
    try {
      return typeof api.getPageBlur() === "boolean" ? api : null;
    } catch {
      return null;
    }
  }

  function readPageBlur() {
    const api = pageBlurApi();
    if (api) {
      try {
        const published = api.getPageBlur();
        if (typeof published === "boolean") return published;
      } catch {
        // A half-loaded bridge must not take the settings page down with it.
      }
    }
    return readStoredPageBlur();
  }

  function readMaterial() {
    let api = materialApi();
    let published = null;
    let livePage = NaN;
    if (api) {
      try {
        published = api.getMaterial() ?? null;
        livePage = Number(api.getPage());
      } catch {
        // A half-loaded bridge must not take the settings page down with it.
        api = null;
        published = null;
      }
    }
    for (const name of ["page", "alphaStep", "blurStep", "maxBlur"]) {
      const [min, max] = MATERIAL_LIMITS[name];
      const live = Number(name === "page" ? livePage : published?.[name]);
      material[name] = Number.isFinite(live)
        ? Math.min(max, Math.max(min, Math.round(live)))
        : readStoredNumber(MATERIAL_KEYS[name], MATERIAL_DEFAULTS[name], min, max);
    }
    material.pageBlur = readPageBlur();
  }

  function writeStored(key, value) {
    try {
      globalThis.localStorage?.setItem(key, String(value));
    } catch {
      // A denied write still applies to this window; the next successful write
      // persists whatever the row holds by then.
    }
  }

  function dispatchWindowEvent(name) {
    try {
      globalThis.dispatchEvent?.(new CustomEvent(name));
    } catch {
      // An engine without CustomEvent just misses the notification; the
      // variables below are already authoritative.
    }
  }

  // The ADR's html-level contract. readability.js keys every material rule off
  // these, so writing them here is what makes a slider move take effect when
  // the live material API is not available.
  function applyMaterial() {
    const root = document.documentElement;
    if (!root) return;
    if (material.page > 0) {
      root.dataset.bcPageMaterial = "true";
      root.style?.setProperty?.("--bc-page-material-strength", String(material.page));
    } else {
      delete root.dataset.bcPageMaterial;
      root.style?.removeProperty?.("--bc-page-material-strength");
    }
    root.style?.setProperty?.("--bc-material-alpha-step", String(material.alphaStep));
    root.style?.setProperty?.("--bc-material-blur-step", String(material.blurStep));
    root.style?.setProperty?.("--bc-material-max-blur", String(material.maxBlur));
    // The page blur flag gates the backplate CSS: it needs both this html flag
    // and the page root's own blur marker, and page 0% keeps the stored option
    // while removing the flag (the row stays disabled and says why).
    if (material.pageBlur && material.page > 0) root.dataset.bcPageBlur = "true";
    else delete root.dataset.bcPageBlur;
    dispatchWindowEvent("beauticode-material-change");
  }

  function writeMaterialValue(name, value) {
    const api = materialApi();
    if (api) {
      try {
        if (name === "page") api.setPage(value);
        else api.setMaterial({ [name]: value });
        return;
      } catch {
        // A broken bridge falls through to the standalone write below.
      }
    }
    writeStored(MATERIAL_KEYS[name], value);
    applyMaterial();
  }

  function writeMaterialPageBlur(enabled) {
    const api = pageBlurApi();
    if (api) {
      try {
        api.setPageBlur(enabled);
        return;
      } catch {
        // A broken bridge falls through to the standalone write below.
      }
    }
    writeStored(PAGE_BLUR_KEY, enabled ? "true" : "false");
    applyMaterial();
  }

  function setMaterialValue(name, value) {
    const limits = MATERIAL_LIMITS[name];
    const n = Number(value);
    if (!limits || !Number.isFinite(n)) return;
    const [min, max] = limits;
    material[name] = Math.min(max, Math.max(min, Math.round(n)));
    writeMaterialValue(name, material[name]);
    renderMaterial();
  }

  function setMaterialPageBlur(enabled) {
    material.pageBlur = Boolean(enabled);
    writeMaterialPageBlur(material.pageBlur);
    renderMaterial();
  }

  function isOurs(node) {
    for (let el = node; el; el = el.parentElement ?? null) {
      if (String(el.id || "").startsWith("beauticode-")) return true;
    }
    return false;
  }

  // React renders the settings dialog only while it is open, and its class names
  // are build-generated hashes. Identify it structurally instead. Fail closed:
  // if any part of the signature is missing we inject nothing rather than guess
  // a container and land in the wrong place.
  function findSettingsDialog() {
    for (const el of document.querySelectorAll('[aria-modal="true"]')) {
      if (el.getAttribute("role") !== "dialog") continue;
      if (isOurs(el)) continue;
      if (!el.querySelector("nav")) continue;
      const anchors = el.querySelectorAll('[data-slot="settings.section"]');
      if (!anchors.length || !anchors[anchors.length - 1].parentElement) continue;
      return el;
    }
    return null;
  }

  // Never build a selector from aria-labelledby: React useId values look like
  // ":r1:" and are not valid CSS identifiers, so querySelector would throw.
  function findNavList(dialog, nav) {
    const titleId = dialog.getAttribute("aria-labelledby") || "";
    let fallback = null;
    for (const child of nav.children) {
      if (titleId && child.id === titleId) continue;
      if (child.querySelector("button")) return child;
      if (!fallback) fallback = child;
    }
    return fallback;
  }

  function lastChild(node) {
    return node.children[node.children.length - 1] ?? null;
  }

  // Idempotent: re-parents our two nodes only when React has moved or dropped
  // them, and reads no layout. Runs after every mutation batch.
  function mount(dialog) {
    const nav = dialog.querySelector("nav");
    if (!nav) return false;
    const list = findNavList(dialog, nav);
    if (!list) return false;
    const anchors = dialog.querySelectorAll('[data-slot="settings.section"]');
    const anchor = anchors[anchors.length - 1];
    const options = anchor.parentElement;
    if (!options) return false;
    if (navButton.parentElement !== list || lastChild(list) !== navButton) {
      list.append(navButton);
    }
    if (page.parentElement !== options || page.previousElementSibling !== anchor) {
      options.insertBefore(page, anchor.nextElementSibling);
    }
    return true;
  }

  function setPageActive(active) {
    if (active === pageActive && page.hidden === !active) return;
    pageActive = active;
    page.hidden = !active;
    if (!dialogEl) return;
    if (!active) {
      dialogEl.removeAttribute("data-bc-page");
      navButton.removeAttribute("aria-current");
      return;
    }
    dialogEl.setAttribute("data-bc-page", "on");
    navButton.setAttribute("aria-current", "true");
    renderReadability();
    renderMaterial();
    renderDim();
    renderBlur();
    void refresh();
    const options = page.parentElement;
    if (options) options.scrollTop = 0;
  }

  function teardown() {
    if (dialogEl) dialogEl.removeEventListener?.("click", onDialogClick, true);
    dialogEl = null;
    pageActive = false;
    page.hidden = true;
    navButton.removeAttribute("aria-current");
    navButton.remove();
    page.remove();
  }

  // React changes its active section only from a nav-cell click, and buttons fire
  // click for keyboard activation too, so a capture-phase listener on the dialog
  // is a complete reverse switch — and it runs before React re-renders.

  // Mirrors renderDim(): the slider is the single source of truth and the value
  // label always shows the percentage that is actually applied.
  function renderBlur() {
    const current = globalThis.BeauticodeBackgroundBlur?.get?.() ?? 0;
    const percent = Math.round(current);
    if (blurSlider.value !== String(percent)) blurSlider.value = String(percent);
    const label = `${percent}%`;
    if (blurValue.textContent !== label) blurValue.textContent = label;
  }

  function onDialogClick(event) {
    if (!pageActive || !dialogEl) return;
    const nav = dialogEl.querySelector("nav");
    if (!nav || !nav.contains(event.target)) return;
    if (navButton.contains(event.target)) return;
    setPageActive(false);
  }

  function isVisibleSlot(el) {
    if (!el || el.isConnected === false) return false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.hidden) return false;
      if (cur.getAttribute?.("aria-hidden") === "true") return false;
      if (cur.style && (cur.style.display === "none" || cur.style.visibility === "hidden" || cur.style.visibility === "collapse")) {
        return false;
      }
      if (typeof getComputedStyle === "function") {
        try {
          const cs = getComputedStyle(cur);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse" || parseFloat(cs.opacity) === 0)) {
            return false;
          }
        } catch {
          /* ignore */
        }
      }
    }
    const hasLayout = Boolean(document.documentElement && (document.documentElement.clientWidth > 0 || document.documentElement.clientHeight > 0));
    if (hasLayout && typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        // DSH 0.2 renders the settings slot with display: contents. Its button
        // owns the box. Keep the original slot as the insertion point.
        if (typeof getComputedStyle !== "function" || getComputedStyle(el).display !== "contents") return false;
        return Array.from(el.querySelectorAll("button")).some(isVisibleSlot);
      }
    }
    return true;
  }

  function findVisibleSettingsSlot() {
    const slots = document.querySelectorAll('[data-slot="sidebar.settings"]');
    for (const candidate of slots) {
      if (isVisibleSlot(candidate)) return candidate;
    }
    return null;
  }

  function syncSidebarEntry() {
    const slot = findVisibleSettingsSlot();
    if (!slot || !slot.parentElement) {
      if (sidebarEntryBtn.parentElement) sidebarEntryBtn.remove();
      return;
    }
    const container = slot.parentElement;
    if (sidebarEntryBtn.parentElement !== container || sidebarEntryBtn.nextElementSibling !== slot) {
      container.insertBefore(sidebarEntryBtn, slot);
    }
  }

  function sync() {
    syncSidebarEntry();
    const found = findSettingsDialog();
    if (!found) {
      if (dialogEl) teardown();
      return;
    }
    if (found !== dialogEl) {
      // Closing and reopening settings mounts a brand-new dialog: reset to the
      // React page rather than restoring our section on a node React replaced.
      teardown();
      dialogEl = found;
      dialogEl.addEventListener("click", onDialogClick, true);
      void refresh();
    }
    if (!mount(dialogEl)) return;
    if (pageActive) {
      dialogEl.setAttribute("data-bc-page", "on");
      navButton.setAttribute("aria-current", "true");
      page.hidden = false;
    }
  }

  function showMessage(text) {
    if (!text) {
      msgEl.hidden = true;
      msgEl.textContent = "";
      return;
    }
    msgEl.hidden = false;
    msgEl.textContent = text;
  }

  function syncImportControls() {
    const locked = busy || !importPolicyReady;
    mediaBtn.disabled = locked;
  }

  function renderStatus(data) {
    lastStatus = data;
    if (!data?.ok) {
      if (data?.error) showMessage(data.error);
      syncImportControls();
      return;
    }
    if (typeof data?.importPolicy?.managedUploadAllowed === "boolean") {
      importPolicyReady = true;
      managedUploadAllowed = data.importPolicy.managedUploadAllowed === true;
    }
    syncImportControls();
    if (typeof data.themeId === "string" && data.themeId) {
      currentThemeId = data.themeId;
    } else if (data.atmosphere === "gallery") {
      currentThemeId = "builtin-gallery";
    } else {
      currentThemeId = "";
    }
    muted = data.muted !== false;
    soundBtn.classList.toggle("on", !muted);
    soundBtn.textContent = muted ? "已关" : "已开";
    soundBtn.setAttribute("aria-pressed", muted ? "false" : "true");
    const themes = Array.isArray(data.themes) ? data.themes : [];
    if (themes.length === 0) {
      themesBox.hidden = true;
      themeList.innerHTML = "";
      themeCount.textContent = "";
      return;
    }
    themesBox.hidden = false;
    // Follow the background in use until the user picks a category themselves,
    // so the list never opens on a category that hides the active entry.
    const active = themes.find((theme) => theme.id === currentThemeId);
    if (!themeCategoryPinned && active) themeCategory = categoryOfTheme(active);
    const visible = themes.filter((theme) => categoryOfTheme(theme) === themeCategory);
    themeList.innerHTML = visible
      .map((theme) => {
        const del =
          theme.bundled === true
            ? ""
            : `<button type="button" class="bc-theme-del" data-theme-delete="${escapeAttr(theme.id)}" data-theme-name="${escapeAttr(theme.name)}" aria-label="删除 ${escapeAttr(theme.name)}">×</button>`;
        const source =
          theme.sourceMode === "local" ? "本地" : theme.bundled ? "内置" : "托管";
        const selected = theme.id === currentThemeId;
        const current = selected ? ' aria-current="true"' : "";
        // The one in use is marked the way a configured model is marked: a
        // small green dot right after the name and its tag, nothing else.
        const dot = selected
          ? '<span class="bc-theme-dot" role="img" aria-label="当前使用" title="当前使用"></span>'
          : "";
        return `<div class="bc-theme-row"><button type="button" class="bc-theme-item" data-theme-id="${escapeAttr(theme.id)}"${current}><span class="bc-theme-name">${escapeText(theme.name)}</span><span class="bc-source">${source}</span>${dot}</button>${del}</div>`;
      })
      .join("");
    themeCount.textContent = String(visible.length);
    for (const tab of themeTabs) {
      const on = tab.dataset.category === themeCategory;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      if (on) tab.setAttribute("data-active", "true");
      else tab.removeAttribute("data-active");
    }
    themeEmpty.textContent = `还没有保存的${categoryLabelOf(themeCategory)}背景。`;
    themeEmpty.hidden = visible.length > 0;
  }

  function categoryOfTheme(theme) {
    return theme?.type === "video" ? "video" : "image";
  }

  function categoryLabelOf(id) {
    return THEME_CATEGORIES.find((category) => category.id === id)?.label ?? "图片";
  }

  function escapeText(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  }

  function escapeAttr(value) {
    return escapeText(value).replaceAll('"', "&quot;");
  }

  async function request(path, init, options = {}) {
    const timeoutMs = options.timeoutMs === 0 ? 0 : options.timeoutMs || 45_000;
    const controller = timeoutMs > 0 ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(new Error("background_request_timeout")), timeoutMs)
      : null;
    try {
      const response = await fetch(path, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
        headers: {
          ...(init?.headers || {}),
          ...(globalThis.__beauticodeTransport?.headers() ?? {}),
        },
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.ok === false) {
        const error = new Error(body?.error || `请求失败（${response.status}）`);
        error.status = response.status;
        error.code = body?.code || "";
        throw error;
      }
      return body;
    } catch (error) {
      if (controller?.signal.aborted) {
        // The browser only cancels its own fetch; a slow backend transaction
        // (managed-video copy or verify) may still commit afterwards. Don't
        // claim the previous background was preserved — report honestly.
        throw new Error(
          "背景操作超时，控件已恢复。操作可能仍在后台进行，请先查看当前背景状态再重试。",
        );
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function refresh() {
    try {
      renderStatus(await request("/__beauticode/ui/status"));
    } catch (error) {
      renderStatus({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  function pageControls() {
    return [...page.querySelectorAll(".bc-btn, .bc-theme-item, .bc-theme-del, .bc-tab")].filter(
      (el) => el.getAttribute("data-act") !== "sound",
    );
  }

  async function run(task) {
    if (busy) return;
    busy = true;
    page.dataset.busy = "true";
    let afterRun = null;
    for (const button of pageControls()) button.disabled = true;
    showMessage("正在处理，请稍候…");
    try {
      const result = await task();
      if (typeof result?.afterRun === "function") afterRun = result.afterRun;
      if (result?.theme?.id) currentThemeId = result.theme.id;
      if (result?.message) {
        const source =
          result.sourceMode === "local"
            ? "本地引用，未复制主媒体"
            : result.sourceMode === "managed"
              ? "托管副本"
              : "";
        const totalMs = Number(result.importTimings?.applyAndSaveMs ?? result.timings?.totalMs);
        const duration = Number.isFinite(totalMs) ? `${Math.round(totalMs)} ms` : "";
        showMessage([result.message, source, duration].filter(Boolean).join(" · "));
      } else {
        showMessage("");
      }
      await refresh();
    } catch (error) {
      showMessage(error instanceof Error ? error.message : String(error));
    } finally {
      busy = false;
      delete page.dataset.busy;
      for (const button of pageControls()) button.disabled = false;
      syncImportControls();
    }
    if (afterRun) queueMicrotask(afterRun);
  }

  function validateThemeName(value) {
    const name = String(value || "").trim();
    if (!name) return "主题名不能为空。";
    if (name.length > 80) return "主题名不能超过 80 个字符。";
    if (/[<>:"/\\|?*]/.test(name) || ![...name].every((ch) => ch.codePointAt(0) > 31)) {
      return '主题名不能包含 < > : " / \\ | ? * 或控制字符。';
    }
    return "";
  }

  function defaultThemeName(fileName) {
    const suggested = String(fileName || "")
      .replace(/\.[^.]+$/, "")
      .trim()
      .slice(0, 80);
    return suggested || "新主题";
  }

  function askThemeName(fileName, suggestedName, options = {}) {
    return new Promise((resolve) => {
      const dialog = document.createElement("div");
      dialog.id = "beauticode-name-dialog";
      dialog.innerHTML =
        '<div class="bc-name-card" role="dialog" aria-modal="true" aria-labelledby="beauticode-name-title">' +
        '<p id="beauticode-name-title" class="bc-name-title">给主题取个名字</p>' +
        `<p class="bc-name-file">${escapeText(fileName)}</p>` +
        (options.compatibilityUpload
          ? '<p class="bc-name-note">原生选择器不可用，兼容模式会复制媒体文件。</p>'
          : "") +
        `<input type="text" maxlength="80" aria-label="主题名称" value="${escapeAttr(suggestedName || defaultThemeName(fileName))}"/>` +
        '<p class="bc-name-error" hidden></p>' +
        '<div class="bc-name-actions"><button type="button" data-name="cancel">取消</button><button type="button" data-name="confirm">保存并应用</button></div>' +
        "</div>";
      document.body.append(dialog);
      const input = dialog.querySelector('input[aria-label="主题名称"]');
      const errorEl = dialog.querySelector(".bc-name-error");
      let closed = false;

      const close = (value) => {
        if (closed) return;
        closed = true;
        dialog.remove();
        resolve(value);
      };
      const confirm = () => {
        const error = validateThemeName(input.value);
        if (error) {
          errorEl.hidden = false;
          errorEl.textContent = error;
          input.focus();
          return;
        }
        close(input.value.trim());
      };
      dialog.querySelector('[data-name="confirm"]').addEventListener("click", confirm);
      dialog.querySelector('[data-name="cancel"]').addEventListener("click", () => close(null));
      input.addEventListener("input", () => {
        errorEl.hidden = true;
        errorEl.textContent = "";
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") confirm();
        if (event.key === "Escape") close(null);
      });
      dialog.addEventListener("click", (event) => {
        if (event.target === dialog) close(null);
      });
      input.focus();
      input.select();
    });
  }

  async function pickAndImport() {
    let picked;
    try {
      picked = await request(
        "/__beauticode/ui/pick",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "media" }),
        },
        // The user controls how long the native dialog stays open. Import and
        // theme switching still use the bounded request timeout above.
        { timeoutMs: 0 },
      );
    } catch (error) {
      if (error?.code !== "native_picker_unavailable") throw error;
      return {
        ok: true,
        afterRun: () => {
          fileInput.dataset.compatibilityUpload = "true";
          fileInput.click();
        },
      };
    }
    if (picked.cancelled) return { ok: true };
    const themeName = await askThemeName(
      picked.name,
      picked.suggestedThemeName,
    );
    if (!themeName) return { ok: true };
    return request("/__beauticode/ui/import-selected", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ selectionId: picked.selectionId, themeName }),
    });
  }

  // "Fullscreen" here means hiding the browser's own chrome — tab strip, address
  // bar, toolbar — so the page reads as a standalone app instead of a tab. The
  // Fullscreen API is the only thing a page is allowed to call for that, and
  // browsers only honour the request from inside a user gesture, so the call has
  // to stay synchronous in the click handler for exactly the reason the file
  // picker above does. Esc always exits, which is why the button label is only
  // a convenience: we re-read the real state instead of tracking our own.
  const FULLSCREEN_ENTER = ["requestFullscreen", "webkitRequestFullscreen"];
  const FULLSCREEN_EXIT = ["exitFullscreen", "webkitExitFullscreen"];
  function callFullscreen(owner, names) {
    for (const name of names) {
      const fn = owner?.[name];
      if (typeof fn !== "function") continue;
      try {
        return Promise.resolve(fn.call(owner, { navigationUI: "hide" }));
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return null;
  }
  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }
  function renderFullscreen() {
    const supported = FULLSCREEN_ENTER.some(
      (name) => typeof document.documentElement?.[name] === "function",
    );
    // Nothing to offer on a browser without the API, so drop the row rather
    // than leave a button that would do nothing.
    fullscreenRow.hidden = !supported;
    if (!supported) return;
    const on = fullscreenElement() != null;
    fullscreenBtn.textContent = on ? "退出全屏" : "进入全屏";
    fullscreenBtn.classList.toggle("on", on);
    fullscreenBtn.setAttribute("aria-pressed", on ? "true" : "false");
  }
  function toggleFullscreen() {
    const on = fullscreenElement() != null;
    const pending = callFullscreen(
      on ? document : document.documentElement,
      on ? FULLSCREEN_EXIT : FULLSCREEN_ENTER,
    );
    if (!pending) {
      showMessage("当前浏览器不支持全屏显示。");
      return;
    }
    pending.then(renderFullscreen, (error) => {
      showMessage(error instanceof Error ? error.message : String(error));
    });
  }

  navButton.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!pageActive) setPageActive(true);
  });
  // Safari (and WebKit generally) only opens a file picker when input.click()
  // runs synchronously inside the user-gesture handler, and refuses to open one
  // for an input hidden with display:none. On platforms that allow a managed
  // upload, open the picker right here rather than asking /ui/pick first: that
  // round trip pushed the click past the gesture, so the picker never appeared.
  function startImport() {
    if (!importPolicyReady) {
      showMessage("正在确认导入方式，请稍候再试。");
      return;
    }
    if (!managedUploadAllowed) {
      void run(() => pickAndImport());
      return;
    }
    fileInput.dataset.compatibilityUpload = "true";
    fileInput.click();
  }
  mediaBtn.addEventListener("click", () => {
    startImport();
  });
  syncImportControls();
  sidebarEntryBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (window.BeauticodeControlCenter) {
      window.BeauticodeControlCenter.open({ tab: "library" });
      return;
    }
    const slot = findVisibleSettingsSlot();
    const settingsBtn = slot?.querySelector?.("button");
    settingsBtn?.click?.();
  });
  page.querySelector('[data-act="control-center"]')?.addEventListener("click", () => {
    if (window.BeauticodeControlCenter) {
      window.BeauticodeControlCenter.open({ tab: "library" });
      return;
    }
    showMessage("控制中心脚本尚未加载。");
  });
  page.querySelector('[data-act="gallery"]').addEventListener("click", () => {
    // No setPageActive(false): the gallery is a fixed overlay above the dialog.
    if (window.BeauticodeGallery) {
      window.BeauticodeGallery.open().catch((error) => {
        showMessage(error instanceof Error ? error.message : String(error));
      });
      return;
    }
    showMessage("皮肤中心脚本尚未加载。");
  });
  page.querySelector('[data-act="clear"]').addEventListener("click", () => {
    void run(async () => {
      const result = await request("/__beauticode/ui/clear", { method: "POST" });
      currentThemeId = "";
      return result;
    });
  });
  soundBtn.addEventListener("click", () => {
    void (async () => {
      try {
        const result = await request("/__beauticode/ui/mode", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ muted: !muted }),
        });
        muted = result?.muted !== false;
        soundBtn.classList.toggle("on", !muted);
        soundBtn.textContent = muted ? "已关" : "已开";
        soundBtn.setAttribute("aria-pressed", muted ? "false" : "true");
        if (result?.message) showMessage(result.message);
      } catch (error) {
        showMessage(error instanceof Error ? error.message : String(error));
      }
    })();
  });
  readabilitySlider.addEventListener("input", (event) => {
    event.stopPropagation();
    const n = Number(readabilitySlider.value);
    if (!Number.isFinite(n)) return;
    globalThis.BeauticodeReadableSurfaces?.set?.(n);
    renderReadability();
  });
  readabilityReset.addEventListener("click", (event) => {
    event.stopPropagation();
    globalThis.BeauticodeReadableSurfaces?.set?.(AUTO_READABILITY_PERCENT);
    renderReadability();
  });
  globalThis.addEventListener?.("beauticode-readability-change", renderReadability);
  renderReadability();
  pageMaterialSlider.addEventListener("input", (event) => {
    event.stopPropagation();
    setMaterialValue("page", 100 - Number(pageMaterialSlider.value));
  });
  pageMaterialReset.addEventListener("click", (event) => {
    event.stopPropagation();
    setMaterialValue("page", MATERIAL_DEFAULTS.page);
  });
  alphaStepSlider.addEventListener("input", (event) => {
    event.stopPropagation();
    setMaterialValue("alphaStep", alphaStepSlider.value);
  });
  alphaStepReset.addEventListener("click", (event) => {
    event.stopPropagation();
    setMaterialValue("alphaStep", MATERIAL_DEFAULTS.alphaStep);
  });
  blurStepSlider.addEventListener("input", (event) => {
    event.stopPropagation();
    setMaterialValue("blurStep", blurStepSlider.value);
  });
  blurStepReset.addEventListener("click", (event) => {
    event.stopPropagation();
    setMaterialValue("blurStep", MATERIAL_DEFAULTS.blurStep);
  });
  maxBlurSlider.addEventListener("input", (event) => {
    event.stopPropagation();
    setMaterialValue("maxBlur", maxBlurSlider.value);
  });
  maxBlurReset.addEventListener("click", (event) => {
    event.stopPropagation();
    setMaterialValue("maxBlur", MATERIAL_DEFAULTS.maxBlur);
  });
  pageBlurBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    // Disabled while the page channel is 0%; the click is then a no-op rather
    // than a stored option with nothing to apply it to.
    if (pageBlurBtn.disabled) return;
    setMaterialPageBlur(!material.pageBlur);
  });
  pageBlurReset.addEventListener("click", (event) => {
    event.stopPropagation();
    if (pageBlurReset.disabled) return;
    setMaterialPageBlur(AUTO_PAGE_BLUR);
  });
  // Same-origin windows share the preferences through storage: a change made in
  // one window must reach the other window's labels, variables and material.
  globalThis.addEventListener?.("storage", (event) => {
    const key = event?.key ?? null;
    // null means another window called storage.clear(): re-read everything.
    if (key != null && !MATERIAL_KEY_LIST.includes(key)) return;
    if (key == null || key !== PANEL_KEY) {
      // readability.js' own storage listener runs first and re-applies; only the
      // standalone path has to publish the variables here. A build that knows
      // the material API but not the page-blur bridge still needs the html flag
      // written locally, so that combination applies too.
      readMaterial();
      if (!materialApi() || !pageBlurApi()) applyMaterial();
      renderMaterial();
    }
    // The panel strength reaches the console through the shared global; only the
    // label needs refreshing.
    if (key == null || key === PANEL_KEY) renderReadability();
  });
  // Load the stored preferences before the dialog is ever opened: the material
  // applies to the whole app, not only to this page.
  readMaterial();
  if (!materialApi() || !pageBlurApi()) applyMaterial();
  renderMaterial();
  dimSlider.addEventListener("input", () => {
    const n = Number(dimSlider.value);
    if (!Number.isFinite(n)) return;
    globalThis.BeauticodeBackgroundDim?.set?.(n / 100);
    renderDim();
  });
  dimReset.addEventListener("click", (event) => {
    event.stopPropagation();
    // Write the value the row means by "default" instead of dropping back to a
    // separate auto state the slider cannot show.
    globalThis.BeauticodeBackgroundDim?.set?.(AUTO_DIM_PERCENT / 100);
    renderDim();
  });
  blurSlider.addEventListener("input", (event) => {
    event.stopPropagation();
    const n = Number(blurSlider.value);
    if (!Number.isFinite(n)) return;
    globalThis.BeauticodeBackgroundBlur?.set?.(n);
    renderBlur();
  });
  blurReset.addEventListener("click", (event) => {
    event.stopPropagation();
    globalThis.BeauticodeBackgroundBlur?.set?.(0);
    renderBlur();
  });
  renderDim();
  fullscreenBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleFullscreen();
  });
  // Esc leaves fullscreen without going through our button, so the label is
  // driven by the browser's state rather than by what we last asked for.
  document.addEventListener("fullscreenchange", renderFullscreen);
  document.addEventListener("webkitfullscreenchange", renderFullscreen);
  renderFullscreen();
  // Tabs, with the arrow-key movement a tablist is expected to have.
  function selectThemeCategory(next) {
    themeCategory = next === "video" ? "video" : "image";
    themeCategoryPinned = true;
    if (lastStatus) renderStatus(lastStatus);
  }
  for (const tab of themeTabs) {
    tab.addEventListener("click", (event) => {
      event.stopPropagation();
      selectThemeCategory(tab.dataset.category);
    });
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const index = themeTabs.indexOf(tab);
      const step = event.key === "ArrowRight" ? 1 : -1;
      const next = themeTabs[(index + step + themeTabs.length) % themeTabs.length];
      selectThemeCategory(next.dataset.category);
      next.focus?.();
    });
  }
  themeList.addEventListener("click", (event) => {
    const del = event.target.closest("[data-theme-delete]");
    if (del) {
      event.stopPropagation();
      const id = del.getAttribute("data-theme-delete") || "";
      const name = del.getAttribute("data-theme-name") || "主题";
      if (!id) return;
      if (!window.confirm(`确定删除主题「${name}」？`)) return;
      void run(async () => {
        const result = await request("/__beauticode/ui/theme/delete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id }),
        });
        if (currentThemeId === id) currentThemeId = "";
        return result;
      });
      return;
    }
    const item = event.target.closest("[data-theme-id]");
    if (!item) return;
    const targetThemeId = item.getAttribute("data-theme-id") || "";
    void run(async () => {
      const result = await request("/__beauticode/ui/theme/use", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: targetThemeId }),
      });
      currentThemeId = targetThemeId;
      globalThis.BeauticodeAtmosphere?.setWindowMode?.(
        currentThemeId === "builtin-gallery" ? "on" : "closed",
      );
      return result;
    });
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    const compatibilityUpload = fileInput.dataset.compatibilityUpload === "true";
    fileInput.value = "";
    delete fileInput.dataset.compatibilityUpload;
    if (!file) return;
    void run(async () => {
      const themeName = await askThemeName(file.name, defaultThemeName(file.name), {
        compatibilityUpload,
      });
      if (!themeName) return { ok: true };
      return request("/__beauticode/ui/import", {
        method: "POST",
        headers: {
          "x-beauticode-filename": encodeURIComponent(file.name),
          "x-beauticode-theme-name": encodeURIComponent(themeName),
        },
        body: file,
      });
    });
  });
  document.addEventListener("beauticode-gallery-installed", () => {
    void refresh();
  });

  let syncQueued = false;
  function scheduleSync() {
    if (syncQueued) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      sync();
    });
  }
  new MutationObserver((records) => {
    if (
      Array.isArray(records) &&
      records.length > 0 &&
      records.every((r) => sidebarEntryBtn.contains(r.target) || page.contains(r.target) || navButton.contains(r.target))
    ) {
      return;
    }
    scheduleSync();
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "class", "hidden", "aria-hidden"],
  });
  // Drift safety net: one query per second, no layout reads.
  setInterval(sync, 1000);
  sync();
})();
