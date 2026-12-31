import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

for (const host of ['desktop','wb']) {
  test(host + ': a repaired library cannot be overwritten by a page that rejected its previous version', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'bc-repaired-'));
    t.after(() => fs.rmSync(root,{recursive:true,force:true}));
    const file = path.join(root,'state.json');
    const src = fs.readFileSync(new URL('../../../scripts/' + (host === 'wb' ? 'wb-presentation.mjs' : 'desktop-cdp-runner.mjs'), import.meta.url),'utf8');
    const code = src.slice(src.indexOf('function parsePersistState('),src.indexOf(host === 'wb' ? 'function startWatcher(' : 'function openWs('));
    const {read,write} = vm.runInNewContext(code + '\n({read:readPersistState, write:writePersistState})',{fs,crypto,Buffer,args:{host:'cursor'}});
    const page = {};
    const theme = {id:'a',name:'saved',path:'a.png',type:'image'};
    fs.writeFileSync(file,JSON.stringify({themes:[theme,{...theme,id:'b',path:null}]}));
    assert.throws(() => read(file));
    const repaired = JSON.stringify({themes:[theme,{...theme,id:'b',path:'b.png'}]});
    fs.writeFileSync(file,repaired);
    assert.throws(() => write(file,JSON.stringify({themes:[],dim:38}),page), {code:'BEAUTICODE_STATE_PRESERVED'});
    assert.equal(fs.readFileSync(file,'utf8'),repaired);

    page.acceptedPersistState = JSON.stringify(read(file));
    const changed = JSON.stringify({...JSON.parse(repaired), dim:38});
    write(file,changed,page);
    assert.equal(fs.readFileSync(file,'utf8'),changed);
    assert.equal(page.acceptedPersistState,changed);
    fs.writeFileSync(file,repaired);
    assert.throws(() => write(file,changed,page), {code:'BEAUTICODE_STATE_PRESERVED'});
    assert.equal(fs.readFileSync(file,'utf8'),repaired);
    assert.match(src,host === 'wb' ? /writePersistState\(STATE_FILE, v\.persist, c\)/ : /writePersistState\(stateFile, snapshot\.raw, connection\)/);
  });
}

test("Desktop drops the stale sample until the repaired version is accepted, then confirms a saved gallery entry", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'bc-flush-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const stateFile = path.join(root,'state.json');
  const src = fs.readFileSync(new URL('../../../scripts/desktop-cdp-runner.mjs', import.meta.url),'utf8').replaceAll('\r\n','\n');
  const io = src.slice(src.indexOf('function parsePersistState('),src.indexOf('function openWs('));
  const flush = src.slice(src.indexOf('    async function flushState()'), src.indexOf('    async function flushBackgroundSwitches('));
  const connection = {};
  const theme = {id:'kept',name:'old',type:'image',path:'a.png'};
  const repaired = {themes:[theme]};
  let receipt = false;
  let snapshot = {dirty:1,raw:JSON.stringify({themes:[],dim:40})};
  const run = vm.runInNewContext(io + '\nlet lastDirty = 0, failedSaveDirty = null;\n' + flush + '\nflushState',
    {fs, crypto, Buffer, stateFile, connection, activeConnection: connection, args:{host:'cursor'},
      evaluate: async (_c, code) => code.includes('__bcDesktopPersistGet') ? snapshot : receipt});
  fs.writeFileSync(stateFile,JSON.stringify(repaired));
  await assert.rejects(run(), {code:'BEAUTICODE_STATE_PRESERVED'});
  receipt = true;
  await run();
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)),repaired);
  assert.equal(await connection.confirmGallerySave('a.png'),false);
  snapshot = {dirty:2,raw:JSON.stringify({...repaired,activeThemeId:'kept',wallpaper:'a.png'})};
  assert.equal(await connection.confirmGallerySave('a.png'),true);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile)).themes,[theme]);
});
