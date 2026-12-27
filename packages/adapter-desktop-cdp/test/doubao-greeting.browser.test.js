import assert from 'node:assert/strict';
import test from 'node:test';

const browserTest = process.env.BEAUTICODE_PLAYWRIGHT_MODULE ? test : test.skip;

for (const host of ['doubao', 'doubaowork']) {
  browserTest(host + ' removes only the greeting reveal mask over an active wallpaper', async t => {
    const adapter = await import('../../adapter-' + host + '/dist/index.js');
    const name = host === 'doubao' ? 'Doubao' : 'DoubaoWork';
    const inject = adapter['build' + name + 'BackgroundInjection']();
    const cleanup = adapter['build' + name + 'BackgroundCleanup']();
    const { chromium } = await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE);
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ deviceScaleFactor: 1.5 });
    await page.setContent('<style>' +
      ':root{--chat-bg-color:white} [class*="greeting-text-"]{position:relative;width:327px;height:40px}' +
      '[class*="greeting-text-"]::after,.keep::after{content:"";position:absolute;left:0;top:0;' +
      'width:100%;height:45px;background:var(--chat-bg-color);transform:translateX(calc(100% + 32px))}' +
      '</style><main id="chat-route-layout"><nav><div data-testid="skill-page-item-more">' +
      '<span class="font-medium">更多</span></div></nav>' +
      '<section id="flow-chat-guidance-page"><div id="title" class="relative greeting-text-A1">Welcome</div>' +
      '<button class="keep">Action</button></section>' +
      '<div id="other" class="greeting-text-other">Outside</div></main>');
    const colors = () => page.evaluate(() => ['#title', '.keep', '#other'].map(selector =>
      getComputedStyle(document.querySelector(selector), '::after').backgroundColor));
    const white = 'rgb(255, 255, 255)', dark = 'rgb(30, 31, 32)', clear = 'rgba(0, 0, 0, 0)';
    assert.equal(await page.evaluate(inject), 'ok');
    assert.deepEqual(await colors(), [white, white, white]);
    await page.evaluate(() => document.documentElement.setAttribute('data-bc-active', 'true'));
    assert.deepEqual(await colors(), [clear, white, white]);
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--chat-bg-color', 'rgb(30,31,32)');
      document.querySelector('#title').className = 'greeting-text-NewHash relative';
    });
    assert.deepEqual(await colors(), [clear, dark, dark]);
    assert.equal(await page.evaluate(inject), 'already-installed');
    // Upgrade in an open renderer with the same runtime build but stale contract CSS.
    await page.evaluate(kind => {
      const style = document.getElementById('beauticode-' + kind + '-background-style');
      style.textContent = style.textContent.replaceAll('greeting-text-', 'old-greeting-');
    }, host);
    assert.deepEqual(await colors(), [dark, dark, dark]);
    assert.equal(await page.evaluate(inject), 'ok');
    await page.evaluate(() => document.documentElement.setAttribute('data-bc-active', 'true'));
    assert.deepEqual(await colors(), [clear, dark, dark]);
    await page.evaluate(() => document.documentElement.removeAttribute('data-bc-active'));
    assert.deepEqual(await colors(), [dark, dark, dark]);
    await page.evaluate(cleanup);
    assert.deepEqual(await colors(), [dark, dark, dark]);
  });
}
