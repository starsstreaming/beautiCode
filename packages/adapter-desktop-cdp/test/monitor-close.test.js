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
  assert.deepEqual(errors,[]);
  assert.deepEqual(seen,['monitor.close']);
});

test('launcher aliases keep the validated profile on the resolved executable', async () => {
  const {originalDesktopArguments, buildDesktopLaunchCommand} = await import('../dist/launch.js');
  for (const [argv0, exe] of [['/usr/bin/cursor','/opt/cursor/cursor'], ['Cursor.exe','C:/Apps/Cursor.exe']]) {
    const flags = originalDesktopArguments(argv0 + ' --profile-directory "Profile 2"', exe);
    const command = buildDesktopLaunchCommand(exe, 9341, flags);
    assert.equal(command.file, exe);
    assert.equal(command.args[0], '--profile-directory=Profile 2');
  }
});

function repairHarness() {
  const row = {pid:45, name:'cursor', executablePath:'/opt/cursor/cursor', port:null,
    commandLine:'/usr/bin/cursor --user-data-dir=/tmp/Team"One"', createdAtMs:999,
    argv:['/usr/bin/cursor','--user-data-dir=/tmp/Team"One"']};
  const spec = {displayName:'Cursor',processName:'cursor',defaultPort:9341,executableCandidates:[row.executablePath]};
  let time=1000, calls=0;
  const actions=[];
  const ops={
    now:()=>time, exists:()=>true, pickPort:async()=>9341, sleep:async ms=>{time+=ms;},
    listProcesses:async()=>++calls === 1 ? [row] : [],
    terminate:async()=>{actions.push('stop');return true;}, forceTerminate:async()=>{throw Error('unexpected force')},
    launch:async(file,port,args)=>{actions.push(['launch',file,port,args]);},
    restore:async(file,args)=>{actions.push(['restore',file,args]);},
    executableIdentity:()=> 'original',
    waitForCdp:async()=>null,
  };
  return {ops, actions, row, spec, advance:ms=>{time+=ms;}};
}

for (const mode of ['once','persistent','changed','late','closed','new-owner']) {
  test('repair rechecks stop and launch boundaries: '+mode, async()=>{
    const {ops,row,spec,actions,advance}=repairHarness();
    let scans=0;
    const warnings=[];
    const controller=new AbortController();
    ops.signal=controller.signal;
    ops.listProcesses=async()=>{
      if(++scans===1)return [row];
      if(mode==='persistent'||(scans===2 && ['once','new-owner'].includes(mode)))throw Error('unavailable');
      return mode==='new-owner'?[{...row,pid:77,port:9341}]:[];
    };
    if(mode==='changed')ops.executableIdentity=()=>actions.length?'changed':'original';
    if(mode==='late')advance(9949);
    ops.pickPort=async()=>{if(mode==='closed')controller.abort();advance(100);return 9341;};
    const result=await api.repairDesktopProcess(spec,row,{info(){},warn:m=>warnings.push(m)},ops);
    if(mode==='late'||mode==='closed'){
      assert.equal(result,'deferred');
      assert.deepEqual(actions,[]);
    }else if(mode==='once'){
      assert.equal(result,'launched');
      assert.deepEqual(actions,['stop',['launch',row.executablePath,9341,row.argv.slice(1)]]);
    }else{
      assert.equal(result,'failed');
      assert.deepEqual(actions,['stop']);
      assert.ok(warnings.length>=2);
      if(mode==='persistent')assert.equal(scans,4);
    }
  });
}

for (const different of [true, false]) {
  test('a fresh PID may continue only the original installation, different=' + different, async () => {
    const { ops, row, spec, actions } = repairHarness();
    const second = '/opt/other/cursor';
    spec.executableCandidates.push(second);
    const replacement = { ...row, pid: 76, createdAtMs: 1000,
      executablePath: different ? second : row.executablePath };
    let snapshot = 0;
    ops.listProcesses = async () => [[row], [replacement], []][snapshot++] ?? [];
    ops.terminate = async p => { actions.push(p.pid); return true; };
    const result = await api.repairDesktopProcess(spec, row, undefined, ops);
    assert.equal(result, different ? 'failed' : 'launched');
    assert.deepEqual(actions, different ? [row.pid] :
      [row.pid, replacement.pid, ['launch', row.executablePath, 9341, row.argv.slice(1)]]);
  });
}

for (const mode of ['image replaced', 'exited independently']) {
  test('an unconfirmed close does not authorize another repair action: ' + mode, async () => {
    const { ops, row, spec, actions } = repairHarness();
    let attempted = false;
    ops.listProcesses = async () => attempted && mode === 'exited independently' ? [] : [row];
    ops.executableIdentity = () => attempted && mode === 'image replaced' ? 'replacement' : 'original';
    ops.terminate = async () => { actions.push('close'); attempted = true; return false; };
    ops.forceTerminate = async () => { actions.push('force'); return false; };
    assert.equal(await api.repairDesktopProcess(spec, row, undefined, ops), 'deferred');
    assert.deepEqual(actions, ['close']);
  });
}

test('Linux repair uses actual argv for profile identity and relaunch',async()=>{
  const {ops,actions,row,spec}=repairHarness();
  assert.equal(await api.repairDesktopProcess(spec,row,undefined,ops),'launched');
  assert.deepEqual(actions.at(-1),['launch',row.executablePath,9341,row.argv.slice(1)]);
  const quoted=api.extractDesktopProfileIdentity(row.commandLine,row.executablePath,false,row.argv);
  assert.equal(quoted.userDataDir,'/tmp/Team"One"');
});

test('budget expiry after termination restores the same binary once without CDP, only if idle', async()=>{
  for(const mode of ['expired-stop','expired-force','expired-delay','still-running','unreadable','changed-image','no-stop','slow-recheck']){
    const {ops,row,spec,actions,advance}=repairHarness();
    let scans=0;
    ops.listProcesses=async()=>{
      if(++scans===1 || (mode==='expired-force' && scans<13)) return [row];
      if(mode==='still-running') return [{...row,pid:110}];
      if(mode==='unreadable') throw Error('snapshot unavailable');
      if(mode==='slow-recheck') advance(60_000);
      return [];
    };
    ops.terminate=async()=>{if(mode!=='expired-force' && mode!=='expired-delay') advance(10500);return mode!=='no-stop';};
    ops.forceTerminate=async()=>{advance(10500);return true;};
    if(mode==='expired-delay'){
      spec.restartDelayMs=200;
      let first=true;
      ops.sleep=async ms=>{advance(ms);if(ms===200 && first){first=false;advance(10000);}};
    }
    if(mode==='changed-image')ops.executableIdentity=()=>scans===1?'original':'different';
    assert.equal(await api.repairDesktopProcess(spec,row,undefined,ops),'failed',mode);
    const expected=mode.startsWith('expired')?[['restore',row.executablePath,row.argv.slice(1)]]:[];
    assert.deepEqual(actions,expected,mode);
  }
});

test('compensating launch never carries old debugging flags or creates a new port',async()=>{
  const {buildDesktopLaunchCommand}=await import('../dist/launch.js');
  const cmd=buildDesktopLaunchCommand('/opt/cursor/cursor',null,[
    '--user-data-dir=/tmp/Team"One"', '--remote-debugging-port=9335',
    '--remote-debugging-address', '127.0.0.1', '--profile-directory', 'Profile 2',
  ]);
  assert.deepEqual(cmd.args,['--user-data-dir=/tmp/Team"One"','--profile-directory=Profile 2']);
});

test("the Linux snapshot producer carries literal quotes all the way to the launch arguments", async t => {
  const {default: fs} = await import("node:fs");
  const {default: path} = await import("node:path");
  const {listLinuxDesktopProcesses, buildDesktopLaunchCommand} = await import("../dist/launch.js");
  const {row, spec, ops, actions} = repairHarness();
  const image = "/opt/cursor/cursor";
  spec.linux = {executableCandidates: [image]};
  const pidDir = path.join("/proc", String(row.pid));
  const read = fs.readFileSync, list = fs.readdirSync, link = fs.readlinkSync;
  t.mock.method(fs, "readdirSync", (p, ...rest) => p === "/proc" ? [String(row.pid)] : list(p, ...rest));
  t.mock.method(fs, "readFileSync", (p, ...rest) => {
    if (p === path.join(pidDir, "cmdline")) return row.argv.join("\0") + "\0";
    if (p === path.join(pidDir, "stat")) return "45 (cursor) " + ["S", "1", ...Array(17).fill("0"), "100"].join(" ");
    if (p === path.join("/proc", "stat")) return "btime 1000\n";
    return read(p, ...rest);
  });
  t.mock.method(fs, "readlinkSync", (p, ...rest) => p === path.join(pidDir, "exe") ? image : link(p, ...rest));
  const [snapshot] = listLinuxDesktopProcesses(spec, true);
  assert.deepEqual(snapshot.argv, row.argv);
  let clock = snapshot.createdAtMs + 1;
  let first = true;
  ops.now = () => clock;
  ops.sleep = async ms => { clock += ms; };
  ops.listProcesses = async () => { if (!first) return []; first = false; return [snapshot]; };
  assert.equal(await api.repairDesktopProcess(spec, snapshot, undefined, ops), "launched");
  const [, file, port, args] = actions.at(-1);
  assert.equal(buildDesktopLaunchCommand(file, port, args).args[0], '--user-data-dir=/tmp/Team"One"');
});

for (const delayed of [false, true]) {
  for (const priorSuccess of [false, true]) {
    test('failed stop defers replacement, delayed=' + delayed + ', prior stop=' + priorSuccess, async () => {
      const { ops, row, spec, actions } = repairHarness();
      spec.restartDelayMs = 300;
      const next = { ...row, pid: 76, createdAtMs: 1000 };
      const last = { ...row, pid: 77, createdAtMs: 1001 };
      const snapshots = [[row], ...(priorSuccess ? [[next]] : []), ...(delayed ? [[], []] : []), [last]];
      ops.listProcesses = async () => snapshots.shift() ?? [];
      ops.terminate = async p => { actions.push(p.pid); return priorSuccess && p.pid === row.pid; };
      assert.equal(await api.repairDesktopProcess(spec, row, undefined, ops), 'deferred');
      assert.deepEqual(actions, priorSuccess ? [row.pid, next.pid] : [row.pid]);
    });
  }
}
