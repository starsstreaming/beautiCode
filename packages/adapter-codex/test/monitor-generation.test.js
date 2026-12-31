import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { buildWindowsCodexProcessStartScript } from "../dist/startup-repair.js";

function powershell(script) {
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, encoding: "utf8", timeout: 12000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr.slice(0, 500));
  return run.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

test("Windows monitor caches helper generations, retries missing evidence and notices PID reuse",
  { skip: process.platform !== "win32" }, () => {
    // Execute the real monitor with deterministic snapshots and no live process access.
    const rows = powershell([
      "$script:round=0; $script:queries=0; $script:lookup=@{};",
      "function Get-Process { param($Id,$Name,$ErrorAction);",
      "if($Id){return ($script:round -lt 5)};",
      "foreach($number in 10,20,30,40,50){",
      "$stamp=if($number -eq 10 -and $script:round -ge 3){2000}else{1000};",
      "[pscustomobject]@{Id=$number;StartTime=[DateTimeOffset]::FromUnixTimeMilliseconds($stamp).LocalDateTime}}};",
      "function Get-CimInstance { param($ClassName,$Filter,$ErrorAction);",
      "$script:queries++;$n=[int](($Filter -split '=')[1]);$script:lookup[$n]++;",
      "if($n -eq 40 -and $script:round -eq 0){throw 'temporary query error'};",
      "$cmd=if($n -eq 10 -and $script:round -lt 3){'ChatGPT.exe --type=renderer'}",
      "elseif($n -eq 20){'codex.exe app-server'}elseif($n -eq 30 -and $script:round -eq 0){''}else{'ChatGPT.exe'};",
      "$stamp=if($n -eq 10 -and $script:round -ge 3){2000}elseif($n -eq 50){0}else{1000};",
      "[pscustomobject]@{Name='ChatGPT.exe';ProcessId=$n;CommandLine=$cmd;ExecutablePath='C:\\App\\ChatGPT.exe';CreationDate=[DateTimeOffset]::FromUnixTimeMilliseconds($stamp).LocalDateTime}};",
      "function Start-Sleep { param($Milliseconds);$script:round++ };",
      buildWindowsCodexProcessStartScript(9999),
      "@{renderer=$script:lookup[10];helper=$script:lookup[20];empty=$script:lookup[30];retry=$script:lookup[40]}|ConvertTo-Json -Compress",
    ].join(" "));
    const counts = rows.pop();
    assert.deepEqual(counts, { renderer: 2, helper: 1, empty: 2, retry: 2 });
    assert.deepEqual(rows.map(row => [row.pid, row.created]), [[30, 1000], [40, 1000], [10, 2000]]);
  });

test("a main process with a temporarily empty executable path is retried",
  { skip: process.platform !== "win32" }, () => {
    const rows = powershell([
      "$script:round=0;",
      "function Get-Process { param($Id,$Name,$ErrorAction);",
      "if($Id){return ($script:round -lt 3)};",
      "[pscustomobject]@{Id=51;StartTime=[DateTimeOffset]::FromUnixTimeMilliseconds(1000).LocalDateTime}};",
      "function Get-CimInstance { param($ClassName,$Filter,$ErrorAction);",
      "$image=if($script:round -eq 0){''}else{'C:\\App\\ChatGPT.exe'};",
      "[pscustomobject]@{Name='ChatGPT.exe';ProcessId=51;CommandLine='ChatGPT.exe';ExecutablePath=$image;CreationDate=[DateTimeOffset]::FromUnixTimeMilliseconds(1000).LocalDateTime}};",
      "function Start-Sleep { param($Milliseconds);$script:round++ };",
      buildWindowsCodexProcessStartScript(9999),
    ].join(" "));
    assert.deepEqual(rows.map(row => [row.pid, row.exe]), [[51, "C:\\App\\ChatGPT.exe"]]);
  });
