import test from "node:test";
import assert from "node:assert/strict";
import { pageForProfile } from "./headless-page.js";

test("discovery waits for a complete port file and uses only its local page", async () => {
  let reads = 0, requests = 0;
  const expected = "ws://127.0.0.1:41234/devtools/page/fixture";
  const result = await pageForProfile("isolated", { exitCode: null }, {
    read: async () => ++reads === 1 ? "41" : "41234\r\n/devtools/browser/fixture",
    request: async url => {
      assert.equal(url, "http://127.0.0.1:41234/json/list");
      if (++requests === 1) return Response.json([]);
      return Response.json([
        { type: "worker", webSocketDebuggerUrl: expected },
        { type: "page", webSocketDebuggerUrl: expected.replace("41234", "41235") },
        { type: "page", webSocketDebuggerUrl: expected },
      ]);
    },
  });
  assert.equal(result, expected);
  assert.equal(requests, 2);
  assert.equal(reads, 3);
});

test("an exited browser fails immediately without querying another process", async () => {
  await assert.rejects(pageForProfile("private-path", { exitCode: 1 }, {
    read: async () => assert.fail("unexpected lookup"),
  }), /exit=1, waiting for DevToolsActivePort/);
});

test("malformed rows cannot hide the isolated browser's valid page", async () => {
  const page = "ws://127.0.0.1:41234/devtools/page/good";
  const child = { exitCode: null };
  const result = await pageForProfile("fixture", child, {
    read: async () => "41234\n/devtools/browser/test",
    request: async () => {
      child.exitCode = 0; // Only provide one target snapshot.
      return Response.json([
        null,
        { type: "page", webSocketDebuggerUrl: "invalid" },
        { type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:41234/devtools/page/" },
        { type: "page", webSocketDebuggerUrl: page },
      ]);
    },
  });
  assert.equal(result, page);
});
