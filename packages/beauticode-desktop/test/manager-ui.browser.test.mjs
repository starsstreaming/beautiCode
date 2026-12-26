import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runtime = process.env.BEAUTICODE_PLAYWRIGHT_MODULE;
const browserTest = runtime ? test : test.skip;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/manager');
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ6sAAAAASUVORK5CYII=', 'base64');

const TINY_MP4 = Buffer.from('AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMxbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlt0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABgAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAAAAABAAAAAAHTbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAACABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABfm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAT5zdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2V7DxAAAAwAEAAADAFA8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAwAAAAIAAAAUYnRydAAAAAAAAILwAAAAAAAAABhzdHRzAAAAAAAAAAEAAAACAAAEAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAACAAAAAQAAABxzdHN6AAAAAAAAAAAAAAACAAADLAAAABoAAAAUc3RjbwAAAAAAAAABAAADYQAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAyAAAACGZyZWUAAANObWRhdAAAAq4GBf//qtxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjMgMDQ4MGNiMCAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj0xMCBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAAHZliIQAZ8vK9Bqwng32+iThznGDx/D1/taVmnaWsweo+KIPS2WoGO/H9TAkiSNNrzvrkIl65YIYyJZfaVx+4XUwk5NCQRugCIm/OqqH+iPTPZRgB6nBgmH2czlLWP/VYRSuOXUR/xjsNI1jxsJZv2oGI75D+OzBAAAAFkGaIWxCH+WowldGC7eLHJ5as09ATIA=', 'base64');


function fixture(revision = 'rev-1') {
  return {
    host: 'codex',
    customRoot: false,
    revision,
    themes: [
      {
        id: 'theme-a', name: '晨光山峦', type: 'image', effects: true, favorite: true,
        tags: ['自然', '清晨'], savedAt: '2026-12-20T09:00:00Z', lastUsedAt: '2026-12-21T08:00:00Z',
        bytes: 2 * 1024 * 1024, missing: false, current: true, builtin: false,
        videoPositionSec: null, preview: './media/a.png',
      },
      {
        id: 'theme-b', name: '夜色码头', type: 'video', effects: false, favorite: false,
        tags: ['夜色', '工作'], savedAt: '2026-12-19T10:00:00Z', lastUsedAt: '2026-12-20T22:00:00Z',
        bytes: 12 * 1024 * 1024, missing: false, current: false, builtin: false,
        videoPositionSec: 4, preview: './media/b.mp4',
      },
      {
        id: 'theme-c', name: '移动后的壁纸', type: 'image', effects: false, favorite: false,
        tags: ['工作'], savedAt: '2026-12-18T12:00:00Z', lastUsedAt: null,
        bytes: 1024 * 1024, missing: true, current: false, builtin: false, local: true, relinkable: true,
        videoPositionSec: null, preview: null,
      },
    ],
  };
}

async function createServer() {
  let library = fixture();
  const calls = [];
  let failNextChange = null;
  let failNextLibrary = null;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/media/a.png') {
      response.writeHead(200, { 'Content-Type': 'image/png' });
      response.end(PIXEL);
      return;
    }
    if (url.pathname === '/media/b.mp4') {
      response.writeHead(200, { 'Content-Type': 'video/mp4' });
      response.end(TINY_MP4);
      return;
    }
    if (url.pathname === '/library') {
      if (failNextLibrary) {
        const error = failNextLibrary;
        failNextLibrary = null;
        response.writeHead(503, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(library));
      return;
    }
    if (url.pathname === '/change' && request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push(body);
      if (failNextChange) {
        const failure = failNextChange;
        failNextChange = null;
        response.writeHead(failure.status || 409, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: failure.error }));
        return;
      }
      if (body.revision !== library.revision) {
        response.writeHead(409, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: '主题库已更新，请刷新后重试' }));
        return;
      }
      library = structuredClone(library);
      library.revision = `rev-${calls.length + 1}`;
      const selected = library.themes.filter(theme => body.ids.includes(theme.id));
      if (body.action === 'edit') {
        for (const theme of selected) Object.assign(theme, body.patch?.names ?
          { name: body.patch.names[body.ids.indexOf(theme.id)] } : body.patch || {});
      } else if (body.action === 'apply') {
        for (const theme of library.themes) theme.current = body.ids.includes(theme.id);
      } else if (body.action === 'delete') {
        library.themes = library.themes.filter(theme => !body.ids.includes(theme.id));
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(library));
      return;
    }
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;
  return {
    base,
    calls,
    getLibrary: () => structuredClone(library),
    setLibrary: next => { library = structuredClone(next); },
    failNextChange: error => { failNextChange = error; },
    failNextLibrary: error => { failNextLibrary = error; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

browserTest('Theme Manager 2.0 browser acceptance', async t => {
  const screenshotDir = process.env.BEAUTICODE_MANAGER_SCREENSHOTS || await fs.mkdtemp(path.join(os.tmpdir(), 'bc-ui-'));
  if (!process.env.BEAUTICODE_MANAGER_SCREENSHOTS) t.after(() => fs.rm(screenshotDir, { recursive: true, force: true }));
  const { chromium } = await import(runtime);
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  await fs.mkdir(screenshotDir, { recursive: true });

  const server = await createServer();
  t.after(() => server.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const failedRequests = [];
  page.on('requestfailed', request => failedRequests.push(request.url()));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1' || url.port !== String(new URL(server.base).port)) {
      await route.continue();
      return;
    }
    const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
    const candidate = path.resolve(root, relative);
    if (!candidate.startsWith(root)) {
      await route.fulfill({ status: 403, body: 'forbidden' });
      return;
    }
    try {
      const body = await fs.readFile(candidate);
      const contentType = candidate.endsWith('.js') ? 'text/javascript; charset=utf-8'
        : candidate.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8';
      await route.fulfill({ status: 200, contentType, body });
    } catch {
      await route.continue();
    }
  });

  await page.goto(server.base, { waitUntil: 'networkidle' });
  await page.locator('.theme-card').first().waitFor();
  assert.equal(await page.locator('h1').textContent(), '主题管理器 2.0');
  assert.equal(await page.locator('script:not([src]), style, [style], [onclick]').count(), 0);
  assert.equal(await page.locator('a[href^="http"], img[src^="http"], video[src^="http"]').count(), 0);
  assert.equal(await page.getByRole('link', { name: '打开诊断 Doctor' }).getAttribute('href'), './doctor.html');
  assert.equal(await page.locator('#host-label').textContent(), '宿主：codex');
  assert.equal(await page.locator('.theme-card').count(), 3);
  await page.screenshot({ path: path.join(screenshotDir, '01-overview.png'), fullPage: true });

  // Search, filter, sort, tags and recent
  await page.locator('#search-input').fill('夜色');
  assert.equal(await page.locator('.theme-card').count(), 1);
  assert.match(await page.locator('.theme-card').first().innerText(), /夜色码头/);
  await page.locator('#search-input').fill('');
  await page.locator('#filter-tag').selectOption('工作');
  assert.equal(await page.locator('.theme-card').count(), 2);
  await page.locator('#filter-tag').selectOption('');
  await page.locator('#filter-status').selectOption('recent');
  assert.equal(await page.locator('.theme-card').count(), 2);
  await page.locator('#filter-status').selectOption('missing');
  assert.equal(await page.locator('.theme-card').count(), 1);
  assert.match(await page.locator('.theme-card').first().innerText(), /移动后的壁纸/);
  await page.locator('#filter-status').selectOption('all');
  await page.locator('#sort-select').selectOption('bytes-desc');
  assert.match(await page.locator('.theme-card').first().innerText(), /夜色码头/);
  await page.locator('#sort-select').selectOption('saved-desc');

  // Detailed storage
  assert.equal(await page.locator('#storage-total').textContent(), '3');
  assert.equal(await page.locator('#storage-bytes').textContent(), '15 MB');
  assert.equal(await page.locator('#storage-types').textContent(), '2 / 1 / 0');
  assert.equal(await page.locator('#storage-missing').textContent(), '1');
  assert.equal(await page.locator('#storage-image-bytes').textContent(), '3.0 MB');
  assert.equal(await page.locator('#storage-video-bytes').textContent(), '12 MB');
  assert.match(await page.locator('#storage-tags').innerText(), /工作：2 个/);
  assert.match(await page.locator('#storage-largest').innerText(), /夜色码头/);

  // Video cards decode one muted frame and immediately release the decoder.
  await page.waitForFunction(() => document.querySelectorAll('canvas[data-ready]').length === 2);
  assert.equal(await page.locator('.card-preview video').count(), 0);
  assert.equal(await page.locator('[data-id="theme-b"] canvas').getAttribute('data-kind'), 'video');

  // Missing media repair hint
  await page.locator('[data-id="theme-c"] .card-title').click();
  const relinkText = await page.locator('#relink-command').textContent();
  assert.equal(relinkText, 'beauticode-desktop themes relink --host codex --id theme-c --file PATH');
  await page.locator('#relink-file').fill('D:\\Media\\wallpaper.png');
  assert.equal(await page.locator('#relink-command').textContent(),
    'beauticode-desktop themes relink --host codex --id theme-c --file "D:\\Media\\wallpaper.png"');
  await page.locator('#relink-confirm-copy').click();
  assert.match(await page.locator('#relink-command').textContent(), / --confirm$/);
  await page.screenshot({ path: path.join(screenshotDir, '02-missing-and-detail.png'), fullPage: true });

  // Favorite + edit detail
  await page.locator('[data-id="theme-b"] .card-title').click();
  await page.locator('#detail-tags').fill('夜色, 精选');
  await page.locator('#detail-favorite').check();
  await page.getByRole('button', { name: '保存信息' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-id="theme-b"] .badge.favorite').length === 1);
  assert.deepEqual(server.getLibrary().themes.find(theme => theme.id === 'theme-b').tags, ['夜色', '精选']);

  // A response to the first save must not consume a later, blurred draft.
  const pending = Promise.withResolvers(), resume = Promise.withResolvers();
  await page.route('**/change', async route => {
    pending.resolve();
    await resume.promise;
    await route.continue();
  }, { times: 1 });
  await page.locator('#detail-name').fill('saved-A');
  await page.getByRole('button', { name: '保存信息' }).click();
  await pending.promise;
  await page.locator('#detail-name').fill('new-B');
  await page.locator('#detail-tags').focus();
  resume.resolve();
  await page.waitForFunction(() => document.querySelector('#detail-title').textContent === 'saved-A');
  assert.equal(await page.locator('#detail-name').inputValue(), 'new-B');
  await page.locator('#detail-name').fill('夜色码头');
  await page.getByRole('button', { name: '保存信息' }).click();
  await page.waitForFunction(() => document.querySelector('#detail-title').textContent === '夜色码头');

  const committed = Promise.withResolvers(), respond = Promise.withResolvers();
  await page.route('**/change', async route => {
    const saved = await route.fetch();
    assert.equal(saved.ok(), true);
    committed.resolve();
    await respond.promise;
    await route.fulfill({json: {committed: true, refreshFailed: true}});
  }, {times: 1});
  await page.locator('#detail-name').fill('server-A');
  await page.getByRole('button', {name: '保存信息'}).click();
  await committed.promise;
  await page.locator('#detail-name').fill('pending-B');
  await page.locator('#detail-tags').focus();
  respond.resolve();
  await page.waitForFunction(() => document.querySelector('#banner').textContent.includes('刷新失败'));
  await page.locator('#refresh-button').click();
  await page.waitForFunction(() => document.querySelector('#detail-title').textContent === 'server-A');
  assert.equal(await page.locator('#detail-name').inputValue(), 'pending-B');

  // Batch favorite, unfavorite, tags, rename and delete with confirmation
  await page.locator('[data-id="theme-a"] .card-select').check();
  await page.locator('[data-id="theme-b"] .card-select').check();
  assert.equal(await page.locator('#selection-count').textContent(), '已选择 2 个主题');
  await page.locator('#batch-favorite').click();
  await page.waitForFunction(() => document.querySelector('#batch-favorite')?.disabled === false);
  await page.locator('#batch-favorite').click();
  await page.waitForFunction(() => document.querySelector('#banner')?.textContent.includes('已批量加入收藏'));
  await page.waitForFunction(() => document.querySelectorAll('.badge.favorite').length === 2);
  await page.locator('#batch-unfavorite').click();
  await page.waitForFunction(() => document.querySelector('#banner')?.textContent.includes('已批量取消收藏'));
  await page.waitForFunction(() => document.querySelectorAll('.badge.favorite').length === 0);
  await page.locator('[data-id="theme-b"] .card-title').click();
  await page.locator('#detail-tags').fill('not sent, draft');
  await page.locator('#detail-name').fill('not sent');
  await page.locator('#batch-tag').click();
  await page.locator('#batch-tags-input').fill('共享, 收藏夹');
  server.failNextChange({ status: 503, error: '暂时无法写入' });
  await page.locator('#batch-save').click();
  await page.locator('#confirm-ok').click();
  await page.locator('#banner.error').waitFor();
  assert.equal(await page.locator('#batch-panel').evaluate(panel => panel.open), true, 'failed write must keep the batch editor open');
  assert.equal(await page.locator('#batch-tags-input').inputValue(), '共享, 收藏夹', 'failed write must preserve the draft');
  await page.locator('#batch-save').click();
  await page.locator('#confirm-ok').click();
  await page.waitForFunction(() => document.querySelector('#banner').textContent.includes('批量标签已更新'));
  assert.deepEqual(server.getLibrary().themes.find(theme => theme.id === 'theme-a').tags, ['共享', '收藏夹']);

  assert.equal(await page.locator('#detail-tags').inputValue(), 'not sent, draft');
  await page.locator('#batch-rename').click();
  await page.locator('#batch-name-input').fill('工作台');
  server.failNextChange({ status: 503, error: '暂时无法写入' });
  await page.locator('#batch-save').click();
  await page.locator('#confirm-ok').click();
  await page.locator('#banner.error').waitFor();
  assert.equal(await page.locator('#batch-panel').evaluate(panel => panel.open), true, 'failed write must keep the batch editor open');
  assert.equal(await page.locator('#batch-name-input').inputValue(), '工作台', 'failed write must preserve the draft');
  await page.locator('#batch-save').click();
  await page.locator('#confirm-ok').click();
  await page.waitForFunction(() => document.body.innerText.includes('工作台 01'));
  const renamed = server.getLibrary().themes.filter(theme => theme.id === 'theme-a' || theme.id === 'theme-b');
  assert.deepEqual(renamed.map(theme => theme.name), ['工作台 01', '工作台 02']);

  assert.equal(await page.locator('#detail-name').inputValue(), 'not sent');

  // Error state from POST ./change
  server.failNextChange({ status: 409, error: '主题库已更新，请刷新后重试' });
  await page.locator('#batch-delete').click();
  await page.locator('#confirm-ok').click();
  await page.locator('#banner.error').waitFor();
  assert.match(await page.locator('#banner').innerText(), /主题库已更新/);
  assert.equal(server.getLibrary().themes.length, 3);

  // Successful batch delete after error
  await page.locator('#batch-delete').click();
  assert.match(await page.locator('#confirm-note').innerText(), /不会自动备份.*托管的媒体会随主题删除/);
  await page.locator('#confirm-ok').click();
  await page.waitForFunction(() => document.querySelectorAll('.theme-card').length === 1);
  assert.equal(await page.locator('#banner').innerText(), '主题已删除。');
  assert.equal(server.getLibrary().themes[0].id, 'theme-c');

  // Apply and client-reopen notice
  const repaired = server.getLibrary();
  repaired.themes[0].missing = false;
  server.setLibrary(repaired);
  await page.locator('#refresh-button').click();
  await page.waitForFunction(() => !document.querySelector('.badge.missing'));
  await page.locator('.theme-card .card-title').first().click();
  await page.getByRole('button', { name: '启用主题' }).click();
  await page.waitForFunction(() => document.querySelector('#banner').textContent.includes('重新打开客户端'));
  assert.match(await page.locator('#banner').innerText(), /重新打开客户端/);
  assert.equal(server.getLibrary().themes[0].current, true);
  assert.ok(server.calls.some(call => call.action === 'apply' && call.ids.includes('theme-c')));

  // GET ./library error state and recover through refresh
  server.failNextLibrary('本地主题服务暂不可用');
  await page.locator('#refresh-button').click();
  await page.locator('#banner.error').waitFor();
  assert.match(await page.locator('#banner').innerText(), /本地主题服务暂不可用/);
  await page.locator('#refresh-button').click();
  // A failed refresh keeps the previous cards visible. Wait until the retry
  // has rendered its replacement cards before moving keyboard focus.
  await page.locator('#refresh-button:enabled').waitFor();
  await page.locator('.theme-card').first().waitFor();
  assert.equal(await page.locator('#banner.error').count(), 0);

  // Keyboard roving focus and dialog accessibility
  await page.locator('[data-id="theme-c"] .card-title').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.theme-card')?.dataset.id), 'theme-c');
  await page.locator('#sort-select').selectOption('saved-desc');
  await page.locator('[data-id="theme-c"] .card-title').focus();
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.theme-card')?.dataset.id), 'theme-c');
  await page.locator('.card-select').check();
  await page.locator('#batch-delete').click();
  assert.equal(await page.evaluate(() => document.querySelector('#confirm-dialog').open), true);
  assert.equal(await page.evaluate(() => document.getElementById('confirm-cancel') === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.querySelector('#confirm-dialog').open), false);
  assert.equal(await page.evaluate(() => document.querySelectorAll('[aria-live="polite"]').length >= 2), true);
  await page.route('**/change', route => route.fulfill({
    json: { committed: true, refreshFailed: true, cleanupPending: true },
  }), { times: 1 });
  await page.locator('.theme-card .card-title').first().click();
  await page.getByRole('button', { name: '启用主题' }).click();
  await page.waitForFunction(() => document.querySelector('#banner').textContent.includes('刷新失败'));
  assert.match(await page.locator('#banner').innerText(), /临时备份未能清理.*无需重复提交/);
  assert.equal(pageErrors.length, 0, `页面异常：${pageErrors.join('; ')}`);
  assert.equal(failedRequests.filter(url => !url.includes('/media/b.mp4')).length, 0,
    `资源请求失败：${failedRequests.join('; ')}`);
  await page.screenshot({ path: path.join(screenshotDir, '03-final.png'), fullPage: true });
});

test("manager browser scripts stay within the 500-line module limit", async () => {
  for (const name of await fs.readdir(root)) {
    if (!name.endsWith('.js')) continue;
    const lines = (await fs.readFile(path.join(root, name), 'utf8')).trimEnd().split('\n').length;
    assert.ok(lines <= 500, `${name} has ${lines} lines`);
  }
});

test('quoted tags must end at a separator, not inside a bare label', async () => {
  const {parseTags, formatTags} = await import('../src/manager/manager-format.js');
  assert.deepEqual(parseTags('"a"b'), ['"a"b']);
  const valid = ['night shift', 'added', 'A"B', '中文，内容'];
  assert.deepEqual(parseTags(formatTags(valid)), valid);
});
