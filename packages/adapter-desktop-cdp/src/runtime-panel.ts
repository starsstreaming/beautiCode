export const themePanel = `var pop=document.createElement('div');pop.id=PANEL;pop.className=settingsMode?'bc-desktop-settings':'bc-desktop-pop';pop.setAttribute('data-bc-desktop',CFG.kind);if(!settingsMode)document.body.appendChild(pop);
function row(title,control,action,glyphKind){var r=node('div','bc-desktop-item'),t=node('span','bc-desktop-title',title),ctl=node('span','bc-desktop-ctl');var g=glyphKind?glyph(glyphKind):null;if(g)r.appendChild(g);else if(!settingsMode)r.appendChild(icon());ctl.appendChild(control);r.append(t,ctl);if(action)r.dataset.action=action;return r}
function pill(text,action){var b=document.createElement('button');b.type='button';b.className='bc-desktop-pill';b.textContent=text;if(action)b.dataset.action=action;return b}
function slider(value,label){
  var box=node('span'),input=node('input','bc-desktop-range'),val=node('span','bc-desktop-val');
  input.type='range';input.min='0';input.max='100';input.setAttribute('aria-label',label);
  function paint(){
    var text=input.value+'%';
    val.textContent=text;input.style.setProperty('--bc-range-pct',text);input.setAttribute('aria-valuetext',text);
  }
  box.setValue=function(next){input.value=String(next);paint();return Number(input.value)};
  box.setValue(value);input.addEventListener('input',paint);box.append(input,val);box.input=input;
  return box;
}
function switchBtn(action,pressed,label){var b=document.createElement('button');b.type='button';b.className='bc-switch';b.dataset.action=action;b.setAttribute('role','switch');b.setAttribute('aria-label',label);b.setAttribute('aria-checked',String(pressed));b.appendChild(document.createElement('span'));return b}
function chevron(){var ns='http://www.w3.org/2000/svg',s=document.createElementNS(ns,'svg');s.setAttribute('viewBox','0 0 16 16');s.setAttribute('class','bc-desktop-chevron');s.setAttribute('aria-hidden','true');var p=document.createElementNS(ns,'path');p.setAttribute('d','M6 3.5 10.5 8 6 12.5');p.setAttribute('fill','none');p.setAttribute('stroke','currentColor');p.setAttribute('stroke-width','1.6');p.setAttribute('stroke-linecap','round');p.setAttribute('stroke-linejoin','round');s.appendChild(p);return s}
function linkRow(title,hint,action,desc,glyphKind){var b=document.createElement('button');b.type='button';b.className='bc-desktop-item bc-desktop-link';b.dataset.action=action;var hintNode=node('span','bc-desktop-hint',hint);var titleNode=node('span','bc-desktop-title',title);var g=glyphKind?glyph(glyphKind):null;if(g)b.appendChild(g);if(desc){var copy=node('div','bc-desktop-copy');copy.append(titleNode,node('span','bc-desktop-desc',desc));b.append(copy,hintNode,chevron())}else b.append(titleNode,hintNode,chevron());b.hintNode=hintNode;return b}
function resetBtn(action){var b=document.createElement('button');b.type='button';b.className='bc-desktop-reset';b.dataset.action=action;b.setAttribute('aria-label','恢复默认');b.textContent='↺';return b}
var dim=slider(PERSIST.dim,CFG.strings.dim),blur=slider(PERSIST.blur,CFG.strings.blur),alpha=slider(PERSIST.alpha,CFG.strings.transparency),sound,themes,readability=null,alphaRow;
var themeCategory='image',inlineList=null,themePanel=null;
if(settingsMode){
  readability=switchBtn('readability',PERSIST.readable!==false,CFG.settings.readability);
  sound=switchBtn('sound',!PERSIST.muted,CFG.strings.sound);
  alphaRow=row(CFG.strings.transparency,alpha,null,'alpha');alphaRow.dataset.alphaRow='true';
  dim.appendChild(resetBtn('dim-reset'));blur.appendChild(resetBtn('blur-reset'));
  themePanel=node('div','bc-desktop-themes');
  var themeTabs=node('div','bc-desktop-tabs');
  ['image','video','scene'].forEach(function(kind){var tab=document.createElement('button');tab.type='button';tab.className='bc-desktop-tab';tab.dataset.themeTab=kind;tab.textContent=kind==='video'?CFG.strings.video:kind==='scene'?(CFG.strings.scene||'场景'):CFG.strings.image;if(kind==='image')tab.dataset.active='true';themeTabs.appendChild(tab)});
  inlineList=node('div','bc-desktop-theme-list');
  themePanel.append(node('div','bc-desktop-theme-head',CFG.strings.savedThemes),themeTabs,inlineList);
  var group=node('div','bc-desktop-group');
  pop.appendChild(node('h2',null,CFG.settings.title||CFG.strings.title));
  if(CFG.settings.intro)pop.appendChild(node('p','bc-desktop-intro',CFG.settings.intro));
  [row(CFG.settings.readability,readability,null,'readability'),row(CFG.strings.dim,dim,null,'dim'),alphaRow,row(CFG.strings.blur,blur,null,'blur'),row(CFG.strings.sound,sound,null,'sound'),linkRow(CFG.strings.importBackground,CFG.strings.chooseFile,'import','图片、MP4 / MOV 视频、场景预览','import'),themePanel,linkRow(CFG.strings.skinCenter,CFG.strings.open,'skin','浏览并一键应用在线皮肤','skin'),linkRow(CFG.strings.wallpaperLibrary,'','library','使用本机已经安装的壁纸','library'),linkRow(CFG.strings.clearBackground,CFG.strings.clear,'clear','恢复原来的外观','clear')].forEach(function(item){group.appendChild(item)});
  pop.appendChild(group);
}else{
  sound=pill(PERSIST.muted?CFG.strings.soundOff:CFG.strings.soundOn,'sound');themes=pill(CFG.strings.choose,'themes');
  alphaRow=row(CFG.strings.transparency,alpha);alphaRow.dataset.alphaRow='true';
  var items=[row(CFG.strings.dim,dim),row(CFG.strings.blur,blur),alphaRow,row(CFG.strings.sound,sound,'sound'),row(CFG.strings.importBackground,pill(CFG.strings.chooseFile,'import'),'import'),row(CFG.strings.savedThemes,themes,'themes'),row(CFG.strings.skinCenter,pill(CFG.strings.open,'skin'),'skin'),row(CFG.strings.clearBackground,pill(CFG.strings.clear,'clear'),'clear')];
  items.forEach(function(r,i){pop.appendChild(r);if(i<items.length-1){var s=document.createElement('div');s.className='bc-desktop-sep';pop.appendChild(s)}});
}
function syncSound(){if(settingsMode)sound.setAttribute('aria-checked',String(!PERSIST.muted));else sound.textContent=PERSIST.muted?CFG.strings.soundOff:CFG.strings.soundOn}
function syncReadability(){
  if(!settingsMode)return;
  var on=PERSIST.readable!==false;
  readability.setAttribute('aria-checked',String(on));alphaRow.dataset.disabled=String(on);alpha.input.disabled=on;
  if(on)root.removeAttribute('data-bc-readable-surfaces');else root.setAttribute('data-bc-readable-surfaces','false');
}
syncReadability();syncSound();
var msg=document.createElement('div');msg.className='bc-desktop-msg';pop.appendChild(msg);function say(t){msg.textContent=String(t||'')};window.__bcDesktopMessage=say;
var input=document.createElement('input');input.type='file';input.accept=CFG.imageExtensions.concat(CFG.videoExtensions).join(',');input.style.cssText='position:fixed;left:-9999px;width:1px;height:1px;opacity:0';input.dataset.id='fileInput';pop.appendChild(input);

var nameDialog=node('div','bc-desktop-dialog');nameDialog.hidden=true;nameDialog.setAttribute('data-bc-desktop',CFG.kind);var nameCard=node('div','bc-desktop-card'),nameTitle=node('h2'),nameFile=node('p'),nameInput=node('input'),nameError=node('p','bc-desktop-error'),nameActions=node('div','bc-desktop-actions'),nameCancel=node('button','bc-desktop-pill'),nameConfirm=node('button','bc-desktop-pill');nameCard.setAttribute('role','dialog');nameCard.setAttribute('aria-modal','true');nameFile.setAttribute('data-file','');nameInput.type='text';nameInput.maxLength=80;nameError.setAttribute('data-error','');nameError.hidden=true;nameCancel.setAttribute('data-cancel','');nameConfirm.setAttribute('data-confirm','');nameActions.append(nameCancel,nameConfirm);nameCard.append(nameTitle,nameFile,nameInput,nameError,nameActions);nameDialog.appendChild(nameCard);document.body.appendChild(nameDialog);
nameTitle.textContent=CFG.strings.saveTheme;nameInput.placeholder=CFG.strings.themeNamePlaceholder;nameCancel.textContent=CFG.strings.cancel;nameConfirm.textContent=CFG.strings.saveAndApply;
var pendingImport=null;
function closeName(){pendingImport=null;nameDialog.hidden=true;nameInput.value=''}
nameDialog.querySelector('[data-cancel]').onclick=closeName;

var savedDialog=node('div','bc-desktop-dialog'),savedCard=node('div','bc-desktop-card'),savedTitle=node('h2',null,CFG.strings.savedThemes),savedList=node('div'),savedEmpty=node('p',null,CFG.strings.noThemes),savedActions=node('div','bc-desktop-actions'),savedClose=node('button','bc-desktop-pill',CFG.strings.close);savedDialog.hidden=true;savedDialog.setAttribute('data-bc-desktop',CFG.kind);savedCard.setAttribute('role','dialog');savedCard.setAttribute('aria-modal','true');savedList.setAttribute('data-list','');savedEmpty.setAttribute('data-empty','');savedClose.setAttribute('data-close','');savedActions.appendChild(savedClose);savedCard.append(savedTitle,savedList,savedEmpty,savedActions);savedDialog.appendChild(savedCard);document.body.appendChild(savedDialog);savedClose.onclick=function(){savedDialog.hidden=true};
function kindLabel(type){
  return type==='video'?CFG.strings.video:type==='scene'?(CFG.strings.scene||CFG.strings.image):CFG.strings.image;
}
function syncThemes(){
  if(themes)themes.textContent=PERSIST.themes.length?String(PERSIST.themes.length):CFG.strings.choose;
  if(settingsMode)renderThemes();
}
function renderThemes(){
  var list=inlineList||savedList;
  list.textContent='';
  var shown=inlineList?PERSIST.themes.filter(function(t){return t.type===themeCategory}):PERSIST.themes;
  savedEmpty.hidden=shown.length>0;
  if(inlineList&&!shown.length)list.appendChild(node('p','bc-desktop-desc',CFG.strings.noThemes));
  shown.forEach(function(t){
    var b=node('button','bc-desktop-theme');
    b.type='button';b.dataset.active=String(t.id===PERSIST.activeThemeId);
    b.append(node('span','bc-desktop-dot'),node('span','bc-desktop-theme-name',t.name),node('span','bc-desktop-kind',kindLabel(t.type)));
    b.onclick=function(){
      invalidateMedia();savedDialog.hidden=true;
      window.__bcDesktopApplyRequest={requestId:Date.now()+'-'+Math.random(),mode:'theme',path:t.path,name:t.name,themeId:t.id,save:false};
    };
    list.appendChild(b);
  });
}
syncThemes();

function themeStem(name){
  var base=String(name||'').trim();
  return (base.replace(/\\.[^.]+$/,'').trim()||base).slice(0,80);
}
function mediaKind(file){
  var ext='.'+String(file.name).split('.').pop().toLowerCase();
  return CFG.videoExtensions.indexOf(ext)!==-1?'video':CFG.imageExtensions.indexOf(ext)!==-1?'image':null;
}
function mountMedia(file,kind,el,framed){
  return new Promise(function(resolve,reject){
    var media=null,done=false;
    var readyEvent=kind==='video'?'loadeddata':'load';
    function finish(error){
      if(done)return;done=true;clearTimeout(timer);pendingMedia.delete(cancel);
      el.removeEventListener('load',frameReady);
      if(media){media.removeEventListener(readyEvent,ready);media.removeEventListener('error',failed)}
      error?reject(error):resolve();
    }
    function ready(){finish()}
    function failed(){finish(new Error('media load failed'))}
    function cancel(){finish(new Error('stale media selection'));releaseMedia(el)}
    function start(target,urls){
      media=target;
      if(kind==='video'){media.loop=true;media.playsInline=true;media.muted=PERSIST.muted;media.preload='auto'}
      el.dataset.blobUrl=urls.createObjectURL(file);
      media.addEventListener(readyEvent,ready,{once:true});
      media.addEventListener('error',failed,{once:true});
      media.src=el.dataset.blobUrl;
    }
    function frameReady(){
      try{
        var video=el.contentDocument&&el.contentDocument.querySelector('video');
        if(!video)return;
        el.removeEventListener('load',frameReady);
        start(video,el.contentWindow.URL);
      }catch(error){finish(error)}
    }
    var timer=setTimeout(function(){finish(new Error('media timeout'))},30000);
    pendingMedia.add(cancel);
    if(framed){
      el.hidden=true;el.setAttribute('aria-hidden','true');el.tabIndex=-1;
      el.addEventListener('load',frameReady);
      el.srcdoc='<!doctype html><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}video{width:100%;height:100%;object-fit:cover}</style><video muted playsinline loop preload="auto"></video>';
      stage.appendChild(el);
    }else{
      try{start(el,URL)}catch(error){finish(error)}
    }
  });
}
async function applyFile(file,meta){
  invalidateMedia();
  var generation=mediaGeneration,kind=mediaKind(file);
  if(!kind){say(CFG.strings.unsupportedFile);throw new Error('unsupported media')}
  var themeName=meta.save?String(meta.name||'').trim().slice(0,80):'';
  if(meta.save&&!themeName)throw new Error('theme name required');
  var framed=kind==='video'&&CFG.videoFrame;
  var el=document.createElement(framed?'iframe':kind==='video'?'video':'img');
  try{
    await mountMedia(file,kind,el,framed);
    if(disposed||generation!==mediaGeneration)throw new Error('stale media selection');
  }catch(error){releaseMedia(el);throw error}
  var old=[].slice.call(stage.querySelectorAll('.bc-media'));
  el.className='bc-media';el.hidden=false;
  if(!framed)stage.appendChild(el);
  old.forEach(releaseMedia);
  root.setAttribute('data-bc-active','true');root.setAttribute('data-bc-media',kind);
  var video=mediaVideo(el);
  if(video){
    video.muted=PERSIST.muted;
    video.play().catch(function(){});
    video.__bcStopEnergy=bindSmartEnergy(video);
  }
  var storedType=settingsMode&&kind==='image'&&meta.themeType==='scene'?'scene':kind;
  var storedPath=meta.themePath||meta.path;
  var previousPath=old.length?PERSIST.wallpaper:null;
  var next=Object.assign({},PERSIST,{schema:CFG.schema,wallpaper:storedPath,cleared:false,themes:PERSIST.themes.slice()});
  var warning='';
  if(meta.save){
    var index=next.themes.findIndex(function(t){return t.path===storedPath||(meta.provenance&&t.provenance&&t.provenance.source==='hnnulwh'&&t.provenance.sourceSkinId===meta.provenance.sourceSkinId)});
    var found=index<0?null:(next.themes[index]=Object.assign({},next.themes[index]));
    if(!found&&PERSIST.themes.length<200){found={id:meta.themeId||('theme-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,7))};next.themes.push(found)}
    if(found){
      found.name=themeName;found.type=storedType;found.path=storedPath;
      if(meta.provenance)found.provenance=meta.provenance;
      next.activeThemeId=found.id;
    }else{next.activeThemeId=null;warning='已应用背景，主题已达 200 条，未加入列表。'}
  }else if(meta.themeId){next.activeThemeId=meta.themeId}
  var fits=function(){return new TextEncoder().encode(JSON.stringify(next)).length<=256*1024};
  if(!fits()){
    next.themes=PERSIST.themes;next.activeThemeId=null;
    warning='已应用背景，配置容量不足，主题信息未保存。';
  }
  if(fits()){Object.assign(PERSIST,next);persist();syncThemes()}
  else warning='配置容量不足，本次背景仅在当前窗口生效。';
  say(warning||(storedType==='scene'?CFG.strings.appliedScene||CFG.strings.appliedImage:kind==='video'?CFG.strings.appliedVideo:CFG.strings.appliedImage));
  var userSelected=meta.mode==='import'||meta.mode==='gallery'||meta.mode==='theme'||meta.mode==='library';
  // Three pending switches suffice to exhaust the shared, one-time invitation.
  if(userSelected&&previousPath&&storedPath&&previousPath!==storedPath&&pendingBackgroundSwitches.length<3){
    pendingBackgroundSwitches.push({previous:previousPath,next:storedPath});
  }
  return true;
}
window.__bcDesktopPrepareFile=function(meta,expectedRequestId){
  if(expectedRequestId){
    if(window.__bcDesktopApplyRequest?.requestId!==expectedRequestId)return false;
    window.__bcDesktopApplyRequest=null;
  }
  invalidateMedia();window.__bcDesktopPendingFile=meta||null;return true;
};
function openName(meta,label,suggestion){
  pendingImport=meta;nameFile.textContent=label;nameError.hidden=true;nameInput.value=suggestion;
  nameDialog.hidden=false;nameInput.focus();nameInput.setSelectionRange(nameInput.value.length,nameInput.value.length);
}
input.addEventListener('change',function(){
  var file=input.files&&input.files[0],meta=window.__bcDesktopPendingFile;
  window.__bcDesktopPendingFile=null;input.value='';
  if(!file||!meta)return;
  if(meta.mode==='import'){
    openName({file:file,meta:meta},file.name,settingsMode?(meta.suggestedName||themeStem(file.name)):'');
    return;
  }
  applyFile(file,meta).then(function(){receipt(meta.requestId,{status:'ok'})}).catch(function(e){
    receipt(meta.requestId,{status:'error',error:String(e&&e.message||e)});
    if(!disposed&&String(e&&e.message)!=='stale media selection')say(CFG.strings.importFailed);
  });
});
nameConfirm.onclick=function(){
  var name=String(nameInput.value||'').trim();
  if(!name){nameError.textContent=CFG.strings.nameRequired;nameError.hidden=false;nameInput.focus();return}
  var pending=pendingImport;
  if(!pending)return;
  closeName();
  if(pending.libraryId){
    invalidateMedia();
    window.__bcDesktopApplyRequest={requestId:Date.now()+'-'+Math.random(),mode:'library',libraryId:pending.libraryId,name:name,save:true};
    return;
  }
  applyFile(pending.file,Object.assign({},pending.meta,{name:name,save:true})).catch(function(error){
    if(!disposed&&String(error&&error.message)!=='stale media selection')say(CFG.strings.importFailed);
  });
};
nameInput.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();nameDialog.querySelector('[data-confirm]').click()}else if(e.key==='Escape')closeName()});

dim.input.oninput=function(){PERSIST.dim=+dim.input.value;queueVars();persist()};
blur.input.oninput=function(){PERSIST.blur=+blur.input.value;queueVars();persist()};
alpha.input.oninput=function(){PERSIST.alpha=+alpha.input.value;queueVars();persist()};
`;
