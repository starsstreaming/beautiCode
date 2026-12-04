import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('only ready, distinct WorkBuddy user switches report a receipt', async () => {
  const source=fs.readFileSync(new URL('../src/background-bar.ts',import.meta.url),'utf8');
  const nodes=[],elements=[],pending=new Set();let wallpaper=null;
  const receipts = [];
  const ctx=vm.createContext({ Set,window:{ __bcRecordBackgroundSwitch: value => receipts.push(JSON.parse(value)) },mediaGeneration:0,pendingMedia:pending,BC:'fixture',PERSIST:{},
    isVideo:()=>false,isImage:()=>true,stageEl:()=>({isConnected:true,querySelectorAll:()=>nodes.slice(),appendChild(n){nodes.push(n)}}),
    document:{createElement(){const events={};const n={events,dataset:{},tagName:'IMG',complete:true,naturalWidth:1,setAttribute(){},addEventListener(k,fn){events[k]=fn},removeEventListener(){},remove(){const i=nodes.indexOf(n);if(i>=0)nodes.splice(i,1)}};elements.push(n);return n}},
    filePathToUrl:p=>p,markMedia(){},markVideoReady(){},rememberImportedTheme(){},persistMark(p){wallpaper=p},setTimeout:()=>1,clearTimeout(){},URL:{revokeObjectURL(){}},
  });
  vm.runInContext(source.slice(source.indexOf('function cancelPendingMedia()'),source.indexOf('function clearMedia()')),ctx);
  vm.runInContext(source.slice(source.indexOf('function applyGalleryPath(p, meta)'),source.indexOf('window.__bcApplyBackgroundPath')),ctx);
  const revoked = [];
  ctx.URL.revokeObjectURL = url => revoked.push(url);
  ctx.media = () => {
    const element = ctx.document.createElement();
    nodes.push(element);
    return element;
  };
  ctx.clearMedia = () => nodes.slice().forEach(ctx.releaseMedia);
  ctx.msg = () => {};
  vm.runInContext(source.slice(source.indexOf('function applyMediaUrl('), source.indexOf('function newThemeId()')), ctx);
  vm.runInContext("applyMediaUrl('blob:previous', 'image', 'previous.png')", ctx);
  assert.deepEqual(receipts, []);
  elements.length = 0;
  const a=vm.runInContext("applyGalleryPath('a.png',{})",ctx);const failed=assert.rejects(a,/取消|过期/);
  const b=vm.runInContext("applyGalleryPath('b.png',{})",ctx);const late=elements[0].events.load;
  elements[1].events.load();await b;late();await failed;
  assert.deepEqual(revoked, ['blob:previous']);
  assert.equal(wallpaper,'b.png');assert.equal(nodes.length,1);
  assert.deepEqual(receipts, [{ previous: 'previous.png', next: 'b.png' }]);
  const c=vm.runInContext("applyGalleryPath('c.png',{})",ctx);const cancelled=assert.rejects(c,/取消|过期/);
  vm.runInContext('cancelPendingMedia()',ctx);nodes.splice(0);wallpaper=null;elements[2].events.load();await cancelled;
  assert.equal(wallpaper,null);assert.equal(nodes.length,0);assert.equal(pending.size,0);

  const first = vm.runInContext("applyGalleryPath('first.png',{})", ctx);
  elements.at(-1).events.load();
  await first;
  const duplicate = vm.runInContext("applyGalleryPath('first.png',{})", ctx);
  elements.at(-1).events.load();
  await duplicate;
  const brokenImport = vm.runInContext("applyUserMedia('broken.png','blob:broken','image',()=>persistMark('broken.png'))", ctx);
  elements.at(-1).events.error();
  await assert.rejects(brokenImport, /加载失败/);
  assert.equal(wallpaper, 'first.png');
  assert.deepEqual(revoked, ['blob:previous', 'blob:broken']);
  assert.deepEqual(receipts, [{ previous: 'previous.png', next: 'b.png' }]);
});
