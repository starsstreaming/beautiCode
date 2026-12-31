import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createControlCenterBackend } from "../../core/dist/index.js";

const desktopSrcDir = fileURLToPath(new URL("../src",import.meta.url));
async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"bc-repair-reservation-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
  return root;
}
const request = host => ({action:"repair",payload:host==="all"
  ? {action:"install-all"} : {action:"install-host",host}});
function make(root,host,spawnDetached) {
  return createControlCenterBackend({host, desktopSrcDir, repairRoot:root,
    dataRoot:path.join(root,host), spawnDetached});
}
function success() {
  const child = new EventEmitter();
  child.unref=()=>{};
  queueMicrotask(()=>child.emit("spawn"));
  return child;
}
for (const [first,second] of [["cursor","cursor"],["cursor","all"],["all","cursor"]]) {
  test("two windows reserve once: "+first+" vs "+second, async t=>{
    const root=await setup(t);
    const calls=[];
    const spawn=(_,args)=>{calls.push(args[2]);return success();};
    const a=make(root,first==="all"?"codex":"cursor",spawn);
    const b=make(root,second==="all"?"workbuddy":"cursor",spawn);
    const results=await Promise.all([a.handle(request(first)),b.handle(request(second))]);
    assert.equal(results.filter(r=>r.ok).length,1);
    assert.equal(calls.length,1);
    const winner=results[0].ok?a:b;
    const before=await winner.handle({action:"repair-status"});
    assert.equal(before.receipt.target,calls[0]);
    assert.equal((await b.handle(request(second))).ok,false);
    assert.deepEqual(await winner.handle({action:"repair-status"}),before);
    assert.equal(calls.length,1);
  });
}
test("a still-running worker outlives the receipt timeout",async t=>{
  const root=await setup(t);
  const {acquireFileLock}=await import("../../core/dist/file-lock.js");
  const lease=await acquireFileLock(path.join(root,"worker.lock"));
  const receipt=path.join(root,".control-repair-cursor.jsonl");
  const start=JSON.stringify({at:Date.now()-700000,target:"cursor"})+"\n";
  await fs.writeFile(receipt,start);
  let calls=0;
  const backend=make(root,"cursor",()=>{calls++;return success();});
  try {
    assert.equal((await backend.handle(request("all"))).ok,false);
    assert.equal(await fs.readFile(receipt,"utf8"),start);
    assert.equal(calls,0);
  } finally {await lease.release();}
  assert.equal((await backend.handle(request("cursor"))).ok,true);
  assert.equal(calls,1);
});

test("a reservation without a receipt cannot trigger a misleading diagnosis refresh",async t=>{
  const root=await setup(t);
  const {acquireFileLock}=await import("../../core/dist/file-lock.js");
  const lease=await acquireFileLock(path.join(root,"install.lock"));
  try {
    const response=await make(root,"cursor",()=>assert.fail("unexpected launch")).handle(request("cursor"));
    assert.equal(response.ok,false);
    assert.equal(response.reconnecting,undefined);
    assert.match(response.error,/仍在执行/);
  } finally {await lease.release();}
});

test("spawn failure releases reservation for retry",async t=>{
  const root=await setup(t);
  let calls=0;
  const backend=make(root,"cursor",()=>{if(++calls===1)throw Error("offline"); return success();});
  assert.equal((await backend.handle(request("cursor"))).ok,false);
  assert.equal((await backend.handle({action:"repair-status"})).receipt.state,"failed");
  assert.equal((await backend.handle(request("cursor"))).ok,true);
  assert.equal(calls,2);
});

test("separate Node processes share the reservation",async t=>{
  const root=await setup(t);
  const entry=path.join(root,"window.mjs");
  const url=new URL("../../core/dist/index.js",import.meta.url).href;
  await fs.writeFile(entry,`
    import {createControlCenterBackend} from ${JSON.stringify(url)};
    import {appendFileSync} from "node:fs";
    const backend=createControlCenterBackend({
      host:"cursor",dataRoot:process.argv[2],repairRoot:process.argv[2],
      desktopSrcDir:process.argv[3],spawnDetached(){
        appendFileSync(process.argv[2]+"/calls","x");
        return {pid:1};
      }
    });
    process.on("message",async()=>{
      const result=await backend.handle(${JSON.stringify(request("cursor"))});
      process.send(result,()=>process.disconnect());
    });
    process.send("ready");
  `);
  const children=[0,1].map(()=>fork(entry,[root,desktopSrcDir],{windowsHide:true,execArgv:[]}));
  t.after(()=>children.forEach(child=>{if(child.exitCode===null)child.kill();}));
  let ready=0;
  const results=await Promise.all(children.map(child=>new Promise((resolve,reject)=>{
    child.on("error",reject);
    child.on("exit",code=>{if(code!==0)reject(Error("worker failed"));});
    child.on("message",msg=>{
      if(msg!=="ready")return resolve(msg);
      if(++ready===2)children.forEach(c=>c.send("start"));
    });
  })));
  assert.equal(results.filter(r=>r.ok).length,1);
  assert.equal(await fs.readFile(path.join(root,"calls"),"utf8"),"x");
});
