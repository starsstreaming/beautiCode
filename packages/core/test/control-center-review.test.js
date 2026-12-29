import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {BackgroundStore,createControlCenterBackend,buildControlCenterModalScript} from '../dist/index.js';

const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082','hex');
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bc-review-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=new BackgroundStore({root});
  const imagePath=path.join(root,'wall.png');
  await store.init();
  await fs.writeFile(imagePath,png);
  await store.commitImport({type:'image',imagePath,source:'managed'});
  const backend=createControlCenterBackend({host:'codex',store});
  return {store,backend,root};
}
test('a bad managed file in one saved theme does not hide valid siblings', async t => {
  const { store, backend } = await fixture(t);
  const broken = await store.saveCurrentTheme('Broken');
  const healthy = await store.saveCurrentTheme('Healthy');
  const file = path.join(store.paths.savedDir, broken.id, 'background.json');
  const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
  manifest.background.source = { kind: 'managed', file: '../poster.png' };
  await fs.writeFile(file, JSON.stringify(manifest));
  const result = await backend.handle({ action: 'library' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.themes.map(row => row.id), [healthy.id]);
});

test('only the latest save owns the active generation; a fenced relink is never current',async t=>{
  const {store,backend}=await fixture(t);
  const a=await store.saveCurrentTheme('A');
  const b=await store.saveCurrentTheme('B');
  const current=async()=> (await backend.handle({action:'library'})).themes.filter(row=>row.current).map(row=>row.id);
  assert.deepEqual(await current(),[b.id]);
  await store.useSavedTheme(a.id);
  const active=await store.readActiveManifest();
  const metaFile=path.join(store.paths.savedDir,a.id,'theme.json');
  const meta=JSON.parse(await fs.readFile(metaFile));
  delete meta.savedGeneration;delete meta.activeUpdatedAt;
  await fs.writeFile(metaFile,JSON.stringify({...meta,minActiveGeneration:active.generation+1}));
  assert.deepEqual(await current(),[]);
});
test('metadata-only edits reuse immutable media where links are supported',async t=>{
  const {store,backend,root}=await fixture(t);
  const row=await store.saveCurrentTheme('A');
  const media=(await store.loadSavedTheme(row.id)).input.imagePath;
  const probe=path.join(root,'probe');
  const supported=await fs.link(media,probe).then(()=>true,()=>false);
  if(supported)await fs.unlink(probe);
  const before=await fs.stat(media,{bigint:true});
  const result=await backend.handle({action:'edit',payload:{themeId:row.id,name:'Revised'}});
  assert.equal(result.ok,true,result.error);
  if(supported)assert.equal((await fs.stat(media,{bigint:true})).ino,before.ino);
  assert.deepEqual(await fs.readFile(media),png);
});
test('the catalog gets 30 seconds before cancellation, and the client waits for its response',async t=>{
  const delays=[];
  const original=setTimeout;
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{delays.push(ms);return original(fn,ms,...args)});
  const backend=createControlCenterBackend({host:'cursor',onlineCatalog:async()=>({skins:[]})});
  await backend.handle({action:'online-catalog'});
  assert.ok(delays.includes(30000));
  const script=buildControlCenterModalScript({host:'cursor',transport:'binding'});
  assert.equal(script.includes('最多等待 30 秒'),true);
  assert.equal(script.includes('32000, ac.signal'),true);
});
test('large previews use unique server-validated delivery ids and reject missing ones',async t=>{
  const {store,root}=await fixture(t);
  const img=path.join(root,'big.png');
  await fs.writeFile(img,Buffer.concat([png,Buffer.alloc(150000)]));
  await store.commitImport({type:'image',imagePath:img,source:'managed'});
  const {id}=await store.saveCurrentTheme('large');
  const delivered=[];
  const backend=createControlCenterBackend({host:'codex',store,attachPreviewFile:async(_file,input)=>{delivered.push(input);return true}});
  const preview=deliveryId=>backend.handle({action:'preview',payload:{host:'codex',themeId:id,deliveryId}});
  const ids=['aa'.repeat(16),'bb'.repeat(16)];
  await Promise.all(ids.map(preview));
  assert.deepEqual(delivered.sort(),ids.map(x=>'beauticode-cc-preview-'+x));
  await preview('invalid');await preview(undefined);
  assert.equal(delivered.length,2);
});


test("an array cannot bypass a busy installer or dispatch a different repair action", async t => {
  const { acquireFileLock } = await import('../dist/file-lock.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-reserved-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const seen = [];
  const cc = createControlCenterBackend({ host: 'codex', repairRoot: root,
    loadDesktopModules: async () => ({
      executeRepairAction: async request => { seen.push(request); return { ok: true }; },
    }),
    spawnDetached: () => { seen.push('spawn'); throw new Error('unexpected'); },
  });
  const lease = await acquireFileLock(path.join(root, 'worker.lock'));
  try {
    for (const action of ['install-host', ['install-host'], ['install-all'], {}, null]) {
      const reply = await cc.handle({ action: 'repair', payload: { host: 'cursor', action } });
      assert.equal(reply.ok, false);
    }
    assert.deepEqual(seen, []);
  } finally { await lease.release(); }
  assert.equal((await cc.handle({ action: 'repair', payload: { action: 'install-host', host: 'cursor' } })).ok, true);
  assert.deepEqual(seen, [{ action: 'install-host', host: 'cursor' }]);
});

test("DSH only delegates its own repair requests", async () => {
  const seen = [];
  const cc = createControlCenterBackend({host: "dsh", loadDesktopModules: async () => ({
    executeRepairAction: async input => { seen.push(input); return {ok: true}; },
  }), spawnDetached: () => { seen.push("spawn"); throw new Error("unexpected"); }});
  for (const payload of [{action: "install-all"}, {action: "install-host", host: "codex"},
    {action: "backup"}, {action: "quick-launch", host: "cursor"}]) {
    assert.equal((await cc.handle({action:"repair", payload})).ok, false);
  }
  assert.deepEqual(seen, []);
  assert.equal((await cc.handle({action:"repair", payload:{action:"backup", host:"dsh"}})).ok, true);
  assert.deepEqual(seen, [{action:"backup-config", host:"dsh"}]);
});
