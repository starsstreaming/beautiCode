import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildDesktopBackgroundInjection, buildDesktopBackgroundCleanup } from '../dist/index.js';
import { CURSOR_CDP_SPEC } from '../../adapter-cursor/dist/spec.js';
import { BACKDROP_SELECTORS, buildContractCss } from '../../adapter-workbuddy/dist/contract.js';
import { BACKGROUND_BAR_INJECTION } from '../../adapter-workbuddy/dist/background-bar.js';
const browserTest=process.env.BEAUTICODE_PLAYWRIGHT_MODULE?test:test.skip;
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
async function fixture(t,label='Customize') {
  const {chromium}=await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE);
  const browser=await chromium.launch({channel:'msedge',headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent(`<button data-action-id="marketplace" data-sidebar-primary-action><span class="ui-sidebar-menu-button-label">${label}</span></button>`);
  assert.equal(await page.evaluate(buildDesktopBackgroundInjection(CURSOR_CDP_SPEC)),'ok');
  await page.evaluate(()=>{
    const create=URL.createObjectURL.bind(URL),revoke=URL.revokeObjectURL.bind(URL);
    window.liveUrls=new Set();window.urlNames={};
    URL.createObjectURL=file=>{const url=create(file);liveUrls.add(url);urlNames[url]=file.name;return url};
    URL.revokeObjectURL=url=>{liveUrls.delete(url);revoke(url)};
    const add=HTMLImageElement.prototype.addEventListener;
    HTMLImageElement.prototype.addEventListener=function(type,fn,options){
      if(type==='load'){const el=this;return add.call(this,type,function(e){if(urlNames[el.src]==='slow.png')setTimeout(()=>fn.call(el,e),160);else fn.call(el,e)},options)}
      return add.call(this,type,fn,options);
    };
  });
  return page;
}
async function workBuddyFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-workbuddy-wallpaper-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const html = path.join(dir, 'index.html');
  await fs.writeFile(html, '<main class="teams-container"><div class="cr-tool-diff"></div><div class="conversation-list"><div class="conversation-list-tabs"></div></div></main>');
  await fs.writeFile(path.join(dir, 'skin.png'), png);
  await fs.writeFile(path.join(dir, 'wallpaper.png'), png);
  const { chromium } = await import(process.env.BEAUTICODE_PLAYWRIGHT_MODULE);
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(html).href);
  await page.addStyleTag({ content: buildContractCss({ theme: 'light' }) });
  await page.addStyleTag({ content: `
    :root .teams-container, body .teams-container {
      background-image: url("skin.png") !important;
      background-size: cover !important;
    }
    .cr-tool-diff { background-image: linear-gradient(red, blue) !important; }
  ` });
  const injection = BACKGROUND_BAR_INJECTION
    .replaceAll('__BC_GALLERY_PORT__', '9337')
    .replaceAll('__BC_GALLERY_TOKEN__', '""')
    .replaceAll('__BC_CENTER_URL__', '""');
  assert.equal(await page.evaluate(injection), 'ok');
  const shell = page.locator('.teams-container');
  const skinImage = () => shell.evaluate(node => getComputedStyle(node).backgroundImage);
  const stage = page.locator('#beauticode-bg-stage');
  return { dir, page, shell, skinImage, stage, injection };
}
export { browserTest, fixture, png, workBuddyFixture };
