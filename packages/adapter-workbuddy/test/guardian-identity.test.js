import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { inspectWindowsProcess, readLinuxProcess } from '../../../scripts/guardian-process.mjs';

test('PowerShell process inspection sends Chinese paths as UTF-8', () => {
  const image = 'C:\\用户\\测试\\node.exe';
  const commandLine = '"C:\\主题库\\scripts\\wb-cdp-runner.mjs" --watchdog';
  const result = inspectWindowsProcess(456, {
    spawnSync(command, args, opts) {
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.match(script, /\[Console\]::OutputEncoding\s*=\s*\[Text.UTF8Encoding\]::new\(\$false\);.*Get-CimInstance/i);
      assert.equal(opts.encoding, 'utf8');
      return { status: 0, stdout: JSON.stringify({ pid: 456, image, commandLine }) };
    },
  });
  assert.equal(result.process.commandLine, commandLine);
  assert.equal(result.process.image, image);
});

test('Linux process state is parsed after the last parenthesis in comm', t => {
  t.mock.method(fs, 'readFileSync', file => {
    if (file === '/proc/456/stat') return '456 (node ) test) Z 1 2 3';
    if (file === '/proc/stat') return 'btime 1234';
    if (file === '/proc/456/cmdline') return '';
    throw new Error('unexpected read');
  });
  t.mock.method(fs, 'readlinkSync', () => { throw new Error('exited'); });
  assert.equal(readLinuxProcess(456, { strict: true }).state, 'Z');
});
