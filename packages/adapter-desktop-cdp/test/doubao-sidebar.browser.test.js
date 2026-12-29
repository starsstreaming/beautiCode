import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as desktop from '../dist/index.js';

const browserTest = process.env.BEAUTICODE_PLAYWRIGHT_MODULE ? test : test.skip;
test('the shared anchor payload keeps LF bytes on a Windows checkout', () => {
  assert.doesNotMatch(fs.readFileSync(new URL('../dist/anchor.js', import.meta.url), 'utf8'), /\r/);
});

browserTest('Doubao empty-account sidebar uses the native footer without grabbing other settings buttons', async t => {
  const { DOUBAO_CDP_SPEC: spec, buildDoubaoBackgroundInjection, buildDoubaoBackgroundCleanup } =
    await import('../../adapter-doubao/dist/index.js');
  const { chromium } = await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ channel: process.env.BEAUTICODE_BROWSER_CHANNEL || 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const footer = '<button type="button" data-testid="sidebar_footer_setting_entry" aria-label="设置"><svg></svg></button>';
  const shell = '<div id="chat-route-layout"><nav data-testid="flow_chat_sidebar">' +
    '<div data-testid="sidebar-skills"></div><div data-testid="sidebar_bottom"><div>' + footer + '</div></div></nav></div>';
  const inject = buildDoubaoBackgroundInjection();
  const remove = buildDoubaoBackgroundCleanup();
  const entry = page.locator('#beauticode-doubao-background-entry');
  const panel = page.locator('#beauticode-doubao-background-panel');
  for (const markup of [footer, shell.replace('sidebar_bottom', 'conversation_header'),
    shell.replace('aria-label', 'hidden aria-label'), shell.replace('设置', '删除'),
    shell.replace('aria-label', 'disabled aria-label'), shell.replace('aria-label', 'aria-disabled="true" aria-label'),
    shell.replace('aria-label', 'style="width:0;border:0;padding:0" aria-label'),
    shell.replace('sidebar_bottom"', 'sidebar_bottom" inert'),
    shell.replace('sidebar_bottom"', 'sidebar_bottom" aria-hidden="true"'),
    shell.replace('sidebar_bottom"', 'sidebar_bottom" style="opacity:0"'),
    shell.replace(footer, footer + footer)]) {
    await page.setContent(markup);
    assert.equal(await page.evaluate(inject), 'no-anchor', markup);
    assert.equal(await entry.count(), 0);
  }
  await page.setContent(shell);
  assert.equal(await page.evaluate(inject), 'ok');
  assert.equal(await page.evaluate(inject), 'already-installed');
  assert.equal(await entry.count(), 1);
  assert.equal(await entry.getAttribute('aria-label'), spec.strings.entry);
  assert.equal(await entry.getAttribute('type'), 'button');
  assert.deepEqual(await entry.evaluate(el => [el.offsetWidth, el.offsetHeight]), [32, 32]);
  assert.equal(await entry.getAttribute('data-testid'), null);
  assert.equal(await entry.evaluate(el => el.nextElementSibling.dataset.testid), 'sidebar_footer_setting_entry');
  await entry.press('Enter');
  assert.equal(await panel.isVisible(), true);
  await entry.press('Space');
  assert.equal(await panel.isVisible(), false);
  await entry.click();
  assert.equal(await panel.isVisible(), true);
  const probe = desktop.buildDesktopAnchorExpression(spec);
  assert.equal(await page.evaluate('(' + probe + ').matches'), true);
  await page.evaluate(remove);
  assert.equal(await entry.count(), 0);
  assert.equal(await page.getByRole('button', { name: '设置' }).count(), 1);
  await page.setContent(shell.replace(footer, footer.replace('设置', 'Settings') + footer.replace('aria-label', 'hidden aria-label')));
  assert.equal(await page.evaluate(inject), 'ok');
  assert.equal(await entry.count(), 1);
  await page.evaluate(remove);
  const more = '<div data-testid="skill-page-item-more"><div><span class="font-medium">更多</span></div></div>';
  await page.setContent(shell + more);
  assert.equal(await page.evaluate(inject), 'ok');
  assert.equal(await entry.evaluate(el => el.previousElementSibling.dataset.testid), 'skill-page-item-more');
  await page.evaluate(remove);
  await page.setContent(shell + more.replace('更多', '删除'));
  assert.equal(await page.evaluate(inject), 'anchor-text-mismatch');
  assert.equal(await page.evaluate('(' + probe + ').matches'), false);
});
