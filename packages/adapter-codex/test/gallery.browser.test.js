import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';

const runtime = process.env.BEAUTICODE_PLAYWRIGHT_MODULE;
const browserTest = runtime ? test : test.skip;
for (const host of ['codex', 'dsh']) {
  browserTest(`${host} gallery confines keyboard focus, restores it, and ignores stale responses`, async t => {
    const { chromium } = await import(runtime);
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('http://127.0.0.1:19339/**', route => route.fulfill({ body: '<button id="opener">Open</button><textarea id="composer"></textarea>', contentType: 'text/html' }));
    await page.goto('http://127.0.0.1:19339/');
    await page.evaluate(() => {
      const payload = route => route.includes('/config') ? { enabled: true, url: '' } : { skins: [{ id: 'skin-abcdefgh', name: route.includes('type=image') ? 'old-image' : 'new-video', type: 'video' }] };
      window.fetch = async route => {
        await new Promise(r => setTimeout(r, route.includes('type=image') ? 180 : 10));
        return { ok: true, headers: { get: () => 'application/json' }, json: async () => payload(route) };
      };
      window.beauticodeConsole = raw => {
        const req = JSON.parse(raw);
        setTimeout(() => {
          const pending = window.__beauticodeBridgePending.get(req.id);
          window.__beauticodeBridgePending.delete(req.id);
          pending.resolve(payload(req.path));
        }, req.path.includes('type=image') ? 180 : 10);
      };
    });
    const source = host === 'codex' ? new URL('../src/renderer/gallery.js', import.meta.url) : new URL('../../../integrations/deepseek-harness/gallery.js', import.meta.url);
    await page.addScriptTag({ content: await fs.readFile(source, 'utf8') });
    await page.locator('#opener').focus();
    await page.evaluate(() => window.BeauticodeGallery.open());
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.type('fixture');
    assert.equal(await page.locator('#composer').inputValue(), '');
    assert.equal(await page.evaluate(() => document.getElementById('beauticode-gallery').contains(document.activeElement)), true);
    await page.locator('.bcg-type').selectOption('image');
    await page.locator('.bcg-type').selectOption('video');
    await page.waitForTimeout(250);
    assert.match(await page.locator('.bcg-grid').innerText(), /new-video/);
    assert.doesNotMatch(await page.locator('.bcg-grid').innerText(), /old-image/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#beauticode-gallery').isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'opener');
    await page.evaluate(() => window.BeauticodeGallery.open());
    await page.locator('.bcg-type').selectOption('image');
    await page.evaluate(() => window.BeauticodeGallery.close());
    await page.waitForTimeout(250);
    assert.doesNotMatch(await page.locator('.bcg-grid').textContent(), /old-image/);
  });
}

browserTest('Codex gallery loads official covers for images and videos', async t => {
  const { chromium } = await import(runtime);
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('http://127.0.0.1:19339/', route => route.fulfill({
    body: '<main></main>',
    contentType: 'text/html',
  }));
  const root = 'https://hnnulwh.cn/api/skins';
  const imageCover = `${root}/skin-abcdefgh/card`;
  const videoCover = `${root}/skin-ijklmnop/card`;
  await page.route(imageCover, route => route.fulfill({
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ6sAAAAASUVORK5CYII=', 'base64'),
    contentType: 'image/png',
  }));
  await page.route(videoCover, route => route.fulfill({ status: 503 }));
  await page.goto('http://127.0.0.1:19339/');
  await page.evaluate(() => {
    window.beauticodeConsole = raw => {
      const { id, path } = JSON.parse(raw);
      const payload = path.endsWith('/config') ? { enabled: true } : {
        skins: [
          { id: 'skin-abcdefgh', name: '图片样例', type: 'image' },
          { id: 'skin-ijklmnop', name: '视频样例', type: 'video' },
        ],
      };
      window.__beauticodeBridgePending.get(id).resolve(payload);
    };
  });
  const source = new URL('../src/renderer/gallery.js', import.meta.url);
  await page.addScriptTag({ content: await fs.readFile(source, 'utf8') });

  const requests = Promise.all([imageCover, videoCover].map(url => page.waitForRequest(url, { timeout: 5000 })));
  await page.evaluate(() => window.BeauticodeGallery.open());
  await requests;
  await page.waitForFunction(() => document.querySelector('[data-id="skin-abcdefgh"] img')?.naturalWidth > 0);
  assert.equal(await page.getByRole('button', { name: '图片样例' }).locator('img').isVisible(), true);
  await page.getByRole('button', { name: '视频样例 · 视频' }).getByText('预览暂不可用').waitFor();
});

browserTest('DSH gallery is discoverable as modal only while open', async t => {
  const { chromium } = await import(runtime);
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('http://127.0.0.1:19339/', route => route.fulfill({
    body: '<button id="opener">Open</button>',
    contentType: 'text/html',
  }));
  await page.route('**/__beauticode/ui/gallery/config', route => route.fulfill({
    json: { enabled: false, url: '' },
  }));
  await page.goto('http://127.0.0.1:19339/');
  const source = new URL('../../../integrations/deepseek-harness/gallery.js', import.meta.url);
  await page.addScriptTag({ content: await fs.readFile(source, 'utf8') });

  const gallery = page.locator('#beauticode-gallery');
  const modal = page.locator('dialog[open], [aria-modal="true"]');
  assert.equal(await gallery.isHidden(), true);
  assert.equal(await modal.count(), 0, 'a hidden gallery must not suppress reading focus');

  for (const close of [
    () => page.keyboard.press('Escape'),
    () => gallery.getByRole('button', { name: '关闭' }).click(),
    () => gallery.click({ position: { x: 5, y: 5 } }),
    () => page.evaluate(() => window.BeauticodeGallery.close()),
  ]) {
    await page.locator('#opener').focus();
    await page.evaluate(() => window.BeauticodeGallery.open());
    assert.equal(await modal.count(), 1);
    assert.equal(await modal.isVisible(), true);
    assert.equal(await modal.getAttribute('role'), 'dialog');
    assert.equal(await modal.getAttribute('aria-labelledby'), 'bcg-title');
    await close();
    assert.equal(await modal.count(), 0);
    assert.equal(await gallery.isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'opener');
  }
});
