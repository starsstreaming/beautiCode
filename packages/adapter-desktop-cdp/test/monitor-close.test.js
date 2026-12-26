import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
const file=new URL('../dist/startup-repair.js', import.meta.url);
const api=await import(file);
const raw=await readFile(file,'utf8');
const src=raw.slice(raw.indexOf('export function startDesktopStartupRepairMonitor'),raw.indexOf('function startLinuxDesktopStartupRepairMonitor(')).replaceAll('export function ','function ');
test('late initial snapshot is discarded by actual monitor.close()',async ()=>{
  const seen=[],queries=[],errors=[];
  const pending=Promise.withResolvers();
  const monitor=new EventEmitter();
  monitor.kill=()=>{seen.push('monitor.close')};
  const run=vm.runInNewContext(src+'\nstartDesktopStartupRepairMonitor',{
    ...api,AbortController,process:{platform:'win32',pid:1},Date,
    spawn:()=>monitor,buildWindowsDesktopProcessStartScript:()=>'',readline:{createInterface:()=>new EventEmitter()},
    listDesktopProcesses:()=>{queries.push(1);return pending.promise},
    repairDesktopProcess:async(spec,row)=>{seen.push('repair '+row.pid);return 'verified'},
  });
  const ctrl=run({displayName:'Cursor'}, {warn:x=>errors.push(x)});
  assert.equal(queries.length,1);
  ctrl.close();
  pending.resolve([{pid:42, name:'Cursor.exe', executablePath:'C:\\Apps\\Cursor\\Cursor.exe',commandLine:'"C:\\Apps\\Cursor\\Cursor.exe"',port:null,createdAtMs:Date.now()-100}]);
  await new Promise(setImmediate);
  console.log({seen,errors});
  assert.deepEqual(errors,[]);
  assert.deepEqual(seen,['monitor.close']);
});
