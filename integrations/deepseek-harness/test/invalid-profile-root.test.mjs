import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';

for (const remove of [false,true]) {
  test("reports changed web wiring if desktop write fails, remove="+remove,async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"bc-profile-partial-"));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const args=["--profile","all","--dsh-home",root,"--plugin-home",path.join(root,"plugin")];
    const desktop=path.join(root,"profiles","desktop","package.json");
    for(const name of ["web","desktop"]){
      const dir=path.join(root,"profiles",name);
      await fs.mkdir(dir,{recursive:true});
      await fs.writeFile(path.join(dir,"package.json"),'{"dependencies":{}}');
    }
    if(remove) await runCli(args);
    const write=fs.writeFile.bind(fs);
    t.mock.method(fs,"writeFile",async(file,...rest)=>{
      if(file===desktop)throw new Error("desktop busy");
      return write(file,...rest);
    });
    await assert.rejects(runCli(remove?["--remove",...args]:args),/desktop busy.*操作未完成.*web package.json/);
  });
}

test("concurrent DSH CLI installs cannot both enter the directory handoff",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"bc-installer-race-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const args=["--dsh-home",root,"--plugin-home",path.join(root,"plugin")];
  const copy=fs.cp.bind(fs);
  let calls=0;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  t.mock.method(fs,"cp",async(...args)=>{
    calls++;
    entered.resolve();
    if(calls===1)await release.promise;
    return copy(...args);
  });
  const first=runCli(args);
  await Promise.race([entered.promise,first]);
  try {await assert.rejects(runCli(args),/Another DSH install/);}
  finally {release.resolve();await first;}
  assert.equal(calls,1);
});

test('invalid desktop manifest root fails before changing the valid web profile or installing files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-profile-shape-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'dsh'), dest = path.join(root, 'plugin');
  const web = path.join(home, 'profiles', 'web'), desktop = path.join(home, 'profiles', 'desktop');
  const webManifest = '{"name":"working-profile","dependencies":{}}\n';
  for (const dir of [web, desktop]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(web, 'package.json'), webManifest);
  for (const value of ['[]', '42', '"profile"', 'null']) {
    await fs.writeFile(path.join(desktop, 'package.json'), value);
    for (const action of [[], ['--remove']]) {
      await assert.rejects(runCli([...action, '--profile', 'all', '--dsh-home', home, '--plugin-home', dest]), /DSH package\.json/);
      assert.equal(await fs.readFile(path.join(web, 'package.json'), 'utf8'), webManifest);
      assert.equal(await fs.readFile(path.join(desktop, 'package.json'), 'utf8'), value);
      assert.deepEqual(await fs.readdir(web), ['package.json']);
      await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
    }
  }
});
