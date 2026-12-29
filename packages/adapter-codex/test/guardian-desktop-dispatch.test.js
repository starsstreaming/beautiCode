import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import * as cli from "../../../integrations/codex-desktop/cli.js";

function powershell(script, expectedStatus = 0) {
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, encoding: "utf8", timeout: 12000 });
  assert.equal(run.status, expectedStatus, run.error?.message || run.stderr.slice(0, 500));
  const lines = run.stdout.trim().split(/\r?\n/);
  if (expectedStatus) return lines;
  return JSON.parse(lines.at(-1));
}

test("Windows launch uses the user's desktop and never retries an ambiguous dispatch",
  { skip: process.platform !== "win32" }, () => {
    const starter = "C:\\Test folder\\O'Brien & $profile (测试)\\D\u2018a\u2019b\u201Ac\u201Bd\\start-watch.ps1";
    const script = cli.buildGuardianLaunchScript(starter);
    const run = mode => powershell([
      "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);",
      "$script:api=0;$script:fallback=0;$script:params='';",
      "function New-Object {param($ComObject);",
      mode.startsWith("missing") ? "throw 'no shell';" : "",
      "$shell=[pscustomobject]@{};$shell|Add-Member ScriptMethod ShellExecute {param($exe,$argsText,$cwd,$verb,$show);",
      "$script:api++;$script:params=$argsText;",
      "if($show -ne 0 -or $verb -ne 'open'){throw 'bad args'};",
      mode === "uncertain" ? "throw 'unknown delivery';" : "",
      "};$shell|Add-Member ScriptMethod Windows {return $this};",
      "$shell|Add-Member ScriptMethod Item {param($index);if($index -isnot [uint32] -or $index -ne 8){throw 'not desktop'};return @{Document=@{Application=$this}}};$shell};",
      "function Invoke-CimMethod {param($ClassName,$MethodName,$Arguments);$script:fallback++;$script:params=$Arguments.CommandLine;",
      mode === "missing-pid" ? "return @{ReturnValue=0}" :
      mode === "missing-result" ? "return $null" :
      mode === "missing-code" ? "return @{ProcessId=123}" :
      mode === "missing-rejected" ? "return @{ReturnValue=2;ProcessId=123}" : "return @{ReturnValue=0;ProcessId=123}",
      "};",
      "$failed=$false;try{ & {", script, "} }catch{$failed=$true};",
      "@{shell=$script:api;cim=$script:fallback;args=$script:params;failed=$failed}|ConvertTo-Json -Compress",
    ].join(" "), mode === "missing-rejected" ? 2 : 0);
    const good = run("ok");
    assert.equal(good.shell, 1);
    assert.equal(good.cim, 0);
    assert.equal(good.failed, false);
    assert.ok(good.args.endsWith('-File "' + starter + '"'));
    const missing = run("missing");
    assert.deepEqual([missing.shell, missing.cim, missing.failed], [0, 1, false]);
    assert.ok(missing.args.startsWith('"') && missing.args.endsWith('powershell.exe" ' + good.args));
    assert.deepEqual(run("missing-rejected"), ["guardian-create:2"]);
    for (const mode of ["missing-pid", "missing-result", "missing-code"]) {
      const failure = run(mode);
      assert.deepEqual([failure.shell, failure.cim, failure.failed], [0, 1, true], mode);
    }
    const uncertain = run("uncertain");
    assert.deepEqual([uncertain.shell, uncertain.cim, uncertain.failed], [1, 0, true]);
  });

test("the launcher accepts only absolute paths that fit a single quoted file argument", () => {
  for (const starter of ['relative.ps1', 'C:\\temp\\broken".ps1', 'C:\\tmp\\bad\n.ps1', 'C:\\test.ps1\0']) {
    assert.throws(() => cli.buildGuardianLaunchScript(starter), /Invalid Codex guardian starter/);
  }
});

test("desktop dispatch passes one hidden, bounded, encoded script to PowerShell", () => {
  const starter = "C:\\Workspace\\User’s folder\\start-watch.ps1";
  const calls = [];
  cli.startIndependentWindows(starter, (...args) => calls.push(args));
  assert.equal(calls.length, 1);
  const [exe, args, options] = calls[0];
  assert.equal(exe, "powershell.exe");
  assert.deepEqual(args.slice(0, -1), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(Buffer.from(args.at(-1), "base64").toString("utf16le"), cli.buildGuardianLaunchScript(starter));
  assert.equal(options.windowsHide, true);
  assert.ok(options.timeout > 0);
});
