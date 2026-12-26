import assert from 'node:assert/strict';
import path from 'node:path';
import { buildDesktopBackgroundInjection, buildDesktopBackgroundCleanup } from '../dist/index.js';
import { CURSOR_CDP_SPEC } from '../../adapter-cursor/dist/spec.js';
import { browserTest, fixture, png, workBuddyFixture } from './media-fixtures.js';
browserTest('WorkBuddy replaces a live v10.10 bar before restoring legacy state', async t => {
  const { page, injection } = await workBuddyFixture(t);
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-bc-bg-ver', 'v10.10');
    delete window.__bcStateReadOnly;
  });
  assert.equal(await page.evaluate(injection), 'ok');
  assert.equal(await page.evaluate(() => typeof window.__bcStateReadOnly), 'function');
  assert.equal(await page.evaluate(injection), 'already-installed');
});

browserTest('WorkBuddy refuses to silently trim an oversized legacy theme library', async t => {
  const { dir, page } = await workBuddyFixture(t);
  const themes = Array.from({ length: 201 }, (_, i) => ({
    id: 'legacy-' + i, type: 'image', name: 'theme ' + i,
    path: path.join(dir, i === 200 ? 'wallpaper.png' : i + '.png'),
  }));
  const saved = { themes, wallpaper: themes[200].path, activeThemeId: themes[200].id };
  const before = await page.evaluate(() => window.__bcPersistGet());
  await page.evaluate(value => window.__bcRestoreState(value), saved);
  const restored = await page.evaluate(() => window.__bcPersistGet());
  assert.equal(restored, before, 'do not publish a truncated state to the watcher');
  const warning = page.locator('#beauticode-workbuddy-bg-panel [role="alert"]').first();
  assert.equal(await warning.evaluate(el => el.hidden), false);
  assert.match(await warning.textContent(), /200|容量|上限/);
});

browserTest('Desktop CDP refuses to silently trim an oversized legacy library and upgrades live v1.23 payloads', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-bc-desktop-build', 'v1.23');
    delete window.__bcDesktopStateReadOnly;
  });
  assert.equal(await page.evaluate(buildDesktopBackgroundInjection(CURSOR_CDP_SPEC)), 'ok');
  assert.equal(await page.evaluate(() => typeof window.__bcDesktopStateReadOnly), 'function');
  assert.equal(await page.evaluate(buildDesktopBackgroundInjection(CURSOR_CDP_SPEC)), 'already-installed');

  const themes = Array.from({ length: 201 }, (_, i) => ({
    id: 'legacy-' + i, type: 'image', name: 'theme ' + i, path: i + '.png',
  }));
  const before = await page.evaluate(() => window.__bcDesktopPersistGet());
  const ok = await page.evaluate(value => window.__bcDesktopRestoreState(value), {
    themes, wallpaper: '200.png', activeThemeId: 'legacy-200',
  });
  assert.equal(ok, false);
  assert.equal(await page.evaluate(() => window.__bcDesktopPersistGet()), before);
  const alert = page.locator('#beauticode-cursor-background-panel [role="alert"]').first();
  assert.match(await alert.textContent(), /200|容量|上限/);
});

for (const workBuddy of [true, false]) {
  browserTest((workBuddy ? 'WorkBuddy' : 'Desktop CDP') + ' refuses partial legacy rows before mutating live settings', async t => {
    const wb = workBuddy ? await workBuddyFixture(t) : null;
    const page = wb ? wb.page : await fixture(t);
    const script = wb ? wb.injection : buildDesktopBackgroundInjection(CURSOR_CDP_SPEC);
    // Model an already mounted pre-validation payload with a stale restore closure.
    await page.evaluate(isWorkBuddy => {
      if (isWorkBuddy) {
        document.documentElement.setAttribute('data-bc-bg-ver', 'v10.11');
        window.__bcRestoreState = () => true;
      } else {
        document.documentElement.setAttribute('data-bc-desktop-build', 'v1.24');
        window.__bcDesktopRestoreState = () => true;
      }
    }, workBuddy);
    assert.equal(await page.evaluate(script), 'ok');
    assert.equal(await page.evaluate(script), 'already-installed');
    const result = await page.evaluate(wb => {
      const restore = wb ? window.__bcRestoreState : window.__bcDesktopRestoreState;
      const get = wb ? window.__bcPersistGet : window.__bcDesktopPersistGet;
      const before = get();
      const row = {id: 'good', name: 'Wallpaper', path: 'wallpaper.png', type: 'image'};
      const damaged = wb ? {...row, id: 'bad', path: null} : {...row, id: 'bad', type: undefined};
      const accepted = restore({dim: 38, cleared: true, themes: [row, damaged]});
      return {accepted, unchanged: before === get()};
    }, workBuddy);
    assert.deepEqual(result, {accepted: false, unchanged: true});
  });
}
