import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import vm from "node:vm";

test("a refused window close cannot authorize a replacement restart", { skip: process.platform !== "win32" }, async () => {
  const source = fs.readFileSync(new URL("../dist/repair-restart.js", import.meta.url), "utf8");
  const part = source.slice(source.indexOf("const runPowerShellForProcess ="), source.indexOf("const signalForProcess ="));
  let accepted = false;
  const codes = [];
  const close = vm.runInNewContext(part + "\nrunPowerShellForProcess", {
    Buffer, execFileAsync: async (_file, args) => {
      const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
      assert.doesNotMatch(script, /taskkill/i);
      const fixture = [
        "function Get-CimInstance { [pscustomobject]@{CreationDate=[DateTimeOffset]::FromUnixTimeMilliseconds(1000).LocalDateTime} };",
        "function Get-Process { $p=[pscustomobject]@{MainWindowHandle=1; StartTime=[DateTimeOffset]::FromUnixTimeMilliseconds(1000).LocalDateTime};",
        "$p | Add-Member ScriptMethod CloseMainWindow { $" + accepted + " };return $p };",
        script,
      ].join(" ");
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from(fixture, "utf16le").toString("base64")], { windowsHide: true, timeout: 10000 });
      codes.push(result.status);
      if (result.status !== 0) throw Error("no close request");
    },
  });
  const row = { pid: 2147483647, createdAtMs: 1000 };
  assert.equal(await close(row, "close"), false);
  accepted = true;
  assert.equal(await close(row, "close"), true);
  assert.deepEqual(codes, [3, 0]);
});
