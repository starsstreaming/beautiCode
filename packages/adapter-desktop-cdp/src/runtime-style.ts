export const installedCheck = `var existing=document.getElementById(ENTRY);
var existingStyle=document.getElementById(STYLE);
var existingStage=document.getElementById('beauticode-bg-stage');
// A host contract can add a selector without changing the shared renderer version.
var installedCss=existingStyle&&existingStyle.textContent;
var currentContract=installedCss&&CFG.contract.flattenSelectors.every(function(s){return installedCss.includes(s)});
if(root.getAttribute('data-bc-desktop-build')===CFG.build&&existing&&document.getElementById(PANEL)&&currentContract&&existingStage)return 'already-installed';
if(window.__bcDesktopDispose){try{window.__bcDesktopDispose()}catch(e){}}
if(window.__bcDesktopAbort){try{window.__bcDesktopAbort.abort()}catch(e){}}
var aborter=new AbortController();window.__bcDesktopAbort=aborter;
document.querySelectorAll('[data-bc-desktop="'+CFG.kind+'"]').forEach(function(n){if(n.id!=='beauticode-bg-stage')n.remove()});

`;

export const themeStyles = `function themeNodes(){return [CFG.theme&&CFG.theme.classElementSelector?document.querySelector(CFG.theme.classElementSelector):null,root,document.body].filter(Boolean)}
function hasToken(tokens,n){return Array.isArray(tokens)&&tokens.some(function(t){return n.classList.contains(t)})}
function hasRootValue(values,n){var attr=CFG.theme&&CFG.theme.rootAttribute;return !!attr&&Array.isArray(values)&&values.indexOf(n.getAttribute(attr))!==-1}
function hostTheme(){
  var theme=CFG.theme||{};
  var nodes=themeNodes();for(var i=0;i<nodes.length;i++){var n=nodes[i];
    if(hasToken(theme.highContrastLightClassTokens,n))return 'high-contrast-light';
    if(hasToken(theme.highContrastClassTokens,n)||hasRootValue(theme.highContrastAttributeValues,n))return 'high-contrast';
    if(hasToken(theme.darkClassTokens,n)||hasRootValue(theme.darkAttributeValues,n))return 'dark';
    if(hasToken(theme.lightClassTokens,n)||hasRootValue(theme.lightAttributeValues,n))return 'light';
  }
  if(theme.cssThemeVariable){var cssValue=getComputedStyle(root).getPropertyValue(theme.cssThemeVariable).trim();if(cssValue==='dark'||cssValue==='light')return cssValue}
  try{return window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}catch(e){return 'dark'}
}
var lastTheme='';
var themeObserver=null;
var themeMedia=null;
function refreshTheme(){var next=hostTheme();if(next===lastTheme)return false;lastTheme=next;root.setAttribute('data-bc-theme',next);root.setAttribute('data-bc-light',next==='light'||next==='high-contrast-light'?'true':'false');return true}
function observeTheme(){
  if(themeObserver)themeObserver.disconnect();
  themeObserver=new MutationObserver(function(){refreshTheme();if(document.body!==themeObserverBody)attachThemeBody()});
  var attrs=(CFG.theme&&CFG.theme.observeAttributes)||['class','data-theme'];
  themeObserver.observe(root,{attributes:true,attributeFilter:attrs,childList:true,subtree:true});
  var themeObserverBody=null;
  function attachThemeBody(){if(!document.body||document.body===themeObserverBody)return;themeObserverBody=document.body;themeObserver.observe(themeObserverBody,{attributes:true,attributeFilter:attrs});}
  attachThemeBody();
  refreshTheme();
  themeMedia=window.matchMedia?window.matchMedia('(prefers-color-scheme: dark)'):null;
  if(themeMedia){if(themeMedia.addEventListener)themeMedia.addEventListener('change',refreshTheme);else if(themeMedia.addListener)themeMedia.addListener(refreshTheme)}
  window.__bcDesktopThemeObserver=themeObserver;window.__bcDesktopThemeMedia=themeMedia;
  aborter.signal.addEventListener('abort',function(){if(themeObserver)themeObserver.disconnect();if(themeMedia){if(themeMedia.removeEventListener)themeMedia.removeEventListener('change',refreshTheme);else if(themeMedia.removeListener)themeMedia.removeListener(refreshTheme)}}, {once:true});
}
observeTheme();
var style=document.createElement('style');style.id=STYLE;style.setAttribute('data-bc-desktop',CFG.kind);
function scope(selectors){return selectors.map(function(selector){return 'html[data-bc-active="true"] '+selector}).join(',')}
var backdrop=scope(CFG.contract.backdropSelectors);
var surfaces=scope(CFG.contract.surfaceSelectors);
var flatten=scope(CFG.contract.flattenSelectors);
var reading=(CFG.contract.readingSelectors||[]).map(function(s){return 'html[data-bc-active="true"]:is([data-bc-light="true"],[data-bc-theme="high-contrast"]) '+s}).join(',');
var opaque=scope(['[role="dialog"]','[role="alertdialog"]','[role="menu"]','[role="listbox"]','[role="tooltip"]'].concat(CFG.contract.opaqueSelectors||[]));
function scopeFlag(flag,selectors){return (selectors||[]).map(function(selector){return 'html[data-bc-active="true"]['+flag+'] '+selector}).join(',')}
var readableCss=scopeFlag('data-bc-readable-surfaces="false"',CFG.contract.readabilitySelectors);
var readableFlattenCss=scopeFlag('data-bc-readable-surfaces="false"',CFG.contract.readabilityFlattenSelectors);
var hostPlate=CFG.surfaceBaseVariable?'html{--bc-surface-base:var('+CFG.surfaceBaseVariable+',#1f1f1f)}html[data-bc-theme="light"],html[data-bc-theme="high-contrast-light"]{--bc-surface-base:var('+CFG.surfaceBaseVariable+',#fff)}':'';
var readableRule=readableCss?readableCss+'{background-color:color-mix(in srgb,var(--bc-surface-base) var(--bc-surface-alpha-pct),transparent)!important;background-image:none!important;backdrop-filter:none!important}':'';
var readableFlattenRule=readableFlattenCss?readableFlattenCss+'{background-color:transparent!important;background-image:none!important}':'';
style.textContent='html{--bc-surface-base:#1f1f1f;--bc-surface-alpha-pct:82%;--bc-scrim-val:.28;--bc-bg-blur:0px;--bc-stage-fallback:#101114;--bc-scrim-rgb:0,0,0;--bc-panel-bg:rgba(31,31,31,.97);--bc-panel-text:#eee;--bc-panel-border:rgba(255,255,255,.18);--bc-control-bg:rgba(255,255,255,.08);--bc-control-border:rgba(255,255,255,.17);--bc-overlay-rgb:0,0,0}' +
  // A light host reads its text off the white veil, not off panel plates (same
  // call as the Codex adapter): reading surfaces get no floor and the veil takes
  // the contrast, so the wallpaper stays visible. High contrast still floors at
  // 100% below.
  'html[data-bc-theme="light"]{--bc-surface-base:#fff;--bc-scrim-val:.48;--bc-reading-min:0%;--bc-stage-fallback:#f7f8fa;--bc-scrim-rgb:255,255,255;--bc-panel-bg:rgba(255,255,255,.97);--bc-panel-text:#202124;--bc-panel-border:rgba(0,0,0,.16);--bc-control-bg:rgba(0,0,0,.05);--bc-control-border:rgba(0,0,0,.16);--bc-overlay-rgb:255,255,255}' +
  'html[data-bc-theme="high-contrast"]{--bc-surface-base:#000;--bc-surface-alpha-pct:90%;--bc-scrim-val:.18;--bc-stage-fallback:#000;--bc-scrim-rgb:0,0,0;--bc-panel-bg:#000;--bc-panel-text:#fff;--bc-panel-border:#fff;--bc-control-bg:#000;--bc-control-border:#fff;--bc-overlay-rgb:0,0,0}' +
  'html[data-bc-theme="high-contrast-light"]{--bc-surface-base:#fff;--bc-stage-fallback:#fff;--bc-scrim-rgb:255,255,255;--bc-panel-bg:#fff;--bc-panel-text:#000;--bc-panel-border:#000;--bc-control-bg:#fff;--bc-control-border:#000;--bc-overlay-rgb:255,255,255}' +
  'html[data-bc-active="true"],html[data-bc-active="true"] body{background:transparent!important}body{isolation:isolate}' +
  '#beauticode-bg-stage{position:fixed;inset:0;z-index:-1;overflow:hidden;pointer-events:none;background:var(--bc-stage-fallback)}' +
  'html[data-bc-active="true"] #beauticode-bg-stage{background:var(--bc-stage-fallback)}' +
  // The media keeps its exact box: growing it shifted the picture and, when the
  // width could not follow the offset, left a bare strip that showed the page
  // behind. Blur is opt-in as well — a per-frame convolution must not sit on the
  // default path.
  '#beauticode-bg-stage .bc-media{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;pointer-events:none}' +
  '#beauticode-bg-stage iframe.bc-media{border:0;background:transparent}' +
  'html[data-bc-blur-user] #beauticode-bg-stage .bc-media{filter:blur(var(--bc-bg-blur))}' +
  '#beauticode-bg-stage:after{content:"";position:absolute;inset:0;background:transparent;pointer-events:none}' +
  'html[data-bc-active="true"] #beauticode-bg-stage:after{background:rgba(var(--bc-scrim-rgb),var(--bc-scrim-val))}' +
  (backdrop?backdrop+'{background-color:transparent!important;background-image:none!important}':'') +
  (surfaces?surfaces+'{background-color:color-mix(in srgb,var(--bc-surface-base) var(--bc-surface-alpha-pct),transparent)!important;backdrop-filter:none!important}':'') +
  (flatten?flatten+'{background-color:transparent!important;background-image:none!important}':'') +
  'html[data-bc-theme^="high-contrast"]{--bc-reading-min:100%}' +
  (reading?reading+'{background-color:color-mix(in srgb,var(--bc-surface-base) max(var(--bc-reading-min,0%),var(--bc-surface-alpha-pct)),transparent)!important}':'') +
  opaque+'{background-color:var(--bc-surface-base)!important}' +
  hostPlate+readableRule+readableFlattenRule +
  '.bc-desktop-settings{position:static;width:100%;margin:24px 0 0;padding:0;background:transparent!important;color:inherit;border:0;box-shadow:none;font:inherit}' +
  '.bc-desktop-settings[hidden]{display:none!important}' +
  '.bc-desktop-pop,.bc-desktop-dialog *,.bc-desktop-pop *{box-sizing:border-box}' +
  '.bc-desktop-pop{position:fixed;z-index:2147483000;width:340px;max-height:calc(100vh - 24px);overflow:auto;padding:6px;border-radius:16px;background:var(--bc-panel-bg);color:var(--bc-panel-text);border:1px solid var(--bc-panel-border);box-shadow:0 22px 55px rgba(0,0,0,.42);font:14px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;display:none}' +
  '.bc-desktop-item{display:flex;align-items:center;gap:10px;min-height:46px;padding:7px 10px;border-radius:10px}.bc-desktop-item:hover{background:var(--bc-control-bg)}' +
  '.bc-desktop-item>svg{width:18px;flex:none}.bc-desktop-title{flex:1}.bc-desktop-ctl{display:flex;align-items:center;gap:6px}.bc-desktop-val{width:36px;text-align:right;font-size:12px;opacity:.65}.bc-desktop-item input[type=range]{width:105px;accent-color:currentColor}' +
  '.bc-desktop-pill{border:1px solid var(--bc-control-border);border-radius:999px;padding:5px 11px;background:var(--bc-control-bg);color:inherit;cursor:pointer;font:inherit;font-size:12px}.bc-desktop-sep{height:1px;background:var(--bc-panel-border);margin:2px 8px}' +
  '.bc-desktop-settings h2{margin:0 4px 8px;font:inherit;font-size:12px;font-weight:500;line-height:16px;color:color-mix(in srgb,currentColor 50%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-intro{margin:0 4px 10px;font-size:12px;line-height:1.5;color:color-mix(in srgb,currentColor 45%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-group{border-radius:12px;overflow:hidden;background:#fff;box-shadow:0 0 0 1px color-mix(in srgb,currentColor 6%,transparent)}' +
  'html[data-bc-theme="dark"] .bc-desktop-settings .bc-desktop-group,html[data-bc-theme="high-contrast"] .bc-desktop-settings .bc-desktop-group{background:#1f1f1f;box-shadow:0 0 0 1px rgba(255,255,255,.08)}' +
  '.bc-desktop-settings .bc-desktop-item{min-height:52px;padding:0 12px 0 16px;border-radius:0;gap:12px;background:transparent}' +
  '.bc-desktop-settings .bc-desktop-item:hover{background:transparent}' +
  '.bc-desktop-settings .bc-desktop-item+.bc-desktop-item{box-shadow:inset 0 1px 0 color-mix(in srgb,currentColor 7%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-title{font-size:14px;font-weight:500;line-height:22px}' +
  '.bc-desktop-glyph{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:9px;flex:none;background:var(--bc-glyph-bg,#f2f3f5);color:var(--bc-glyph-fg,#4e5969)}' +
  '.bc-desktop-glyph svg{width:16px;height:16px}' +
  '.bc-desktop-glyph[data-kind="readability"]{--bc-glyph-bg:#e8f1ff;--bc-glyph-fg:#0066ff}' +
  '.bc-desktop-glyph[data-kind="dim"]{--bc-glyph-bg:#f2f3f5;--bc-glyph-fg:#4e5969}' +
  '.bc-desktop-glyph[data-kind="alpha"]{--bc-glyph-bg:#e6f7ff;--bc-glyph-fg:#0ea5e9}' +
  '.bc-desktop-glyph[data-kind="blur"]{--bc-glyph-bg:#f3eeff;--bc-glyph-fg:#8b5cf6}' +
  '.bc-desktop-glyph[data-kind="sound"]{--bc-glyph-bg:#e8fff4;--bc-glyph-fg:#10b981}' +
  '.bc-desktop-glyph[data-kind="import"]{--bc-glyph-bg:#fff4e5;--bc-glyph-fg:#f59e0b}' +
  '.bc-desktop-glyph[data-kind="skin"]{--bc-glyph-bg:#fff0f6;--bc-glyph-fg:#ec4899}' +
  '.bc-desktop-glyph[data-kind="library"]{--bc-glyph-bg:#eef2ff;--bc-glyph-fg:#6366f1}' +
  '.bc-desktop-glyph[data-kind="clear"]{--bc-glyph-bg:#fff1f0;--bc-glyph-fg:#ef4444}' +
  'html[data-bc-theme="dark"] .bc-desktop-glyph,html[data-bc-theme="high-contrast"] .bc-desktop-glyph{background:color-mix(in srgb,var(--bc-glyph-fg) 22%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-copy{display:flex;flex-direction:column;min-width:0;flex:1;gap:2px;padding:8px 0}' +
  '.bc-desktop-settings .bc-desktop-desc{font-size:12px;font-weight:400;line-height:1.4;color:color-mix(in srgb,currentColor 50%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-reset{width:18px;height:18px;margin-left:2px;border:0;border-radius:50%;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:13px;line-height:1;opacity:.45;transition:background .15s,opacity .15s}' +
  '.bc-desktop-settings .bc-desktop-reset:hover{background:color-mix(in srgb,currentColor 8%,transparent);opacity:.8}' +
  '.bc-desktop-themes{padding:12px 16px 14px;box-shadow:inset 0 1px 0 color-mix(in srgb,currentColor 7%,transparent)}' +
  '.bc-desktop-theme-head{font-size:14px;font-weight:500;line-height:22px;margin:2px 0 8px}' +
  '.bc-desktop-tabs{display:inline-flex;gap:2px;padding:2px;margin-bottom:10px;border-radius:9px;background:color-mix(in srgb,currentColor 6%,transparent)}' +
  '.bc-desktop-tab{border:0;border-radius:7px;background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;line-height:20px;padding:2px 10px;opacity:.6;transition:background .15s,opacity .15s}' +
  '.bc-desktop-tab[data-active="true"]{background:#fff;opacity:1;font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}' +
  'html[data-bc-theme="dark"] .bc-desktop-tab[data-active="true"]{background:rgba(255,255,255,.14);box-shadow:none}' +
  '.bc-desktop-settings .bc-desktop-theme{width:100%;padding:10px 12px;margin:6px 0;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 9%,transparent);background:transparent;transition:background .15s,border-color .15s}' +
  '.bc-desktop-settings .bc-desktop-theme:hover{background:color-mix(in srgb,currentColor 4%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-theme[data-active="true"]{border-color:#0066ff;background:color-mix(in srgb,#0066ff 6%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-ctl{margin-left:auto}' +
  '.bc-desktop-settings .bc-desktop-val{width:38px;font-size:13px;font-weight:400;opacity:1;color:color-mix(in srgb,currentColor 50%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-item input[type=range]{-webkit-appearance:none;appearance:none;width:104px;height:20px;margin:0;background:transparent;cursor:pointer}' +
  '.bc-desktop-settings .bc-desktop-item input[type=range]::-webkit-slider-runnable-track{height:3px;border-radius:999px;background:linear-gradient(to right,currentColor 0 var(--bc-range-pct,0%),color-mix(in srgb,currentColor 14%,transparent) var(--bc-range-pct,0%) 100%)}' +
  '.bc-desktop-settings .bc-desktop-item input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;margin-top:-5.5px;border-radius:50%;background:currentColor;box-shadow:0 1px 3px rgba(0,0,0,.28)}' +
  '.bc-desktop-settings .bc-desktop-item input[type=range]::-moz-range-track{height:3px;border-radius:999px;background:color-mix(in srgb,currentColor 14%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-item input[type=range]::-moz-range-progress{height:3px;border-radius:999px;background:currentColor}' +
  '.bc-desktop-settings .bc-desktop-item input[type=range]::-moz-range-thumb{width:14px;height:14px;border:0;border-radius:50%;background:currentColor;box-shadow:0 1px 3px rgba(0,0,0,.28)}' +
  '.bc-desktop-settings .bc-desktop-link{width:100%;border:0;font:inherit;text-align:left;cursor:pointer;color:inherit}' +
  '.bc-desktop-settings .bc-desktop-link:hover{background:color-mix(in srgb,currentColor 4%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-hint{margin-left:auto;font-size:14px;font-weight:400;color:color-mix(in srgb,currentColor 50%,transparent)}' +
  '.bc-desktop-settings .bc-desktop-chevron{width:14px;height:14px;flex:none;opacity:.4}' +
  '.bc-desktop-settings .bc-switch{width:38px;height:22px;margin-left:auto;padding:2px;border:0;border-radius:999px;background:color-mix(in srgb,currentColor 16%,transparent);cursor:pointer;transition:background .15s}' +
  '.bc-desktop-settings .bc-switch span{display:block;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .16s ease}' +
  '.bc-desktop-settings .bc-switch[aria-pressed="true"]{background:#0066ff}' +
  '.bc-desktop-settings .bc-switch[aria-checked="true"] span{transform:translateX(16px);background:#fff}' +
  '.bc-desktop-settings .bc-desktop-item[data-disabled="true"]{opacity:.38;pointer-events:none}' +
  '.bc-desktop-settings .bc-desktop-msg{min-height:0;padding:8px 2px 0;font-size:12px;opacity:1;color:color-mix(in srgb,currentColor 55%,transparent)}' +
  '.bc-desktop-msg{padding:7px 10px 4px;min-height:22px;font-size:12px;opacity:.68}' +
  // The host sets pointer-events:none on body while its own modal is open.
  // The name and theme dialogs are mounted on body, so that value reaches
  // them and their buttons paint without ever receiving a click.
  '.bc-desktop-dialog{position:fixed;inset:0;z-index:2147483100;display:grid;place-items:center;padding:20px;background:rgba(var(--bc-overlay-rgb),.55);pointer-events:auto}.bc-desktop-dialog[hidden]{display:none}.bc-desktop-dialog *{pointer-events:auto}' +
  '.bc-desktop-card{width:min(430px,calc(100vw - 40px));max-height:min(620px,calc(100vh - 40px));overflow:auto;padding:18px;border-radius:17px;background:var(--bc-panel-bg);color:var(--bc-panel-text);border:1px solid var(--bc-panel-border);box-shadow:0 22px 55px rgba(0,0,0,.42);font:14px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}' +
  '.bc-desktop-card h2{margin:0 0 12px;font-size:17px}.bc-desktop-card input[type=text]{width:100%;height:40px;padding:0 11px;border-radius:10px;border:1px solid var(--bc-control-border);background:var(--bc-control-bg);color:inherit;font:inherit}.bc-desktop-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px}.bc-desktop-error{color:#ff8585;font-size:12px}.bc-desktop-theme{display:flex;align-items:center;width:100%;gap:9px;padding:10px;margin:7px 0;border-radius:11px;border:1px solid var(--bc-control-border);background:var(--bc-control-bg);color:inherit;text-align:left;cursor:pointer}.bc-desktop-theme-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bc-desktop-kind{font-size:12px;opacity:.6}.bc-desktop-dot{width:8px;height:8px;border-radius:50%;border:1px solid currentColor}.bc-desktop-theme[data-active=true] .bc-desktop-dot{background:#25c995;border-color:#25c995}' +
  'html[data-bc-theme="high-contrast"] .bc-desktop-pop,html[data-bc-theme="high-contrast"] .bc-desktop-card{border-width:2px;box-shadow:0 0 0 1px #fff,0 22px 55px rgba(0,0,0,.7)}';
document.head.appendChild(style);

`;
