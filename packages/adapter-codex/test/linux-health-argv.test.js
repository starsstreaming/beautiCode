import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { isCodexGuardianCommand, parseCodexLockOwner } from "../../../integrations/codex-desktop/lifecycle.mjs";

test("Linux health preserves literal quotes in the installed guardian's path", async () => {
  const source = await fs.readFile(new URL("../../../integrations/codex-desktop/health.mjs", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("async function guardianState("), source.indexOf("export const PRESENTATION_EXPRESSION"));
  const root = '/tmp/work "quoted" folder/beautiCode';
  let args = ["/usr/bin/node", root + "/codex-plugin/codex-watchdog.mjs"];
  const state = vm.runInNewContext(code + "\nguardianState", {
    path: path.posix, process: { platform: "linux" }, base: () => root,
    fsp: { readFile: async () => JSON.stringify({ pid: 123 }) },
    processCommandLine: () => args.map(a => a.includes(" ") ? '"' + a + '"' : a).join(" "),
    linuxArgv: () => args, isCodexGuardianCommand, parseCodexLockOwner,
  });
  assert.equal(await state(), "running");
  args = ["/usr/bin/node", "/other/script.js", args[1]];
  assert.equal(await state(), "unknown");
});
