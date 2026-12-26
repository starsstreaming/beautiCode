import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import * as core from '../dist/index.js';

for (const family of ['desktop', 'workbuddy']) test(`${family} gallery serializes a failed rollback before the next successful install`, {timeout:15000}, async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'bc-gallery-queue-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  let server, port, downloads = 0, lastPart, rejectFirst, started, reconnectAt;
  const reconnect = () => {
    context.galleryConn = {};
    context.activeConnection = {};
  };
  const firstStarted = new Promise(resolve => { started = resolve; });
  const firstGate = new Promise((_resolve, reject) => { rejectFirst = reject; });
  const skin = { id: 'skin-abcdefgh', sourceSkinId: 'skin-abcdefgh', type: 'video', name: 'fixture', source: 'hnnulwh', status:'approved', sourceVersion: '1' };
  const source = fs.readFileSync(new URL(family === 'desktop' ? '../../../scripts/desktop-cdp-runner.mjs' : '../../../scripts/wb-cdp-runner.mjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const name = family === 'desktop' ? 'startGallery' : 'startGalleryServer';
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf(family === 'desktop' ? '\nasync function applyRuntime' : '\n// ── 完整应用序列', start);
  const installName = family === 'desktop' ? 'installOnlineSkinDesktop' : 'installOnlineSkinWorkBuddy';
  const helperStart = source.indexOf(`function ${installName}(`);
  assert.notEqual(helperStart, -1);
  const helperEnd = source.indexOf('\n}\n', helperStart);
  assert.ok(helperEnd > helperStart);
  const wrapper = source.slice(helperStart,helperEnd+2);
  function video(n) {const b=Buffer.alloc(1024,n);b.writeUInt32BE(24);b.write('ftyp',4);b.write('isom',8);return b;}
  let applies = 0;
  const selected = [];
  async function apply(input, file) {
    selected.push(family === 'desktop' ? file : input.file);
    applies++;
    if (downloads === 1) { started(); await firstGate; }
    if (reconnectAt === 'apply') reconnect();
  }
  const context = vm.createContext({
    URL, Buffer, fs, path, process, galleryServer: null, galleryPort: null, GALLERY_PORT_BASE: 9337,
    galleryToken: 'fixture', GALLERY_TOKEN: 'fixture', dataRoot: root, DATA_DIR: root,
    galleryConn: {}, activeConnection: {}, galleryApplyFn: null, pendingNameDiagnostic: null,
    enqueueGalleryApply: core.createSerialTaskQueue(), skinRegistry: new Map([[skin.id, skin]]), spec: { displayName: 'fixture' }, args: { host: 'cursor' }, log: { warn() {}, info() {} },
    isLoopbackHost: () => true, isAllowedOrigin: () => true, requestToken: req => req.headers['x-beauticode-media-token'],
    deny(res, status, error) { res.writeHead(status).end(JSON.stringify({ ok: false, error })); },
    setFileInput: apply, applyFn: apply, STATE_FILE:path.join(root,'state.json'),
    readPersistState:()=>null, WebSocket:{OPEN:1},
    evaluate:async (_connection,expr) => expr.includes('Cancel') ? {status:'failed-not-committed'} : null,
    core: { ...core,
      // The real runner wrappers call the real disk-lease / journal / rollback installer.
      // Only HTTP media bytes and host UI calls are fixtures.
      installApprovedSkinToStateHost:(options)=>core.installApprovedSkinToStateHost({...options,fetchImpl:async url=>{
        lastPart=String(url).split('/').at(-1);assert.equal(lastPart,'video');
        downloads++;if(reconnectAt==='download')reconnect();
        return new Response(video(downloads),{headers:{'content-type':'video/mp4'}});
      }}),
      async downloadApprovedAsset(_skin, part) {
      lastPart = part;
      downloads++;
      const tempDir = await fsp.mkdtemp(path.join(root, 'download-'));
      const filePath = path.join(tempDir, 'asset.png');
      await fsp.writeFile(filePath, `new-${downloads}`);
      if (reconnectAt === 'download') reconnect();
      return { tempDir, filePath };
    } },
    createServer(handler) {
      server = http.createServer(handler);
      return { once() { return this; }, listen(_port, host, callback) { server.listen(0, host, () => { port = server.address().port; callback(); }); } };
    },
  });
  await vm.runInContext(wrapper + '\n' + source.slice(start, end) + `\n${name}(applyFn)`, context);
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const preview = await fetch(`http://127.0.0.1:${port}/media?id=${skin.id}`, { headers: { 'x-beauticode-media-token': 'fixture' } });
  await preview.arrayBuffer();
  assert.equal(lastPart, 'image', 'video catalog preview must request only its image');
  downloads = 0;
  const file = path.join(root, 'themes', skin.id + '.mp4');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, 'old-good');
  const request = () => fetch(`http://127.0.0.1:${port}/apply`, { method: 'POST', headers: { 'x-beauticode-media-token': 'fixture' }, body: JSON.stringify({ id: skin.id }) }).then(r => r.json());
  const first = request();
  // Fail immediately if the real route returns before dispatch rather than hanging forever.
  await Promise.race([firstStarted,first.then(body=>{throw Error('early /apply response: '+JSON.stringify(body));})]);
  const second = request();
  try {
    await new Promise(r => setTimeout(r, 30));
    assert.equal(downloads, 1, 'second transaction must wait for rollback');
  } finally {
    rejectFirst(new Error('fixture render failed'));
    await Promise.allSettled([first, second]);
  }
  assert.equal((await first).ok, false);
  assert.equal((await second).ok, true);
  if (family === 'desktop') {
    assert.equal((await second).applied, true);
    assert.equal((await second).saveStatus, 'unconfirmed');
    assert.doesNotMatch(source, /选择后自动保存主题/);
    assert.match(source, /未确认保存/);
  }
  assert.equal(fs.existsSync(selected[0]), false, 'failed dispatch cleaned only its own target');
  assert.notEqual(selected[1], file);
  assert.equal(await fsp.readFile(file, 'utf8'), 'old-good');
  assert.deepEqual(await fsp.readFile(selected[1]), video(2));
  assert.equal(lastPart, 'video', 'explicit apply still downloads the video');

  for (reconnectAt of ['download', 'apply']) {
    const result = await request();
    assert.equal(result.ok, false, 'a disconnected window cannot commit to its replacement');
    assert.equal(await fsp.readFile(file, 'utf8'), 'old-good');
    assert.deepEqual(await fsp.readFile(selected[1]), video(2));
    if (reconnectAt === 'apply') {
      // Selection was acknowledged before disconnect. No previous file was
      // moved, so both generations must remain readable without a backup.
      assert.notEqual(selected[2], selected[1]);
      assert.deepEqual(await fsp.readFile(selected[2]), video(4));
      assert.equal(fs.existsSync(path.join(root, 'themes', '.online-install-journal.json')), false);
      assert.equal((await fsp.readdir(path.dirname(file))).some(p => p.includes('.previous-')), false);
    }
  }
  assert.equal(applies, 3, 'a stale download never reached the replacement window');
  reconnectAt = null;
  if (family === 'desktop') context.activeConnection.confirmGallerySave = async target => target === selected[3];
  const final = await request();
  assert.equal(final.ok, true);
  if (family === 'desktop') assert.equal(final.saveStatus, 'saved');
  assert.equal(new Set(selected).size, 4);
  assert.deepEqual(await fsp.readFile(selected[3]), video(5));
  assert.equal(await fsp.readFile(file, 'utf8'), 'old-good');
  assert.ok(!(await fsp.readdir(root)).includes('.online-install.lock'));
});
