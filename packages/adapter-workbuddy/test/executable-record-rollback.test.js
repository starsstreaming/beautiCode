import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const setup = fileURLToPath(new URL('../../../scripts/wb-setup.mjs', import.meta.url));

test('failed WorkBuddy CLI staging preserves existing custom executable record', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-record-reinstall-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const local = path.join(root, 'local'), roaming = path.join(root, 'roaming');
  const file = path.join(local, 'beauticode', 'hosts', 'workbuddy', 'executable.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = JSON.stringify({schema:'beauticode.host-executable/v1',host:'workbuddy',path:'D:\\Custom\\WorkBuddy.exe'})+'\n';
  fs.writeFileSync(file, old);
  // An inaccessible runtime location forces a genuine staging failure.
  const runtime = path.join(local, 'beautiCode', 'runtime');
  fs.mkdirSync(path.dirname(runtime), { recursive: true });
  fs.writeFileSync(runtime, 'not a directory');
  const preloader = path.join(root, 'mock-win.mjs');
  fs.writeFileSync(preloader, `
    import cp from 'node:child_process';
    import {syncBuiltinESMExports} from 'node:module';
    Object.defineProperty(process, 'platform', {value:'win32'});
    cp.spawnSync = (command,args) => {
      if (command === 'powershell.exe' && args.join(' ').includes('DisplayName,InstallLocation,DisplayIcon')) {
        return {status:0,stdout:'[]'};
      }
      throw new Error('unexpected external command: '+command);
    };
    cp.spawn = cp.execSync = cp.execFile = () => { throw new Error('external process forbidden in fixture'); };
    syncBuiltinESMExports();
  `);
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preloader).href, setup, 'install', '--port', '9335'], {
    cwd: root, encoding:'utf8', timeout:10000, windowsHide:true,
    env:{...process.env, HOME:root, USERPROFILE:root, LOCALAPPDATA:local, APPDATA:roaming,
      BEAUTICODE_PACKAGED_RUNTIME:'1'},
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /ENOTDIR|EEXIST/);
  assert.equal(fs.existsSync(file) ? fs.readFileSync(file,'utf8') : null, old);
});

import { installWorkBuddy } from '../../../scripts/wb-setup.mjs';

const encode = executable => executable === null ? null :
  JSON.stringify({schema:'beauticode.host-executable/v1',host:'workbuddy',path:executable})+'\n';
const read = file => fs.existsSync(file) ? fs.readFileSync(file,'utf8') : null;

test('WorkBuddy installation rollback restores old path, absence, and preserves concurrent edits', async t => {
  for (const [name, priorPath, nextPath, externalPath, preflightEdit] of [
    ['registry returns no path', 'D:\\old\\WorkBuddy.exe', null, null, false],
    ['formerly absent', null, 'E:\\new\\WorkBuddy.exe', null, false],
    ['replacement', 'D:\\old\\WorkBuddy.exe', 'E:\\new\\WorkBuddy.exe', null, false],
    ['external update during install', 'D:\\old\\WorkBuddy.exe', 'E:\\new\\WorkBuddy.exe', 'F:\\other\\WorkBuddy.exe', false],
    ['external update before publication', 'D:\\old\\WorkBuddy.exe', 'E:\\new\\WorkBuddy.exe', 'F:\\other\\WorkBuddy.exe', true],
  ]) {
    await t.test(name, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-record-cas-'));
      t.after(() => fs.rmSync(root, {recursive:true,force:true}));
      const record = path.join(root,'executable.json');
      const portFile = path.join(root,'port.json');
      const runtime = {pointerPath:path.join(root,'current.json'),launcher:path.join(root,'launcher.ps1'),version:'new'};
      if (priorPath) fs.writeFileSync(record,encode(priorPath));
      const before = read(record);
      let wiring = false;
      let activated = false;
      let started = false;
      let discarded = false;
      const externalRecord = encode(externalPath);
      await assert.rejects(installWorkBuddy({
        platform:'win32', runtime, portFile, portText:'{"port":9335}\n',
        expectedLauncher:'new launcher',
        executableRecord:{file:record,resolve:()=> {
          if (preflightEdit) fs.writeFileSync(record,externalRecord);
          return nextPath;
        }},
        install:()=> {
          wiring = true;
          assert.equal(read(record), encode(nextPath), 'publish selected record before using new installation');
          if (externalPath) fs.writeFileSync(record,externalRecord);
          return {rollback(){wiring=false;}};
        },
        activate:()=> {
          activated=true;
          fs.writeFileSync(runtime.pointerPath,'{"version":"new"}');
          fs.writeFileSync(runtime.launcher,'new launcher');
        },
        // No real OS registry, process termination or startup is used.
        stopManagedDaemon:()=>{throw new Error('fixture stop failure');},
        startDaemon:()=>{started=true;},
        broadcastEnvironment:()=>{},
        discard:()=>{discarded=true;},
      }), externalPath ? /自动恢复未完成/ : /fixture stop failure/);
      assert.equal(read(record),externalPath ? externalRecord : before);
      assert.equal(wiring,false);
      assert.equal(started,false);
      assert.equal(read(portFile),null);
      assert.equal(read(runtime.pointerPath),null);
      assert.equal(read(runtime.launcher),null);
      assert.equal(activated,!preflightEdit);
      assert.equal(discarded,!externalPath);
    });
  }
});
