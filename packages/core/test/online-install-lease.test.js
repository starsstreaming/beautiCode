import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('independent online installers serialize or reject before mutation; retry preserves both recovery records', {timeout: 10000}, async t => {
  const root=await fsp.mkdtemp(path.join(os.tmpdir(),'bc-two-runners-'));
  t.after(()=>fsp.rm(root,{recursive:true,force:true}));
  const kids=[];
  t.after(()=>{for(const p of kids) if(p.exitCode==null) p.kill()});
  const child = id => {
    const p=fork(fileURLToPath(new URL('./fixtures/online-install-contender.mjs',import.meta.url)),[
      fileURLToPath(new URL('../dist/index.js',import.meta.url)),root,id
    ],{stdio:['ignore','ignore','inherit','ipc']});
    kids.push(p);
    return {p, first:once(p,'message').then(x=>x[0]), exit:once(p,'exit').then(x=>x[0])};
  };
  const ids=['skin-12345678','skin-87654321'];
  const a=child(ids[0]);
  assert.equal(await a.first,'journal temp ready');
  const b=child(ids[1]);
  const bStatus=await b.first;
  a.p.send('continue');
  if(bStatus==='journal temp ready') b.p.send('continue');
  assert.deepEqual(await Promise.all([a.exit,b.exit]), [0,0]);
  const readJournal = async () => JSON.parse(await fsp.readFile(path.join(root,'themes','.online-install-journal.json'),'utf8')).records;
  if(bStatus==='busy') {
    assert.deepEqual((await readJournal()).map(x=>x.requestId),[ids[0]]);
    const retry=child(ids[1]);
    assert.equal(await retry.first,'journal temp ready'); retry.p.send('continue');
    assert.equal(await retry.exit,0);
  }
  assert.deepEqual((await readJournal()).map(x=>x.requestId).sort(),ids);
});

test('unreadable crash lease blocks every install until owner review, not silently stolen', async t => {
  const {installApprovedSkinToStateHost}=await import('../dist/index.js');
  const root=await fsp.mkdtemp(path.join(os.tmpdir(),'bc-stale-lock-'));
  t.after(()=>fsp.rm(root,{recursive:true,force:true}));
  const lock=path.join(root,'.online-install.lock');
  await fsp.writeFile(lock,'incomplete lease');
  await fsp.utimes(lock,new Date(0),new Date(0));
  let fetched=false;
  await assert.rejects(installApprovedSkinToStateHost({dataDir:root,skinId:'skin-12345678',apply:async()=>{},
    fetchImpl:async()=>{fetched=true; throw Error('offline fixture')}}), /Another online install/);
  assert.equal(fetched,false);
  assert.equal(await fsp.readFile(lock,'utf8'),'incomplete lease');
});

test('legacy gallery POST handlers dispatch exactly once through the shared installer and preserve the captured session', async () => {
  const core = await import('../dist/index.js');
  const {EventEmitter} = await import('node:events');
  const id='skin-12345678';
  for(const kind of ['wb','desktop']){
    const wb=kind==='wb', name=wb?'wb-cdp-runner.mjs':'desktop-cdp-runner.mjs';
    const src=await fsp.readFile(new URL('../../../scripts/'+name,import.meta.url),'utf8');
    const start=src.indexOf(wb?"if (u.pathname === '/apply') {":"if (url.pathname === '/apply' && request.method === 'POST') {");
    const end=src.indexOf(wb?"    deny(res, 404, 'not found');":"    response.writeHead(404).end();",start);
    assert.ok(start>=0 && end>start);
    const dispatch=src.slice(start,end);
    const conn={ws:{readyState:1}}, apply=async()=>{}, registry=new Map([[id,{id,name:'test'}]]);
    for(const expectedSuccess of [true,false]){
      const req=new EventEmitter(), res=new EventEmitter(), calls=[];
      const finished=Promise.withResolvers();
      Object.assign(req,{method:'POST'});
      Object.assign(res,{statusCode:200,writeHead(s){this.statusCode=s;return this},end(body){finished.resolve(JSON.parse(body))}});
      const installer=async(got,args)=>{calls.push({got,args});return expectedSuccess?
        {ok:true,message:'ok'}:{ok:false,error:'already busy'}};
      const env={core, WebSocket:{OPEN:1},req,res,request:req,response:res,
        u:{pathname:'/apply'},url:{pathname:'/apply'},galleryConn:conn,
        galleryApplyFn:apply,activeConnection:conn,skinRegistry:registry,
        spec:{displayName:'fixture'},requestToken:()=> 'fixture',GALLERY_TOKEN:'fixture',
        deny:(r,s,e)=>r.writeHead(s).end(JSON.stringify({ok:false,error:e})),
        installOnlineSkinDesktop:installer,installOnlineSkinWorkBuddy:installer};
      new Function(...Object.keys(env), dispatch)(...Object.values(env));
      req.emit('data',Buffer.from(JSON.stringify({id}))); req.emit('end');
      const body=await finished.promise;
      assert.equal(calls.length,1);
      assert.equal(calls[0].got,id);
      assert.equal(calls[0].args.connection,conn);
      assert.ok(calls[0].args.signal instanceof AbortSignal);
      if (wb) {
        assert.equal(calls[0].args.signal.aborted, false);
        res.emit('close');
        assert.equal(calls[0].args.signal.aborted, true);
      }
      if(wb) {assert.equal(calls[0].args.applyFn,apply); if(expectedSuccess) assert.equal(body.name,'test');}
      assert.equal(body.ok, expectedSuccess);
      assert.equal(res.statusCode, expectedSuccess?200:409);
    }
  }
});
