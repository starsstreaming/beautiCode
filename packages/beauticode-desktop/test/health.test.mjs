import assert from "node:assert/strict";
import test from "node:test";
import { createHealthRunner } from "../src/health.mjs";

test("Codex aggregate health uses the same host/client/guardian/CDP shape", async () => {
  const health = createHealthRunner({
    hosts: ["codex"],
    defaultOptions: (value) => value,
    getHostStatus: () => ({ installed: true }),
    runCodexHealth: async () => ({
      installation: "ready", guardian: "running", host: "running",
      cdp: "connected", entry: "visible", primaryPages: 1, action: "none",
    }),
  });
  const result = await health.runHostHealth("codex");
  assert.equal(result.host, "codex");
  assert.equal(result.client, "running");
  assert.equal(result.guardian, "running");
  assert.equal(result.cdp, "connected");
  assert.equal(result.entry, "visible");
  assert.equal(result.state, "ready");
});

test("Codex aggregate health classifies presentation evidence and cleared stage/style removal", async () => {
  const base = {
    installation: "ready", guardian: "running", host: "running",
    cdp: "connected", entry: "visible", primaryPages: 1, action: "none",
    anchor: true, style: true, stage: true, selected: true,
    media: true, mediaVisible: true, occluded: false, opaqueSelectors: [], unverifiable: false,
  };
  for (const [patch, expected] of [
    [{}, "presentation-unverified"],
    [{ anchor: false }, "host-ui-updated"],
    [{ entry: "not-mounted" }, "entry-missing"],
    [{ style: false }, "partial-injection"],
    [{ stage: false }, "partial-injection"],
    [{ occluded: true, opaqueSelectors: ["main"] }, "injected-but-occluded"],
    [{ selected: false, media: false, mediaVisible: false }, "no-background"],
    // Codex clearStage() removes both #beauticode-bg-stage and #beauticode-bg-style.
    [{ selected: false, style: false, stage: false, media: false, mediaVisible: false }, "no-background"],
    [{ selected: false, style: true, stage: false, media: false, mediaVisible: false }, "no-background"],
  ]) {
    const health = createHealthRunner({
      hosts: ["codex"], defaultOptions: (value) => value,
      getHostStatus: () => ({ installed: true }),
      runCodexHealth: async () => ({ ...base, ...patch }),
    });
    const result = await health.runHostHealth("codex");
    assert.equal(result.state, expected, JSON.stringify(patch));
  }
});

test("a closed desktop client reports waiting-for-launch while its guardian is running", async () => {
  const health = createHealthRunner({
    hosts: ["cursor"], defaultOptions: (value) => value,
    getHostStatus: () => ({ installed: true }),
  });
  const result = await health.runHostHealth("cursor", {
    platform: "win32", runtimeRoot: "C:/package/runtime",
    spawnSync: () => ({ status: 0, stdout: JSON.stringify({
      running: true, cdp: { client: "closed", processCount: 0, connected: false, state: "cdp-missing" },
    }) }),
  });
  assert.equal(result.guardian, "running");
  assert.equal(result.client, "closed");
  assert.equal(result.state, "waiting-for-launch");
});

test("WorkBuddy aggregate health reads status.health and rejects stale ready evidence", async () => {
  const health = createHealthRunner({
    hosts: ["workbuddy"], defaultOptions: (value) => value,
    getHostStatus: () => ({ installed: true }),
  });
  const evidence = {
    selected: true, media: true, mediaVisible: true, occluded: true,
    opaqueSelectors: [".layout-window-frame__body"], state: "ready",
  };
  for (const [overrides, expected] of [
    [{}, "injected-but-occluded"],
    [{ occluded: false }, "presentation-unverified"],
    [{ occluded: false, mediaVisible: false }, "injected-but-occluded"],
    [{ occluded: false, media: false }, "media-not-ready"],
    [{ occluded: false, media: false, unverifiable: true }, "presentation-unverified"],
    [{ occluded: false, selected: false, media: false }, "no-background"],
  ]) {
    const statusHealth = { ...evidence, ...overrides };
    const result = await health.runHostHealth("workbuddy", {
      platform: "win32", runtimeRoot: ".",
      spawnSync: () => ({ status: 0, stdout: JSON.stringify({ running: true, health: statusHealth }) }),
    });
    assert.equal(result.state, expected);
    assert.equal(result.occluded, statusHealth.occluded);
    assert.deepEqual(result.opaqueSelectors, statusHealth.opaqueSelectors);
  }
});

test("aggregate health preserves installation, guardian and client precedence over media", async () => {
  const health = createHealthRunner({
    hosts: ["workbuddy"], defaultOptions: (value) => value,
    getHostStatus: () => ({ installed: false }),
  });
  const options = {
    platform: "win32", runtimeRoot: ".",
    spawnSync: () => ({ status: 0, stdout: JSON.stringify({
      running: false, health: { client: "closed", selected: false, occluded: true, state: "ready" },
    }) }),
  };
  assert.equal((await health.runHostHealth("workbuddy", options)).state, "not-installed");
  const installed = createHealthRunner({
    hosts: ["workbuddy"], defaultOptions: (value) => value,
    getHostStatus: () => ({ installed: true }),
  });
  assert.equal((await installed.runHostHealth("workbuddy", options)).state, "guardian-not-ready");
  assert.equal((await installed.runHostHealth("workbuddy", {
    ...options,
    spawnSync: () => ({ status: 0, stdout: JSON.stringify({ running: true, health: { client: "closed", selected: false, state: "ready" } }) }),
  })).state, "waiting-for-launch");
  for (const stdout of ["null", "[]", "{}", "42", '"ready"']) {
    assert.equal((await installed.runHostHealth("workbuddy", {
      ...options, spawnSync: () => ({ status: 0, stdout }),
    })).state, "probe-invalid-response");
  }
});

test("all health isolates timeouts and preserves unknown fields from legacy WorkBuddy", async () => {
  const runner = createHealthRunner({
    hosts: ["doubaowork", "workbuddy"], defaultOptions: value => value,
    getHostStatus: () => ({ installed: true }),
  });
  const result = await runner.runAllHealth({
    platform: "win32", runtimeRoot: ".",
    spawnSync: (_, args, options) => {
      assert.ok(options.timeout > 0);
      if (args.includes("doubaowork")) return { error: { code: "ETIMEDOUT" } };
      assert.deepEqual(args.slice(1), ["status", "--machine-status"]);
      return { status: 0, stdout: JSON.stringify({ running: true, health: { state: "ready" } }) };
    },
  });
  assert.deepEqual(result.hosts.map(row => row.state), ["probe-timeout", "presentation-unverified"]);
  for (const key of ["selected", "media", "mediaVisible", "occluded", "opaqueSelectors", "unverifiable"]) {
    assert.equal(result.hosts[1][key], null);
  }
});
