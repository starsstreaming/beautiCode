import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const source = new URL('../../../integrations/codex-desktop/task-wiring.mjs', import.meta.url);
const actualKey = String.raw`HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`;

test('Codex startup registration never force-creates the shared Run key', async () => {
  const code = await fs.readFile(source, 'utf8');
  assert.doesNotMatch(code, /New-Item\b[^\r\n;]*RUN_PATH[^\r\n;]*-Force\b/);
});

test('install, reinstall and remove preserve sibling Windows startup values', { skip: process.platform !== 'win32' }, async t => {
  const suffix = randomUUID().replaceAll('-', '');
  const key = 'HKCU:\\Software\\beautiCodeTest_' + suffix;
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-run-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  // Redirect the adapter module before loading it. Never touch the user's Run key,
  // including if the old destructive command is accidentally reintroduced.
  const code = await fs.readFile(source, 'utf8');
  assert.equal(code.split(actualKey).length, 2);
  const copy = code.replace(actualKey, key.replaceAll('\\', '\\\\'));
  assert.doesNotMatch(copy, /CurrentVersion\\+Run\b/i);
  await fs.writeFile(path.join(folder, 'task-wiring.mjs'), copy);
  await fs.copyFile(new URL('../../../scripts/xdg-autostart.mjs', import.meta.url), path.join(folder, 'xdg-autostart.mjs'));
  await fs.copyFile(new URL('../../../scripts/portable-runtime.mjs', import.meta.url), path.join(folder, 'portable-runtime.mjs'));
  const { createCodexRunKeyAdapter } = await import(pathToFileURL(path.join(folder, 'task-wiring.mjs')));
  const ps = command => execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop';$k='" + key + "';" + command,
  ], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
  assert.equal(ps('Test-Path -LiteralPath $k'), 'False');
  t.after(() => ps('if(Test-Path -LiteralPath $k){Remove-Item -LiteralPath $k}'));
  const starter = "C:\\beautiCode Test\\owner's app\\start-watch.ps1";
  const adapter = createCodexRunKeyAdapter(starter);
  const command = 'powershell.exe -NoProfile -WindowStyle Hidden -File "' + starter + '"';
  await adapter.restore(command);
  assert.equal(await adapter.read(), command);
  ps('New-ItemProperty -LiteralPath $k -Name OtherApp -PropertyType DWord -Value 73 | Out-Null');
  await adapter.restore(command);
  const sibling = () => ps('$rk=Get-Item -LiteralPath $k; [string]$rk.GetValue("OtherApp")+":"+[string]$rk.GetValueKind("OtherApp")');
  assert.equal(sibling(), '73:DWord');
  await adapter.remove();
  assert.equal(await adapter.read(), null);
  assert.equal(sibling(), '73:DWord');
  await adapter.restore(command);
  const read = adapter.read.bind(adapter);
  adapter.read = async () => {
    const observed = await read();
    // Simulate another installer taking the name while Node returns from PowerShell.
    ps('Set-ItemProperty -LiteralPath $k -Name BeautiCodeCodex -Value unrelated');
    return observed;
  };
  await assert.rejects(adapter.remove());
  adapter.read = read;
  assert.equal(ps('(Get-ItemProperty -LiteralPath $k).BeautiCodeCodex'), 'unrelated');
  assert.equal(sibling(), '73:DWord');
  await assert.rejects(adapter.restore(command));
  await assert.rejects(adapter.remove());
  assert.equal(ps('(Get-ItemProperty -LiteralPath $k).BeautiCodeCodex'), 'unrelated');
});
