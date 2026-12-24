import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openLibrary, changeLibrary, inspectLibrary } from '../src/theme-library.mjs';
import { serveManager } from '../src/theme-server.mjs';

const mod = process.env.BEAUTICODE_PLAYWRIGHT_MODULE;
const browserTest = mod ? test : test.skip;
const launchOptions = {
  headless: true,
  ...(process.env.BEAUTICODE_BROWSER_CHANNEL
    ? { channel: process.env.BEAUTICODE_BROWSER_CHANNEL }
    : process.platform === 'win32'
      ? { channel: 'msedge' }
      : {}),
};
const card = id => `.theme-card[data-id="${id}"]`;

async function setup(t, themes, host = 'workbuddy') {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ui-audit-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const store = openLibrary(host, temp);
  const file = path.join(temp, 'unavailable.png');
  await fs.writeFile(store.stateFile, JSON.stringify({
    themes: themes.map(theme => ({ type: 'image', path: file, ...theme })),
  }));
  const { server, url } = await serveManager(store, host);
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const { chromium } = await import(mod);
  const browser = await chromium.launch(launchOptions);
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(url);
  return { store, url, browser, page };
}

browserTest('manager round-trips valid backend labels when only name changes or another tag is added', async t => {
  const { store, page } = await setup(t, [{ id: 'a', name: 'original' }]);
  const tags = ['night shift', '灰，蓝', 'mood,calm', 'say "hi"'];
  const { view } = await inspectLibrary(store, 'workbuddy');
  const edited = await changeLibrary(store, 'workbuddy', { revision: view.revision, action: 'edit', ids: ['a'], patch: { tags } });
  assert.deepEqual(edited.themes[0].tags, tags);
  await page.reload();
  await page.locator(card('a') + ' .card-title').click();
  await page.locator('#detail-name').fill('renamed');
  let pending = page.waitForResponse(r => r.url().endsWith('/change'));
  await page.getByRole('button', { name: '保存信息', exact: true }).click();
  assert.equal((await pending).status(), 200);
  let stored = JSON.parse(await fs.readFile(store.stateFile, 'utf8')).themes[0];
  assert.equal(stored.name, 'renamed');
  assert.deepEqual(stored.tags, tags);
  const field = page.locator('#detail-tags');
  await page.waitForFunction(() => document.querySelector('#detail-title')?.textContent === 'renamed');
  await field.fill((await field.inputValue()) + ', added');
  pending = page.waitForResponse(r => r.url().endsWith('/change'));
  await page.getByRole('button', { name: '保存信息', exact: true }).click();
  assert.equal((await pending).status(), 200);
  stored = JSON.parse(await fs.readFile(store.stateFile, 'utf8')).themes[0];
  assert.deepEqual(stored.tags, [...tags, 'added']);
});

browserTest('native dynamic scene is not an image; card and detail must not offer unsupported apply', async t => {
  const { page, store } = await setup(t, [{ id: 'scene-1', name: 'Orbit scene', type: 'scene', path: 'scene-reference' }], 'doubaowork');
  const { view } = await inspectLibrary(store, 'doubaowork');
  assert.equal(view.themes[0].type, 'scene');
  await assert.rejects(changeLibrary(store, 'doubaowork', { revision: view.revision, action: 'apply', ids: ['scene-1'] }), /原客户端/);
  const row = page.locator(card('scene-1'));
  await row.locator('.card-title').click();
  assert.match((await row.locator('.badge').allTextContents()).join(' '), /场景/);
  assert.ok(await row.locator('[data-mutation="apply"]').isDisabled());
  assert.ok(await page.getByRole('button', { name: '启用主题', exact: true }).isDisabled());
  await page.locator('#filter-type').selectOption('image');
  assert.equal(await page.locator('.theme-card').count(), 0);
  await page.locator('#filter-type').selectOption('scene');
  assert.equal(await page.locator('.theme-card').count(), 1);
  assert.match(await page.locator('#storage-types').innerText(), /^0 \/ 0 \/ 1$/);
});

browserTest('200 native rows: keyboard End, narrow viewport, stale second tab; 201 rejected without rewriting', async t => {
  const { page, url, browser, store } = await setup(
    t,
    Array.from({ length: 200 }, (_, i) => ({ id: 't' + i, name: 'T' + String(i).padStart(3, '0') })),
  );
  await page.waitForFunction(() => document.querySelectorAll('.theme-card').length === 200);
  await page.setViewportSize({ width: 390, height: 760 });
  await page.locator('#sort-select').selectOption('name-asc');
  await page.locator('.theme-card .card-title').first().focus();
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'T199');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const second = await browser.newPage();
  await second.goto(url);
  await second.locator(card('t0')).waitFor();
  let response = page.waitForResponse(r => r.url().endsWith('/change'));
  await page.locator(card('t0') + ' [data-mutation="favorite"]').click();
  assert.equal((await response).status(), 200);
  response = second.waitForResponse(r => r.url().endsWith('/change'));
  await second.locator(card('t1') + ' [data-mutation="favorite"]').click();
  assert.equal((await response).status(), 409);
  const contents = JSON.parse(await fs.readFile(store.stateFile, 'utf8'));
  assert.equal(contents.themes[0].favorite, true);
  assert.ok(!contents.themes[1].favorite);
  contents.themes.push({ id: 'extra', type: 'image', name: 'extra', path: '/tmp/unavailable.png' });
  const over = JSON.stringify(contents);
  await fs.writeFile(store.stateFile, over);
  await page.locator('#refresh-button').click();
  await page.locator('#banner.error').waitFor();
  assert.equal(await fs.readFile(store.stateFile, 'utf8'), over);
});

browserTest('batch favorite/unfavorite commits only favorite draft while preserving unsaved name and tags', async t => {
  const { page } = await setup(t, [
    { id: 'a', name: 'Alpha', tags: ['work'], favorite: false },
    { id: 'b', name: 'Beta', tags: ['night'], favorite: true },
  ]);
  await page.locator(card('a') + ' .card-title').click();
  await page.locator('#detail-name').fill('Alpha Draft');
  await page.locator('#detail-tags').fill('work, draft-tag');
  await page.locator('#detail-favorite').check();

  // Select both and run batch unfavorite: server stays false for 'a', so only
  // committedFields:['favorite'] clears the stale checked draft on 'a'.
  await page.locator(card('a') + ' .card-select').check();
  await page.locator(card('b') + ' .card-select').check();
  let response = page.waitForResponse(r => r.url().endsWith('/change'));
  await page.locator('#batch-unfavorite').click();
  assert.equal((await response).status(), 200);
  await page.waitForFunction(() => document.querySelector('#banner')?.textContent.includes('已批量取消收藏'));

  assert.equal(await page.locator('#detail-favorite').isChecked(), false, 'committed batch unfavorite must clear favorite draft');
  assert.equal(await page.locator('#detail-name').inputValue(), 'Alpha Draft', 'unsaved name draft must survive');
  assert.equal(await page.locator('#detail-tags').inputValue(), 'work, draft-tag', 'unsaved tags draft must survive');

  // Toggle favorite draft again, then commit batch favorite.
  response = page.waitForResponse(r => r.url().endsWith('/change'));
  await page.locator('#batch-favorite').click();
  assert.equal((await response).status(), 200);
  await page.waitForFunction(() => document.querySelector('#banner')?.textContent.includes('已批量加入收藏'));
  assert.equal(await page.locator('#detail-favorite').isChecked(), true, 'batch favorite must reflect committed state');
  assert.equal(await page.locator('#detail-name').inputValue(), 'Alpha Draft');
  assert.equal(await page.locator('#detail-tags').inputValue(), 'work, draft-tag');
});
