import { installedCheck, themeStyles } from "./runtime-style.js";
import { entryMount } from "./runtime-entry.js";
import { themePanel } from "./runtime-panel.js";
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from "@beauticode/core";
import type { DesktopCdpHostKind, DesktopCdpHostSpec } from "./types.js";

export const DESKTOP_BACKGROUND_SCHEMA = "beauticode.desktop-background.v1";
export const DESKTOP_BACKGROUND_VERSION = "v1.25";

/**
 * Host-parameterized renderer payload. Media bytes never cross Runtime.evaluate:
 * the runner uses DOM.setFileInputFiles and this payload consumes the resulting
 * File as a blob URL, so a multi-gigabyte video has constant Node-side memory.
 */
export function buildDesktopBackgroundInjection(
  spec: DesktopCdpHostSpec,
  galleryUrl = "",
): string {
  const config = {
    kind: spec.kind,
    build: DESKTOP_BACKGROUND_VERSION,
    anchorSelector: spec.anchorSelector,
    anchorText: spec.anchorText,
    anchorTexts: spec.anchorTexts || [spec.anchorText],
    imageExtensions: IMAGE_EXTENSIONS,
    videoExtensions: VIDEO_EXTENSIONS,
    mount: spec.mount,
    popupTopInset: spec.popupTopInset,
    strings: spec.strings,
    contract: spec.contract,
    theme: spec.theme,
    galleryUrl,
    schema: DESKTOP_BACKGROUND_SCHEMA,
    settings: spec.settings,
    surfaceBaseVariable: spec.surfaceBaseVariable,
    videoFrame: spec.videoFrame === true,
  };
  return `(function(){
var CFG=${JSON.stringify(config)};
var BC='beauticode-'+CFG.kind+'-background';
var ENTRY=BC+'-entry', PANEL=BC+'-panel', STYLE=BC+'-style';
var root=document.documentElement;
${installedCheck}${entryMount}${themeStyles}var stage=document.getElementById('beauticode-bg-stage');
if(!stage){stage=document.createElement('div');stage.id='beauticode-bg-stage';stage.setAttribute('data-bc-desktop',CFG.kind);document.body.insertBefore(stage,document.body.firstChild)}

var PERSIST=window.__bcDesktopPersistStore||{schema:CFG.schema,wallpaper:null,cleared:false,dim:49,blur:0,alpha:100,muted:true,readable:true,themes:[],activeThemeId:null};
window.__bcDesktopApplyResult=window.__bcDesktopApplyResult||{};
window.__bcDesktopPersistStore=PERSIST;if(!Array.isArray(PERSIST.themes))PERSIST.themes=[];if(PERSIST.readable!==false)PERSIST.readable=true;
function persist(){PERSIST.schema=CFG.schema;window.__bcDesktopPersistDirty=(window.__bcDesktopPersistDirty||0)+1}
window.__bcDesktopPersistGet=function(){return JSON.stringify(PERSIST)};
var pendingBackgroundSwitches=[];
window.__bcDesktopTakeBackgroundSwitches=function(){return pendingBackgroundSwitches.splice(0)};
var mediaGeneration=0, pendingMedia=new Set(), disposed=false;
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
function mediaVideo(el){
  if(el.tagName==='VIDEO')return el;
  try{return el.tagName==='IFRAME'&&el.contentDocument?el.contentDocument.querySelector('video'):null}catch(e){return null}
}
function releaseMedia(el){
  var video=mediaVideo(el);
  if(video){video.__bcStopEnergy?.();video.pause();video.removeAttribute('src');video.load()}
  var url=el.dataset.blobUrl;
  if(url){
    try{var urls=el.tagName==='IFRAME'?el.contentWindow&&el.contentWindow.URL:URL;if(urls)urls.revokeObjectURL(url)}catch(e){}
    delete el.dataset.blobUrl;
  }
  el.remove();
}
function invalidateMedia(){
  mediaGeneration++;pendingMedia.forEach(function(cancel){cancel()});pendingMedia.clear();
  var pending=window.__bcDesktopPendingFile;
  if(pending&&pending.requestId)receipt(pending.requestId,{status:'error',error:'stale media selection'});
  window.__bcDesktopPendingFile=null;
}
function clearMedia(){invalidateMedia();stage.querySelectorAll('.bc-media').forEach(releaseMedia);root.removeAttribute('data-bc-active');root.removeAttribute('data-bc-media')}
window.__bcDesktopDispose=function(){
  if(disposed)return;
  disposed=true;
  if(varsFrame!==null)cancelAnimationFrame(varsFrame);
  clearMedia();aborter.abort();window.__bcDesktopApplyResult={};delete window.__bcDesktopPendingFile;
};
function receipt(id,result){if(disposed)return;var results=window.__bcDesktopApplyResult;results[id]=result;var keys=Object.keys(results);while(keys.length>64)delete results[keys.shift()]}
function setVars(){root.style.setProperty('--bc-scrim-val',String(Math.max(0,Math.min(100,+PERSIST.dim||0))/100));root.style.setProperty('--bc-bg-blur',(Math.max(0,Math.min(100,+PERSIST.blur||0))*.09).toFixed(2)+'px');root.style.setProperty('--bc-surface-alpha-pct',(100-Math.max(0,Math.min(100,+PERSIST.alpha||0)))+'%');var b=Math.max(0,Math.min(100,+PERSIST.blur||0));if(b>0)root.setAttribute('data-bc-blur-user','');else root.removeAttribute('data-bc-blur-user')}
// Repainting the whole scrim/surface layer on every pointer sample makes a drag
// stutter and then jump. Coalesce visual updates to one per frame; the slider
// value itself still updates synchronously.
var varsFrame=null;
function queueVars(){
  if(varsFrame!==null)return;
  varsFrame=requestAnimationFrame(function(){varsFrame=null;if(!disposed)setVars()});
}
setVars();

${themePanel}function closePop(){if(!settingsMode)pop.style.display='none'}
function openPop(){if(settingsMode)return;pop.style.display='block';var safeTop=Math.max(0,Number(CFG.popupTopInset)||12),safeMin=safeTop+1,bottom=12;pop.style.maxHeight=Math.max(0,innerHeight-safeMin-bottom)+'px';var r=entry.getBoundingClientRect(),w=pop.offsetWidth||340,h=pop.offsetHeight||520,x=Math.max(12,Math.min(r.left,innerWidth-w-12)),y=r.bottom+8;if(y+h>innerHeight-bottom)y=r.top-h-8;y=Math.max(safeMin,Math.min(y,innerHeight-bottom-h));pop.style.left=x+'px';pop.style.top=y+'px'}
if(!settingsMode){
  entry.addEventListener('click',function(e){e.preventDefault();e.stopImmediatePropagation();pop.style.display==='block'?closePop():openPop()},{capture:true,signal:aborter.signal});
  entry.addEventListener('keydown',function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();entry.click()}},{capture:true,signal:aborter.signal});
  document.addEventListener('mousedown',function(e){if(pop.style.display==='block'&&!pop.contains(e.target)&&!entry.contains(e.target))closePop()},{signal:aborter.signal});
}

var libraryDialog, libraryRequestId, libraryTrigger, requestLibrary;
function closeLibrary(){
  libraryDialog.hidden=true;
  libraryRequestId=null;
  window.__bcDesktopLibraryRequest=null;
  if(libraryTrigger&&libraryTrigger.isConnected)libraryTrigger.focus();
}
if(settingsMode){
  libraryDialog=node('div','bc-desktop-dialog');
  libraryDialog.hidden=true;libraryDialog.setAttribute('data-bc-desktop',CFG.kind);
  var libraryCard=node('div','bc-desktop-card'),libraryTitle=node('h2',null,CFG.strings.wallpaperLibrary);
  var libraryList=node('div'),libraryStatus=node('p'),libraryActions=node('div','bc-desktop-actions');
  var libraryPrevious=pill('上一页'),libraryNext=pill('下一页'),libraryClose=pill(CFG.strings.close);
  libraryTitle.id=BC+'-library-title';
  libraryCard.setAttribute('role','dialog');libraryCard.setAttribute('aria-modal','true');libraryCard.setAttribute('aria-labelledby',libraryTitle.id);
  libraryStatus.setAttribute('role','status');libraryList.dataset.list='library';
  libraryActions.append(libraryPrevious,libraryNext,libraryClose);
  libraryCard.append(libraryTitle,libraryStatus,libraryList,libraryActions);
  libraryDialog.append(libraryCard);document.body.append(libraryDialog);
  libraryClose.onclick=closeLibrary;

  requestLibrary=function(offset, refresh){
    libraryRequestId=Date.now()+'-'+Math.random();
    libraryDialog.hidden=false;
    libraryStatus.textContent='正在读取本机壁纸库…';libraryList.replaceChildren();
    libraryPrevious.disabled=true;libraryNext.disabled=true;libraryClose.focus();
    window.__bcDesktopLibraryRequest={requestId:libraryRequestId,offset:offset,refresh:refresh===true};
  };
  window.__bcDesktopShowLibrary=function(requestId,page){
    if(disposed||libraryDialog.hidden||requestId!==libraryRequestId)return false;
    libraryStatus.textContent=page.items.length?'':'没有找到可用的本机壁纸。';
    page.items.forEach(function(item){
      var b=node('button','bc-desktop-theme');b.type='button';
      b.append(node('span','bc-desktop-theme-name',item.title),node('span','bc-desktop-kind',kindLabel(item.type)));
      b.onclick=function(){closeLibrary();openName({libraryId:item.id},item.title,item.title)};
      libraryList.append(b);
    });
    libraryPrevious.disabled=page.offset===0;
    libraryPrevious.onclick=function(){requestLibrary(Math.max(0,page.offset-page.limit))};
    libraryNext.disabled=page.offset+page.limit>=page.total;
    libraryNext.onclick=function(){requestLibrary(page.offset+page.limit)};
    return true;
  };
}

pop.addEventListener('click',function(e){
  var tab=e.target.closest('[data-theme-tab]');
  if(tab){
    themeCategory=tab.dataset.themeTab;
    pop.querySelectorAll('[data-theme-tab]').forEach(function(n){n.dataset.active=String(n===tab)});
    renderThemes();return;
  }
  var a=e.target.closest('[data-action]');
  if(!a)return;
  switch(a.dataset.action){
    case 'readability':
      PERSIST.readable=!PERSIST.readable;syncReadability();persist();break;
    case 'import':
      window.__bcDesktopPickRequest=Date.now();say(CFG.strings.chooseFile);closePop();break;
    case 'themes':
      renderThemes();savedDialog.hidden=false;closePop();break;
    case 'skin':
      window.__bcDesktopSkinCenterRequest=Date.now();closePop();break;
    case 'library':
      if(requestLibrary){libraryTrigger=a;requestLibrary(0,true)}break;
    case 'dim-reset':
      PERSIST.dim=dim.setValue(49);setVars();persist();break;
    case 'blur-reset':
      PERSIST.blur=blur.setValue(0);setVars();persist();break;
    case 'sound':
      PERSIST.muted=!PERSIST.muted;
      stage.querySelectorAll('.bc-media').forEach(function(el){var v=mediaVideo(el);if(v)v.muted=PERSIST.muted});
      syncSound();persist();break;
    case 'clear':
      clearMedia();closeName();window.__bcDesktopApplyRequest=null;window.__bcDesktopPendingFile=null;
      PERSIST.wallpaper=null;PERSIST.cleared=true;PERSIST.activeThemeId=null;persist();closePop();break;
  }
},{signal:aborter.signal});
document.addEventListener('keydown',function(e){
  if(e.key!=='Escape')return;
  if(!nameDialog.hidden)closeName();
  else if(libraryDialog&&!libraryDialog.hidden)closeLibrary();
  else if(!savedDialog.hidden)savedDialog.hidden=true;
  else{closePop();return}
  e.preventDefault();e.stopPropagation();
},{capture:true,signal:aborter.signal});

if(settingsMode){
  function ownText(el){
    return [...el.childNodes].filter(function(child){return child.nodeType===3}).map(function(child){return child.textContent}).join('').trim();
  }
  function appearanceHost(){
    var modal=document.querySelector(CFG.settings.modalSelector);
    if(!modal)return null;
    var visible=function(el){return el.getClientRects().length>0&&getComputedStyle(el).visibility==='visible'};
    var title=[...modal.querySelectorAll('*')].find(function(el){return ownText(el)===CFG.settings.pageTitle&&visible(el)});
    for(var host=title;host&&host!==modal;host=host.parentElement){
      if((host.innerText||'').includes(CFG.settings.pageMarker))return host;
    }
    return null;
  }
  function placeSettings(){
    var host=appearanceHost();
    var parent=host||root;
    if(pop.parentElement!==parent)parent.append(pop);
    pop.hidden=!host;
    if(!host&&!libraryDialog.hidden)closeLibrary();
  }
  var settingsObserver=new MutationObserver(function(records){
    if(records.every(function(record){return pop.contains(record.target)||libraryDialog.contains(record.target)}))return;
    placeSettings();
  });
  placeSettings();
  settingsObserver.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','style','hidden','aria-hidden']});
  aborter.signal.addEventListener('abort',function(){settingsObserver.disconnect()},{once:true});
}

window.__bcDesktopStateReadOnly=function(){
  msg.setAttribute('role','alert');
  say('旧配置无法安全载入或超过容量上限（200 条、256 KiB）。已保留原文件，请先备份并修复配置。');
};
window.__bcDesktopRestoreState=function(raw){
  try{
    var s=typeof raw==='string'?JSON.parse(raw):raw;
    if(!s||typeof s!=='object'||Array.isArray(s)||
      (s.themes!=null&&(!Array.isArray(s.themes)||s.themes.length>200))||
      new TextEncoder().encode(JSON.stringify(s)).length>256*1024){
      window.__bcDesktopStateReadOnly();
      return false;
    }
    if(s.themes&&s.themes.some(function(t){
      return !t||typeof t.id!=='string'||!t.id||typeof t.name!=='string'||
        typeof t.path!=='string'||!t.path.trim()||
        (t.type!=='image'&&t.type!=='video'&&!(settingsMode&&t.type==='scene'));
    })){
      window.__bcDesktopStateReadOnly();
      return false;
    }
    PERSIST.schema=CFG.schema;
    PERSIST.wallpaper=typeof s.wallpaper==='string'?s.wallpaper:null;
    PERSIST.cleared=!!s.cleared;
    PERSIST.dim=dim.setValue(Number.isFinite(+s.dim)?+s.dim:49);
    PERSIST.blur=blur.setValue(Number.isFinite(+s.blur)?+s.blur:0);
    PERSIST.alpha=alpha.setValue(Number.isFinite(+s.alpha)?+s.alpha:100);
    PERSIST.muted=s.muted!==false;
    PERSIST.readable=s.readable!==false;
    PERSIST.themes=Array.isArray(s.themes)?s.themes:[];
    PERSIST.activeThemeId=typeof s.activeThemeId==='string'?s.activeThemeId:null;
    syncSound();syncReadability();setVars();syncThemes();
    if(PERSIST.cleared)clearMedia();
    else if(PERSIST.wallpaper){
      var t=PERSIST.themes.find(function(x){return x.id===PERSIST.activeThemeId||x.path===PERSIST.wallpaper});
      window.__bcDesktopApplyRequest={requestId:'restore-'+Date.now(),mode:'restore',path:PERSIST.wallpaper,name:t?t.name:'',themeId:t?t.id:null,save:false};
    }
    return true;
  }catch(e){window.__bcDesktopStateReadOnly();return false}
};
window.__bcDesktopApplyGallery=function(path,name,provenance){window.__bcDesktopApplyRequest={requestId:'gallery-'+Date.now(),mode:'gallery',path:String(path),name:String(name||'Skin'),provenance:provenance||null,themeId:null,save:true};return true};
root.setAttribute('data-bc-desktop-host',CFG.kind);root.setAttribute('data-bc-desktop-build',CFG.build);return 'ok';
})()`;
}

export function buildDesktopBackgroundCleanup(kind: DesktopCdpHostKind): string {
  return `(()=>{
    if(window.__bcDesktopDispose)window.__bcDesktopDispose();
    if(window.__bcDesktopAbort)window.__bcDesktopAbort.abort();
    if(window.__bcDesktopHistoryRestore)window.__bcDesktopHistoryRestore();
    if(window.__bcDesktopSettingsObserver)window.__bcDesktopSettingsObserver.disconnect();
    if(window.__bcDesktopThemeObserver)window.__bcDesktopThemeObserver.disconnect();
    document.querySelectorAll('[data-bc-desktop="${kind}"]').forEach(n=>n.remove());
    document.getElementById('beauticode-star-invitation')?.remove();
    const root=document.documentElement;
    for(const attr of ['desktop-host','desktop-build','active','media','light','theme','blur-user','settings','readable-surfaces']){
      root.removeAttribute('data-bc-'+attr);
    }
    for(const name of ['--bc-scrim-val','--bc-bg-blur','--bc-surface-alpha-pct'])root.style.removeProperty(name);
    for(const key of ['Abort','ThemeObserver','ThemeMedia','SettingsObserver','HistoryRestore','PersistStore',
      'PersistGet','PersistDirty','RestoreState','StateReadOnly','PrepareFile','ApplyResult','PendingFile','Dispose','ApplyGallery',
      'ApplyRequest','PickRequest','SkinCenterRequest','LibraryRequest','ShowLibrary','Message','TakeBackgroundSwitches']){
      delete window['__bcDesktop'+key];
    }
    return 'cleaned';
  })()`;
}
