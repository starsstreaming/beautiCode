import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TOKEN, createPluginServer } from "./plugin-server.mjs";

test("bridge routes opt out of the DSH 0.3 session gate", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "beauticode-route-auth-"));
  const tokenFile = path.join(root, "token");
  await fs.writeFile(tokenFile, TOKEN);
  const plugin = await createPluginServer(tokenFile);
  t.after(async () => {
    await plugin.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  for (const routePath of ["/__beauticode/apply", "/__beauticode/ui/status", "/__beauticode/events"]) {
    assert.ok(plugin.webServer.routes.has(routePath), routePath);
  }
  assert.equal(plugin.webServer.registered.length, plugin.webServer.routes.size);
  for (const route of plugin.webServer.registered) {
    assert.equal(route.auth, "anonymous", route.path);
    assert.equal(typeof route.handler, "function", route.path);
  }
  const version = await fetch(`${plugin.origin}/__beauticode/version`);
  assert.equal(version.status, 200);
});
