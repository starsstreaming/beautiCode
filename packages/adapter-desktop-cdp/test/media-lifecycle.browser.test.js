import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildDesktopBackgroundInjection, buildDesktopBackgroundCleanup } from '../dist/index.js';
import { CURSOR_CDP_SPEC } from '../../adapter-cursor/dist/spec.js';
import { BACKDROP_SELECTORS, buildContractCss } from '../../adapter-workbuddy/dist/contract.js';
import { BACKGROUND_BAR_INJECTION } from '../../adapter-workbuddy/dist/background-bar.js';
import { buildMediaHealthProbe, mediaHealthState, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from '../../core/dist/index.js';

import { browserTest, fixture, png, workBuddyFixture } from './media-fixtures.js';
async function apply(page,name,id,mode='gallery',buffer=png) {
  await page.evaluate(({name,id,mode})=>window.__bcDesktopPrepareFile({mode,path:name,name,requestId:id,save:mode==='gallery'}),{name,id,mode});
  await page.locator('[data-id="fileInput"]').setInputFiles({name,mimeType:'image/png',buffer});
}
browserTest('a desktop import cannot publish an oversized UTF-8 state', async t => {
  const page = await fixture(t);
  const before = await page.evaluate(() => {
    const themes = [{ id: 'old', name: '旧主题', type: 'image', path: 'old.png', tags: ['中文'] }];
    window.__bcDesktopRestoreState({ themes });
    const row = window.__bcDesktopPersistStore.themes[0];
    const bytes = new TextEncoder().encode(window.__bcDesktopPersistGet()).length;
    row.path += '图'.repeat(Math.floor((256 * 1024 - bytes - 48) / 3));
    return window.__bcDesktopPersistGet();
  });
  assert.ok(Buffer.byteLength(before) < 256 * 1024);
  await apply(page, 'new.png', 'size');
  await page.waitForFunction(() => window.__bcDesktopApplyResult.size?.status === 'ok');
  const after = await page.evaluate(() => window.__bcDesktopPersistGet());
  assert.ok(Buffer.byteLength(after) <= 256 * 1024);
  assert.deepEqual(JSON.parse(after).themes, JSON.parse(before).themes);
  assert.equal(JSON.parse(after).activeThemeId, null);
});

browserTest('the runner receives only successful, distinct user background switches', async t => {
  const page = await fixture(t);
  const takeSwitches = () => page.evaluate(() => window.__bcDesktopTakeBackgroundSwitches?.() ?? []);
  const waitForApply = (id, status = 'ok') => page.waitForFunction(
    ({ id, status }) => window.__bcDesktopApplyResult[id]?.status === status, { id, status },
  );
  await page.evaluate(() => window.__bcDesktopRestoreState({ wallpaper: 'missing.png' }));
  await apply(page, 'first.png', 'first');
  await waitForApply('first');
  assert.deepEqual(await takeSwitches(), []);

  await apply(page, 'first.png', 'same');
  await waitForApply('same');
  await apply(page, 'bad.png', 'failed', 'gallery', Buffer.from('corrupt'));
  await waitForApply('failed', 'error');
  await apply(page, 'restored.png', 'restore', 'restore');
  await waitForApply('restore');
  assert.deepEqual(await takeSwitches(), []);

  await apply(page, 'imported.png', 'import', 'import');
  await page.locator('.bc-desktop-dialog input').fill('Imported');
  await page.locator('.bc-desktop-dialog [data-confirm]').click();
  await page.waitForFunction(() => JSON.parse(window.__bcDesktopPersistGet()).wallpaper === 'imported.png');
  await apply(page, 'gallery.png', 'gallery');
  await waitForApply('gallery');
  await apply(page, 'imported.png', 'theme', 'theme');
  await waitForApply('theme');
  assert.deepEqual(await takeSwitches(), [
    { previous: 'restored.png', next: 'imported.png' },
    { previous: 'imported.png', next: 'gallery.png' },
    { previous: 'gallery.png', next: 'imported.png' },
  ]);

  await page.evaluate(() => document.querySelector('[data-action="clear"] button').click());
  await apply(page, 'after-clear.png', 'after-clear');
  await waitForApply('after-clear');
  assert.deepEqual(await takeSwitches(), []);
});
browserTest('slow old media cannot replace the latest selection; clear cancels pending loads and cleanup releases resources',async t=>{
  const page=await fixture(t);
  await apply(page,'slow.png','a');await apply(page,'fast.png','b');
  await page.waitForFunction(()=>window.__bcDesktopApplyResult.b?.status==='ok');
  await page.waitForTimeout(190);
  assert.equal(await page.evaluate(()=>JSON.parse(window.__bcDesktopPersistGet()).wallpaper),'fast.png');
  assert.equal(await page.evaluate(()=>window.__bcDesktopApplyResult.a.status),'error');
  await apply(page,'slow.png','c');
  await page.evaluate(()=>document.querySelector('[data-action="clear"] button').click());
  await page.waitForTimeout(190);
  assert.equal(await page.locator('#beauticode-bg-stage .bc-media').count(),0);
  for(let i=0;i<100;i++) {await apply(page,'fast.png',`loop-${i}`);await page.waitForFunction(id=>window.__bcDesktopApplyResult[id]?.status==='ok',`loop-${i}`);}
  assert.ok(await page.evaluate(()=>Object.keys(window.__bcDesktopApplyResult).length)<=64);
  assert.equal(await page.evaluate(()=>window.liveUrls.size),1);
  await apply(page,'slow.png','dispose-pending');
  await page.evaluate(buildDesktopBackgroundCleanup('cursor'));
  await page.waitForTimeout(190);
  assert.equal(await page.evaluate(()=>window.liveUrls.size),0);
  assert.equal(await page.evaluate(()=>typeof window.__bcDesktopApplyResult),'undefined');
});
browserTest('localized Cursor anchors retain structural checks and picker formats match core',async t=>{
  const page=await fixture(t,'自定义');
  assert.equal(await page.locator('[data-id="fileInput"]').getAttribute('accept'),[...IMAGE_EXTENSIONS,...VIDEO_EXTENSIONS].join(','));
  await page.evaluate(buildDesktopBackgroundCleanup('cursor'));
  await page.locator('[data-action-id="marketplace"] span').evaluate(n=>n.textContent='Unrelated');
  assert.equal(await page.evaluate(buildDesktopBackgroundInjection(CURSOR_CDP_SPEC)),'anchor-text-mismatch');
});
browserTest('media health distinguishes empty, broken, hidden, and known occluded backgrounds',async t=>{
  const page=await fixture(t);
  const probe=buildMediaHealthProbe(BACKDROP_SELECTORS);
  assert.equal(mediaHealthState(await page.evaluate(probe)),'no-background');
  await apply(page,'fast.png','h');await page.waitForFunction(()=>window.__bcDesktopApplyResult.h?.status==='ok');
  assert.equal(mediaHealthState(await page.evaluate(probe)),'presentation-unverified');
  await page.evaluate(()=>{const cover=document.createElement('div');cover.className='layout-window-frame__body';cover.style.cssText='position:fixed;inset:0;background:rgb(248,253,255)';document.body.append(cover)});
  assert.equal(mediaHealthState(await page.evaluate(probe)),'injected-but-occluded');
  for (const background of ['color(srgb 1 1 1 / 0.82)', 'color-mix(in srgb, white 40%, transparent)', 'linear-gradient(transparent, transparent)']) {
    await page.locator('.layout-window-frame__body').evaluate((n, background) => n.style.background = background, background);
    assert.equal(mediaHealthState(await page.evaluate(probe)), 'presentation-unverified', background);
  }
  const cover = page.locator('.layout-window-frame__body');
  await cover.evaluate(n => n.style.background = 'color(srgb 1 1 1 / 0.95)');
  assert.deepEqual((await page.evaluate(probe)).opaqueSelectors, ['.layout-window-frame__body']);
  await cover.evaluate(n => n.style.transform = 'translateY(100vh)');
  assert.deepEqual((await page.evaluate(probe)).opaqueSelectors, []);
  await page.locator('.layout-window-frame__body').evaluate(n=>n.style.display='none');
  assert.equal(mediaHealthState(await page.evaluate(probe)),'presentation-unverified');
  const stage = page.locator('#beauticode-bg-stage');
  for (const [property, value] of [['opacity', '0'], ['transform', 'translateX(110vw)']]) {
    await stage.evaluate((el, [key, val]) => el.style.setProperty(key, val, 'important'), [property, value]);
    assert.equal(mediaHealthState(await page.evaluate(probe)), 'injected-but-occluded', property);
    await stage.evaluate((el, key) => el.style.removeProperty(key), property);
    assert.equal(mediaHealthState(await page.evaluate(probe)), 'presentation-unverified');
  }
  await page.locator('.bc-media').evaluate(n=>n.style.visibility='hidden');
  assert.equal(mediaHealthState(await page.evaluate(probe)),'injected-but-occluded');

  await page.evaluate(() => {
    const video = document.createElement('video');
    video.className = 'bc-media';
    Object.defineProperties(video, {
      readyState: { configurable: true, value: HTMLMediaElement.HAVE_METADATA },
      videoWidth: { value: 1280 },
    });
    document.getElementById('beauticode-bg-stage').replaceChildren(video);
  });
  assert.equal(mediaHealthState(await page.evaluate(probe)), 'media-not-ready');
  await page.locator('video.bc-media').evaluate(video =>
    Object.defineProperty(video, 'readyState', { value: HTMLMediaElement.HAVE_CURRENT_DATA }));
  assert.equal((await page.evaluate(probe)).media, true);
});
browserTest('WorkBuddy restores legacy theme sources with the saved wallpaper after reinjection', async t => {
  const { dir, page, stage, injection } = await workBuddyFixture(t);
  const wallpaper = path.join(dir, 'wallpaper~legacy.png');
  await fs.writeFile(wallpaper, png);
  const saved = {
    wallpaper,
    activeThemeId: 'wb-catalog',
    themes: [
      { id: 'wb-local', name: 'Local wallpaper', path: path.join(dir, 'skin.png'), type: 'image' },
      {
        id: 'wb-catalog', name: 'Catalog wallpaper', path: wallpaper, type: 'image',
        favorite: true, tags: ['夜景', '工作'], savedAt: '2026-02-01T00:00:00Z',
        lastUsedAt: '2026-02-02T09:30:00Z',
        provenance: {
          source: 'hnnulwh', sourceSkinId: 'skin-abcdefgh',
          sourceVersion: 'version:2', onlineAvailable: false,
        },
      },
    ],
  };
  await page.evaluate(state => window.__bcRestoreState(state), JSON.stringify(saved));
  const snapshot = () => page.evaluate(() => {
    const { wallpaper, activeThemeId, themes } = JSON.parse(window.__bcPersistGet());
    return { wallpaper, activeThemeId, themes };
  });
  const image = stage.locator('img[data-bc-wallpaper-ready]');
  assert.equal(fileURLToPath(await image.getAttribute('src')), wallpaper);
  assert.deepEqual(await snapshot(), saved);

  await page.evaluate(() => document.getElementById('beauticode-workbuddy-bg-entry').remove());
  assert.equal(await page.evaluate(injection), 'ok');
  assert.equal(fileURLToPath(await image.getAttribute('src')), wallpaper);
  assert.deepEqual(await snapshot(), saved);
});

browserTest('WorkBuddy saves catalog provenance when applying a gallery wallpaper', async t => {
  const { dir, page } = await workBuddyFixture(t);
  const wallpaper = path.join(dir, 'wallpaper.png');
  const provenance = { source: 'hnnulwh', sourceSkinId: 'skin-ijklmnop', sourceVersion: 'etag:gallery-2' };
  await page.evaluate(({ wallpaper, provenance }) => window.__bcApplyBackgroundPath(wallpaper, {
    themeName: 'Gallery wallpaper', provenance,
  }), { wallpaper, provenance });
  const saved = await page.evaluate(() => JSON.parse(window.__bcPersistGet()));
  assert.equal(saved.wallpaper, wallpaper);
  assert.equal(saved.themes.length, 1);
  assert.equal(saved.themes[0].id, saved.activeThemeId);
  assert.deepEqual(saved.themes[0].provenance, provenance);
});

browserTest('WorkBuddy saves the 200th theme, updates it in place, and leaves a 201st unsaved', async t => {
  const { dir, page, stage } = await workBuddyFixture(t);
  const initial = Array.from({ length: 199 }, (_, index) => ({
    id: `theme-${index}`,
    name: `Theme ${index}`,
    path: path.join(dir, `theme-${index}.png`),
    type: 'image',
  }));
  await page.evaluate(state => window.__bcRestoreState(state), { themes: initial });
  const snapshot = () => page.evaluate(() => JSON.parse(window.__bcPersistGet()));
  assert.equal((await snapshot()).themes.length, 199);

  const theme200 = path.join(dir, 'theme-200.png');
  const theme201 = path.join(dir, 'theme-201.png');
  await fs.writeFile(theme200, png);
  await fs.writeFile(theme201, png);
  await page.evaluate(p => window.__bcApplyBackgroundPath(p, { themeName: 'Theme 200' }), theme200);
  const at200 = await snapshot();
  assert.equal(at200.wallpaper, theme200);
  assert.equal(at200.themes.length, 200);
  const saved200 = at200.themes.find(theme => theme.path === theme200);
  assert.ok(saved200);
  assert.equal(at200.activeThemeId, saved200.id);

  await page.clock.setFixedTime(new Date('2032-01-01T00:00:00Z'));
  await page.evaluate(p => window.__bcApplyBackgroundPath(p, { themeName: 'Theme 200 updated' }), theme200);
  const updated = await snapshot();
  assert.equal(updated.themes.length, 200);
  assert.equal(updated.activeThemeId, saved200.id);
  const updated200 = updated.themes.find(theme => theme.id === saved200.id);
  assert.ok(updated200);
  assert.equal(updated200.name, 'Theme 200 updated');

  await page.evaluate(p => window.__bcApplyBackgroundPath(p, { themeName: 'Theme 201' }), theme201);
  const at201 = await snapshot();
  assert.equal(at201.wallpaper, theme201);
  assert.equal(at201.activeThemeId, null);
  assert.deepEqual(at201.themes, updated.themes);
  assert.equal(fileURLToPath(await stage.locator('img[data-bc-wallpaper-ready]').getAttribute('src')), theme201);
});

browserTest('WorkBuddy keeps multibyte themes under 256KiB and preserves existing rows', async t => {
  const { dir, page, stage } = await workBuddyFixture(t);
  const initial = path.join(dir, 'initial.png');
  const imported = path.join(dir, 'updated.png');
  await fs.writeFile(initial, png);
  await fs.writeFile(imported, png);
  const tag = '夜景'.repeat(12);
  const makeThemes = extra => Array.from({ length: 160 }, (_, index) => ({
    id: `mb-${index}`,
    name: '壁纸'.repeat(40),
    path: path.join(dir, `${'壁纸'.repeat(40)}${extra}-${index}.png`),
    type: 'image',
    tags: Array.from({ length: 12 }, () => tag),
  }));
  const byteLength = value => Buffer.byteLength(value, 'utf8');
  const restore = async extra => {
    await page.evaluate(state => window.__bcRestoreState(state), { wallpaper: initial, themes: makeThemes(extra) });
    return byteLength(await page.evaluate(() => window.__bcPersistGet()));
  };
  const limit = 256 * 1024;
  const baseBytes = await restore('');
  assert.ok(baseBytes < limit);
  const bytes = await restore('x'.repeat(Math.floor((limit - 1 - baseBytes) / 160)));
  assert.ok(bytes > limit - 162 && bytes < limit, `unexpected payload size: ${bytes}`);
  const oldThemes = (await page.evaluate(() => JSON.parse(window.__bcPersistGet()))).themes;

  await page.evaluate(p => window.__bcApplyBackgroundPath(p, { themeName: 'New import' }), imported);
  const finalRaw = await page.evaluate(() => window.__bcPersistGet());
  assert.ok(byteLength(finalRaw) < limit, `serialized state exceeds 256KiB: ${byteLength(finalRaw)}`);
  const final = JSON.parse(finalRaw);
  assert.equal(final.wallpaper, imported);
  for (const theme of oldThemes) {
    assert.ok(final.themes.some(row => row.id === theme.id
      && row.path === theme.path
      && JSON.stringify(row.tags) === JSON.stringify(theme.tags)));
  }
  assert.equal(fileURLToPath(await stage.locator('img[data-bc-wallpaper-ready]').getAttribute('src')), imported);
});

browserTest('WorkBuddy records real imports and user selections, not restore or failed media', async t => {
  const { dir, page } = await workBuddyFixture(t);
  const wallpaper = path.join(dir, 'wallpaper.png');
  const snapshot = () => page.evaluate(() => JSON.parse(window.__bcPersistGet()));
  const apply = () => page.evaluate(p => window.__bcApplyBackgroundPath(p, { themeName: 'My wallpaper' }), wallpaper);
  const originalTime = '2030-01-01T00:00:00.000Z';
  const later = '2030-02-01T00:00:00.000Z';
  await page.clock.setFixedTime(new Date(originalTime));
  await apply();
  const saved = await snapshot();
  assert.equal(saved.themes[0].savedAt, originalTime);
  assert.equal(saved.themes[0].lastUsedAt, originalTime);

  // Automatic state restoration is not user activity.
  await page.clock.setFixedTime(new Date(later));
  await page.evaluate(state => window.__bcRestoreState(state), saved);
  assert.deepEqual((await snapshot()).themes, saved.themes);

  // Selecting an existing saved theme updates usage without changing its creation date.
  await page.locator('[data-act="themes"]').dispatchEvent('click');
  await page.locator('.beauticode-theme-row').click();
  await page.waitForFunction(stamp => JSON.parse(window.__bcPersistGet()).themes[0].lastUsedAt === stamp, later);
  assert.equal((await snapshot()).themes[0].savedAt, originalTime);

  // Re-importing an existing path is another use, not another creation.
  const finalTime = '2030-03-01T00:00:00.000Z';
  await page.clock.setFixedTime(new Date(finalTime));
  await apply();
  const reused = (await snapshot()).themes;
  assert.equal(reused.length, 1);
  assert.equal(reused[0].id, saved.themes[0].id);
  assert.equal(reused[0].savedAt, originalTime);
  assert.equal(reused[0].lastUsedAt, finalTime);

  await assert.rejects(page.evaluate(p => window.__bcApplyBackgroundPath(p, { themeName: 'Missing' }), path.join(dir, 'missing.png')));
  assert.deepEqual((await snapshot()).themes, reused);
});

browserTest('WorkBuddy restores the host skin when a saved wallpaper fails to load', async t => {
  const { dir, page, skinImage, stage } = await workBuddyFixture(t);
  for (const extension of ['png', 'webm']) {
    const missing = path.join(dir, 'missing.' + extension);
    await page.evaluate(wallpaper => window.__bcRestoreState({ wallpaper }), missing);
    await page.waitForFunction(() => {
      const media = document.querySelector('#beauticode-bg-stage .bc-media');
      return media instanceof HTMLImageElement ? media.complete && !media.naturalWidth : !!media?.error;
    });
    assert.match(await skinImage(), /skin\.png/, 'failed ' + extension + ' must leave the host skin visible');
  }
  // The gallery preloads its replacement before adding it to the stage.
  await page.evaluate(file => window.__bcApplyBackgroundPath(file, { themeName: 'Recovered' }), path.join(dir, 'wallpaper.png'));
  assert.equal(await skinImage(), 'none');
  await page.locator('[data-act="clear"]').evaluate(button => button.click());
  assert.equal(await stage.locator('.bc-media').count(), 0);
  assert.match(await skinImage(), /skin\.png/);
});

browserTest('WorkBuddy wallpaper temporarily takes precedence over a host skin image', async t => {
  const { shell, skinImage, stage } = await workBuddyFixture(t);
  assert.match(await skinImage(), /skin\.png/);
  for (const tag of ['img', 'video']) {
    await stage.evaluate((node, tag) => {
      const media = document.createElement(tag);
      media.className = 'bc-media';
      node.append(media);
    }, tag);
    assert.match(await skinImage(), /skin\.png/, 'keep the host image while media is pending');
    await stage.locator(tag).evaluate(async media => {
      if (media instanceof HTMLImageElement) {
        media.src = 'wallpaper.png';
        await media.decode();
      } else {
        const canvas = document.createElement('canvas');
        canvas.getContext('2d').fillRect(0, 0, 16, 16);
        media.muted = true;
        media.srcObject = canvas.captureStream();
        await media.play();
      }
    });
    assert.equal(await skinImage(), 'none', `${tag} wallpaper should survive a later host skin rule`);
    assert.equal(await shell.evaluate(node => getComputedStyle(node).backgroundSize), 'cover');
    assert.match(await shell.locator('.cr-tool-diff').evaluate(node => getComputedStyle(node).backgroundImage), /linear-gradient/);
    await stage.locator(tag).evaluate(media => new Promise(resolve => {
      media.addEventListener('error', resolve, { once: true });
      if (media.srcObject) {
        for (const track of media.srcObject.getTracks()) track.stop();
        media.srcObject = null;
      }
      media.src = 'missing.' + (media instanceof HTMLImageElement ? 'png' : 'webm');
    }));
    assert.match(await skinImage(), /skin\.png/, 'an error after a successful load restores the skin');
    await stage.evaluate(node => node.replaceChildren());
    assert.match(await skinImage(), /skin\.png/);
  }
});
browserTest('atmosphere respects reduced motion and resumes when preference changes',async t=>{
  const page=await fixture(t);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.evaluate(()=>{window.__BEAUTICODE_CANVAS_URL='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';window.draws=0;const draw=CanvasRenderingContext2D.prototype.drawImage;CanvasRenderingContext2D.prototype.drawImage=function(...args){window.draws++;return draw.apply(this,args)}});
  await page.addScriptTag({content:await fs.readFile(new URL('../../../integrations/deepseek-harness/atmosphere.js',import.meta.url),'utf8')});
  await page.evaluate(()=>window.BeauticodeAtmosphere.setWindowMode('on'));
  await page.waitForTimeout(180);const before=await page.evaluate(()=>window.draws);
  await page.waitForTimeout(180);assert.equal(await page.evaluate(()=>window.draws),before);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.waitForFunction(before=>window.draws>before,before);
  await page.evaluate(()=>window.BeauticodeAtmosphere.setWindowMode('closed'));
});
for(const wb of [true,false]) browserTest((wb?'WorkBuddy':'Desktop')+' rejects overflowing metadata, wrong-type relinks and oversized paths atomically',async t=>{
  const page=wb?(await workBuddyFixture(t)).page:await fixture(t);
  const out=await page.evaluate(wb=>{
    const store=wb?window.__bcPersistStore:window.__bcDesktopPersistStore;
    const get=wb?window.__bcPersistGet:window.__bcDesktopPersistGet;
    const edit=wb?window.__bcControlEditTheme:window.__bcDesktopControlEditTheme;
    const relink=wb?window.__bcControlRelinkTheme:window.__bcDesktopControlRelinkTheme;
    store.themes=[{id:'one',name:'A',type:'image',path:'old.png'}];
    store.activeThemeId='one';store.wallpaper='old.png';
    const wrong=relink('one','movie.mp4');
    const original=store.themes[0].path;
    store.pad='';
    store.pad='x'.repeat(262144-new TextEncoder().encode(get()).length-2);
    const before=get();
    const edited=edit('one',{name:'长'.repeat(60)});
    const moved=relink('one','long-path.png');
    return [wrong.ok,original,edited.ok,moved.ok,get()===before,store.activeThemeId];
  },wb);
  assert.deepEqual(out,[false,'old.png',false,false,true,'one']);
});

browserTest('desktop relinks apply the active replacement only after it decodes', async t => {
  const page = await fixture(t);
  await apply(page, 'old.png', 'old');
  await page.waitForFunction(() => window.__bcDesktopApplyResult.old?.status === 'ok');
  const active = await page.evaluate(() => {
    const store = window.__bcDesktopPersistStore;
    store.themes.push({ id: 'other', type: 'image', path: 'missing.png', name: 'Other' });
    window.oldMedia = document.querySelector('img.bc-media');
    return store.activeThemeId;
  });
  const state = () => page.evaluate(() => JSON.parse(window.__bcDesktopPersistGet()));
  const source = await fs.readFile(new URL('../../../scripts/desktop-cdp-runner.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('relinkCurrentHostTheme: async');
  const end = source.indexOf('attachPreviewFile:', start);
  assert.ok(start >= 0 && end > start);
  const create = new Function('connection', 'validateMedia', 'evaluate', 'enqueueGalleryApply', 'setFileInput',
    'return ({' + source.slice(start, end) + '}).relinkCurrentHostTheme');
  let loads = 0;
  const relink = create(page, async path => ({ path }), (p, expr) => p.evaluate(expr), fn => fn(),
    async (p, path, meta) => {
      const requestId = 'relink-' + (++loads);
      await p.evaluate(meta => window.__bcDesktopPrepareFile(meta), { ...meta, path, requestId });
      await p.locator('[data-id="fileInput"]').setInputFiles({
        name: path, mimeType: 'image/png', buffer: path === 'bad.png' ? png.subarray(0, 12) : png,
      });
      await p.waitForFunction(id => !!window.__bcDesktopApplyResult[id], requestId);
      const result = await p.evaluate(id => window.__bcDesktopApplyResult[id], requestId);
      if (result.status !== 'ok') throw new Error('decode failed');
      return result;
    });
  assert.equal((await relink('other', 'old.png')).ok, true);
  assert.equal((await relink('other', 'other.png')).ok, true);
  assert.equal(loads, 0);
  const before = await state();
  assert.equal(before.wallpaper, 'old.png');
  assert.equal(before.activeThemeId, active);
  await assert.rejects(relink(active, 'bad.png'), /decode failed/);
  assert.deepEqual(await state(), before);
  assert.ok(await page.evaluate(() => window.oldMedia.isConnected));
  assert.equal((await relink(active, 'new.png')).ok, true);
  assert.equal(loads, 2);
  const after = await state();
  assert.equal(after.activeThemeId, active);
  assert.equal(after.wallpaper, 'new.png');
  assert.equal(after.themes.find(row => row.id === active).path, 'new.png');
  assert.ok(await page.evaluate(() => !window.oldMedia.isConnected && document.querySelector('img.bc-media').naturalWidth > 0));
});

browserTest('WorkBuddy relinks never activate an inactive theme with the same path', async t => {
  const { page, dir } = await workBuddyFixture(t);
  const good = path.join(dir, 'wallpaper.png');
  const after = await page.evaluate(async good => {
    window.__bcRestoreState({ themes: [
      { id: 'a', name: 'A', path: good, type: 'image' },
      { id: 'b', name: 'B', path: 'missing.png', type: 'image' },
    ] });
    await window.__bcApplyBackgroundPath(good, { themeId: 'a' });
    await window.__bcControlRelinkTheme('b', good);
    return JSON.parse(window.__bcPersistGet());
  }, good);
  assert.equal(after.activeThemeId, 'a');
  assert.equal(after.themes[1].path, good);
});

browserTest('WorkBuddy relinks decode before committing either an active or inactive theme', async t => {
  const { page, dir } = await workBuddyFixture(t);
  const good = path.join(dir, 'wallpaper.png');
  const bad = path.join(dir, 'broken.png');
  const replacement = path.join(dir, 'skin.png');
  await fs.writeFile(bad, png.subarray(0, 12));
  await page.evaluate(async good => {
    window.__bcRestoreState({ themes: [
      { id: 'a', name: 'A', path: good, type: 'image' },
      { id: 'b', name: 'B', path: 'missing.png', type: 'image' },
    ] });
    await window.__bcApplyBackgroundPath(good, { themeId: 'a' });
    window.originalMedia = document.querySelector('#beauticode-bg-stage img.bc-media');
  }, good);
  const relink = (id, file) => page.evaluate(([id, file]) => window.__bcControlRelinkTheme(id, file), [id, file]);
  const state = () => page.evaluate(() => JSON.parse(window.__bcPersistGet()));
  const before = await state();
  for (const id of ['b', 'a']) {
    assert.equal((await relink(id, bad)).ok, false);
    assert.deepEqual(await state(), before);
  }
  assert.equal((await relink('b', replacement)).ok, true);
  assert.equal((await state()).activeThemeId, 'a');
  assert.equal((await state()).wallpaper, good);
  assert.ok(await page.evaluate(() => window.originalMedia.isConnected));
  assert.equal((await relink('a', replacement)).ok, true);
  const after = await state();
  assert.equal(after.activeThemeId, 'a');
  assert.equal(after.wallpaper, replacement);
  assert.equal(after.themes[0].path, replacement);
  assert.equal(await page.evaluate(() => window.originalMedia.isConnected), false);
});

browserTest('WorkBuddy control-center saved selection waits for decode and preserves the existing ID',async t=>{
  const {page,dir}=await workBuddyFixture(t);
  const good=path.join(dir,'wallpaper.png'), bad=path.join(dir,'bad.png');
  await fs.writeFile(bad,png.subarray(0,12));
  await page.evaluate(({good,bad})=>window.__bcRestoreState({themes:[
    {id:'existing',name:'good',type:'image',path:good},{id:'broken',name:'bad',type:'image',path:bad}
  ]}),{good,bad});
  const apply=(p,themeId)=>page.evaluate(({p,themeId})=>window.__bcApplyBackgroundPath(p,{themeId}),{p,themeId});
  assert.equal(await apply(good,'existing'),true);
  await assert.rejects(apply(bad,'broken'));
  const data=await page.evaluate(()=>JSON.parse(window.__bcPersistGet()));
  assert.equal(data.wallpaper,good);
  assert.equal(data.activeThemeId,'existing');
  assert.equal(data.themes.length,2);
});
