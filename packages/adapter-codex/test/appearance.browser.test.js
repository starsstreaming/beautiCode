import assert from 'node:assert/strict';
import test from 'node:test';
import { buildStarInvitationExpression, STAR_BROWSER_BINDING } from '@beauticode/core';
import { loadRendererSource, buildInjectionExpression } from '../dist/payload.js';

const runtime = process.env.BEAUTICODE_PLAYWRIGHT_MODULE;
const browserTest = runtime ? test : test.skip;
const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#789"/></svg>');

browserTest('desktop star invitation hands an explicit click to the system browser', async t => {
  const { page } = await fixture(t);
  const launches = [];
  await page.exposeFunction(STAR_BROWSER_BINDING, payload => { launches.push(payload); });
  await page.evaluate(buildStarInvitationExpression('binding'));
  const invitation = page.locator('#beauticode-star-invitation');
  const open = invitation.getByRole('button', { name: '去 GitHub 加星' });
  await open.evaluate(button => button.click());
  assert.deepEqual(launches, []);
  await open.click();
  await invitation.getByRole('button', { name: '去 GitHub 加星' }).evaluate(button => {
    if (!button.disabled) throw new Error('The native launch is not pending');
  });
  assert.deepEqual(launches, ['']);
  assert.equal(page.context().pages().length, 1);
  await page.evaluate(() => window.__beauticodeStarBrowserResult(false));
  assert.match(await invitation.getByRole('status').innerText(), /再试/);
  await open.click();
  await page.evaluate(() => window.__beauticodeStarBrowserResult(true));
  assert.deepEqual(launches, ['', '']);
  assert.equal(await invitation.count(), 0);
});

async function fixture(t, stored = '0.46', tone = 'dark') {
  const { chromium } = await import(runtime);
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('http://127.0.0.1:19335/**', route => route.fulfill({ body: `<!doctype html><html data-theme="${tone}"><head><style>
    .bg-surface, .renamed-surface {background:rgb(24,24,24)} [data-composer-body]{background:#333}
    .from-surface {background-image:linear-gradient(to top, #181818, transparent)}
    main{height:600px} .decoration{height:240px}
  </style></head><body><div id="root">
    <div id="app-shell-layout">
      <div id="shell-plate" aria-hidden="true" data-app-shell-surface-backing="true" class="pointer-events-none absolute inset-y-0 end-0 rounded-s-xl-base bg-surface"></div>
      <aside class="app-shell-left-panel"></aside>
      <div id="shell-plate-filled" aria-hidden="true" data-app-shell-surface-backing="true" class="pointer-events-none absolute inset-y-0 end-0 bg-surface">keep</div>
      <div id="shell-plate-unmarked" aria-hidden="true" class="pointer-events-none absolute inset-y-0 end-0 bg-surface"></div>
    </div><main>
    <div class="thread-scroll-container"><div>
      <div class="pointer-events-none sticky bottom-0">
        <div id="thread-fade" class="pointer-events-none absolute inset-x-0 from-surface"></div>
        <div id="nonempty-fade" class="pointer-events-none absolute inset-x-0 from-surface">Content</div>
      </div>
      <div id="unpositioned-fade" class="pointer-events-none absolute inset-x-0 from-surface"></div>
    </div></div>
    <div class="pointer-events-none sticky bottom-0">
      <div id="unrelated-fade" class="pointer-events-none absolute inset-x-0 from-surface"></div>
    </div>
    <div id="loose-plate" class="pointer-events-none absolute inset-y-0 end-0 bg-surface"></div>
    <div class="pointer-events-none absolute inset-x-0 bottom-0">
      <div id="decoration" class="decoration pointer-events-none absolute inset-x-0 bottom-0 bg-surface"></div>
      <div data-composer-body><textarea aria-label="Draft"></textarea></div>
    </div><div role="dialog">Dialog</div><div class="bg-surface" id="unrelated">Other surface</div>
  </main></div>
  <div id="outside-root" aria-hidden="true" data-app-shell-surface-backing="true" class="bg-surface"></div>
  </body></html>`, contentType: 'text/html' }));
  await page.goto('http://127.0.0.1:19335/');
  await page.evaluate(value => { if(value !== null) localStorage.setItem('beauticode-dim',value); }, stored);
  const source = await loadRendererSource();
  await page.evaluate(buildInjectionExpression(source.runtimeIife, { generation: 1, media: 'image', imageDataUrl: image }, source.cssText));
  return { page, source };
}

browserTest('saved shadow is restored before the first active background without a console', async t => {
  const { page } = await fixture(t);
  assert.equal(await page.locator('#beauticode-bg-stage').evaluate(n => getComputedStyle(n,'::after').backgroundColor), 'rgba(0, 0, 0, 0.46)');
});

browserTest('host root style replacement cannot desynchronise saved shadow from its setting', async t => {
  const { page, source } = await fixture(t);
  await page.addScriptTag({ content: source.consoleSource });
  await page.evaluate(() => document.documentElement.setAttribute('style','--font-ui-size:14px'));
  await page.waitForTimeout(30);
  assert.equal(await page.locator('#beauticode-bg-stage').evaluate(n => getComputedStyle(n,'::after').backgroundColor), 'rgba(0, 0, 0, 0.46)');
  assert.equal(await page.locator('.bc-dim-value').first().textContent(), '46%');
});

browserTest('zero, automatic and invalid stored shadow keep their intended appearance', async t => {
  for (const [stored, tone, expected] of [
    ['0', 'dark', 'rgba(0, 0, 0, 0)'],
    [null, 'dark', 'rgba(0, 0, 0, 0.4)'],
    [null, 'light', 'rgba(255, 255, 255, 0.4)'],
    ['invalid', 'light', 'rgba(255, 255, 255, 0.4)'],
    ['0.46', 'light', 'rgba(255, 255, 255, 0.46)'],
  ]) {
    const { page, source } = await fixture(t, stored, tone);
    assert.equal(await page.locator('#beauticode-bg-stage').evaluate(n => getComputedStyle(n,'::after').backgroundColor), expected);
    await page.addScriptTag({ content: source.consoleSource });
    if (stored === null || stored === 'invalid') {
      assert.equal(await page.locator('input[aria-label="背景亮度"]').inputValue(), '40');
      assert.equal(await page.locator('.bc-dim-value').first().textContent(), '自动');
    }
    const stage = await page.locator('#beauticode-bg-stage').elementHandle();
    await page.evaluate(() => { BeauticodeBackgroundDim.set(0.7); BeauticodeBackgroundDim.clear(); });
    await page.waitForTimeout(30);
    assert.equal(await page.evaluate(() => localStorage.getItem('beauticode-dim')), null);
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--bc-dim')), '');
    assert.equal(await stage.evaluate(n => getComputedStyle(n,'::after').backgroundColor),
      tone === 'dark' ? 'rgba(0, 0, 0, 0.4)' : 'rgba(255, 255, 255, 0.4)');
    assert.equal(await stage.evaluate(n => n === document.getElementById('beauticode-bg-stage')), true);
    await page.close();
  }
});

browserTest('new composer decoration is transparent while composer and dialogs stay opaque', async t => {
  const { page } = await fixture(t);
  const bg = selector => page.locator(selector).evaluate(n => getComputedStyle(n).backgroundColor);
  assert.equal(await bg('#decoration'), 'rgba(0, 0, 0, 0)');
  assert.equal(await bg('[data-composer-body]'), 'rgb(31, 31, 31)');
  assert.equal(await bg('[role=dialog]'), 'rgb(31, 31, 31)');
  assert.equal(await bg('#unrelated'), 'rgb(24, 24, 24)');
  await page.evaluate(() => window.__BEAUTICODE_BG__.dispose());
  assert.equal(await bg('#decoration'), 'rgb(24, 24, 24)');
});

browserTest('native shell backing stays transparent after sidebar and class changes', async t => {
  const { page } = await fixture(t);
  const bg = selector => page.locator(selector).evaluate(node => getComputedStyle(node).backgroundColor);
  const opaque = 'rgb(24, 24, 24)';
  const transparent = 'rgba(0, 0, 0, 0)';
  assert.equal(await bg('#shell-plate'), transparent);

  await page.evaluate(() => {
    document.querySelector('.app-shell-left-panel').remove();
    const backing = document.querySelector('#shell-plate');
    backing.className = 'renamed-surface';
    document.querySelector('main').append(backing);
    document.documentElement.dataset.theme = 'light';
  });
  assert.equal(await bg('#shell-plate'), transparent);
  for (const selector of ['#shell-plate-filled', '#shell-plate-unmarked', '#loose-plate', '#outside-root']) {
    assert.equal(await bg(selector), opaque, selector);
  }

  await page.evaluate(() => window.__BEAUTICODE_BG__.dispose());
  assert.equal(await bg('#shell-plate'), opaque);
});

browserTest('missing Control Center keeps its retry notice visible in the Codex popup', async t => {
  const { page, source } = await fixture(t);
  await page.evaluate(() => {
    document.querySelector('aside').innerHTML = '<nav><button data-sidebar-destination="builtin:sites">Sites</button></nav>';
  });
  await page.addScriptTag({ content: source.consoleSource });
  const result = await page.evaluate(() => {
    const pop = document.querySelector('#beauticode-console-pop');
    document.querySelector('#beauticode-console .bc-trigger').click();
    const visible = [];
    for (const action of ['control-center', 'doctor']) {
      pop.querySelector('[data-act="' + action + '"]').click();
      visible.push(!pop.hidden && pop.innerText.includes('请稍后重试'));
    }
    let tab;
    window.BeauticodeControlCenter = { open: opts => { tab = opts.tab; } };
    pop.querySelector('[data-act="doctor"]').click();
    return { visible, tab, closed: pop.hidden };
  });
  assert.deepEqual(result, { visible: [true, true], tab: 'doctor', closed: true });
});

browserTest('console follows the native Sites destination in the icon rail and expanded sidebar', async t => {
  const { page, source } = await fixture(t);
  await page.evaluate(() => {
    document.querySelector('aside.app-shell-left-panel').innerHTML = `
      <nav style="display:flex;flex-direction:column;width:50px">
        <button id="explore">探索</button>
        <div style="display:flex;flex-direction:column">
          <button data-sidebar-destination="builtin:pull-requests">Pull requests</button>
          <button id="sites" data-sidebar-destination="builtin:sites" aria-label="站点"><svg></svg></button>
        </div>
      </nav>`;
    document.querySelector('main').insertAdjacentHTML('afterbegin',
      '<button data-sidebar-destination="builtin:sites">Sites preview</button>');
  });
  await page.addScriptTag({ content: source.consoleSource });
  const entry = page.locator('#beauticode-console');
  const placement = () => entry.evaluate(node => ({
    previous: node.previousElementSibling?.id,
    rail: node.classList.contains('rail'),
    below: node.getBoundingClientRect().top >= node.previousElementSibling?.getBoundingClientRect().bottom,
  }));
  assert.deepEqual(await placement(), { previous: 'sites', rail: true, below: true });

  await page.evaluate(() => {
    const sites = document.querySelector('#sites');
    sites.closest('nav').style.width = '220px';
    sites.textContent = 'Sites';
    window.__beauticodeConsolePlace();
  });
  assert.deepEqual(await placement(), { previous: 'sites', rail: false, below: true });

  await page.evaluate(() => {
    document.querySelector('#sites').hidden = true;
    document.querySelector('#explore').className = 'sidebar-item';
    window.__beauticodeConsolePlace();
  });
  assert.equal((await placement()).previous, 'explore');

  await page.evaluate(() => {
    const replacement = document.querySelector('#sites').cloneNode(true);
    replacement.hidden = false;
    document.querySelector('#sites').replaceWith(replacement);
  });
  await page.waitForFunction(() => document.querySelector('#sites + #beauticode-console'));
  assert.equal(await entry.count(), 1);
});

browserTest('empty sticky thread fade above the composer clears only while wallpaper is active', async t => {
  const { page } = await fixture(t);
  const gradient = selector => page.locator(selector).evaluate(n => getComputedStyle(n).backgroundImage);
  for (const tone of ['light', 'dark', 'light']) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), tone);
    assert.equal(await gradient('#thread-fade'), 'none');
    for (const selector of ['#nonempty-fade', '#unpositioned-fade', '#unrelated-fade']) {
      assert.match(await gradient(selector), /linear-gradient/);
    }
    assert.notEqual(await page.locator('[data-composer-body]').evaluate(n => getComputedStyle(n).backgroundColor), 'rgba(0, 0, 0, 0)');
  }
  await page.evaluate(() => window.__BEAUTICODE_BG__.dispose());
  assert.match(await gradient('#thread-fade'), /linear-gradient/);
});
