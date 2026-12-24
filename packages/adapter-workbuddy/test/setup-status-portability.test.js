import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
const exec = promisify(execFile);
const setup = fileURLToPath(new URL("../../../scripts/wb-setup.mjs", import.meta.url));
async function isolate(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wb-fixture-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return {dir, env:{...process.env, HOME:dir, USERPROFILE:dir, APPDATA:dir, LOCALAPPDATA:dir, XDG_CONFIG_HOME:dir, XDG_DATA_HOME:dir}};
}
for (const [name, url, online] of [
  ["documented macOS WorkBuddy renderer", "file:///Applications/WorkBuddy.app/Contents/Resources/app.asar/renderer/index.html?locale=zh-CN", true],
  ["Windows WorkBuddy renderer", "file:///C:/Programs/WorkBuddy/resources/app.asar/renderer/index.html", true],
  ["unrelated application window", "app://-/index.html", false],
]) {
  test("human-readable setup status: " + name, async t => {
    const {env} = await isolate(t);
    const server = http.createServer((_req,res) => {
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify([{id:"main",type:"page",url}]));
    });
    await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const {stdout} = await exec(process.execPath,[setup,"status","--port",String(server.address().port)],{env});
    assert.match(stdout, online ? /CDP：在线/ : /CDP：离线/);
  });
}
for (const failing of ["list", "unload", "unsetenv", "success", "already-unloaded"]) {
  test("simulated macOS uninstall reports the real result for " + failing, {skip:process.platform !== "linux"}, async t => {
    const {dir, env} = await isolate(t);
    const shim = path.join(dir,"darwin.mjs"), fake = path.join(dir,"launchctl");
    await writeFile(shim,"Object.defineProperty(process,'platform',{value:'darwin'});\n");
    await writeFile(fake, '#!/bin/sh\n[ "$1" != "$FAIL_SUBCOMMAND" ] || exit 13\nif [ "$1" = list ] && [ "$FAIL_SUBCOMMAND" != already-unloaded ]; then echo "123 0 com.beauticode.wb-runner"; fi\nif [ "$1" = unload ] && [ "$FAIL_SUBCOMMAND" = already-unloaded ]; then exit 5; fi\nexit 0\n', {mode:0o755});
    const folder = path.join(dir,"Library","LaunchAgents");
    await mkdir(folder,{recursive:true});
    const plist = path.join(folder,"com.beauticode.wb-runner.plist");
    await writeFile(plist,"fixture");
    let result;
    try {result=await exec(process.execPath,["--import",shim,setup,"uninstall"],{env:{...env,PATH:dir+":"+env.PATH,FAIL_SUBCOMMAND:failing}});}
    catch (e) {result=e;}
    if (["success", "already-unloaded"].includes(failing)) {
      assert.equal(result.code ?? 0,0);
      assert.match(result.stdout,/已拆除 LaunchAgent/);
      await assert.rejects(access(plist),{code:"ENOENT"});
      return;
    }
    assert.notEqual(result.code ?? 0,0, "launchctl failure cannot be reported as a successful uninstall");
    assert.doesNotMatch(result.stdout,/已拆除 LaunchAgent 并 unsetenv|完成。已停止/);
    await access(plist);
  });
}
