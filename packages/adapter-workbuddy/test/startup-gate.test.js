import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as startup from "../../../scripts/wb-startup-media.mjs";

function renderer() {
  const splash = {
    style: { position: "fixed", zIndex: "99999" },
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 822, bottom: 1020 }),
  };
  const document = {
    readyState: "complete", body: { children: [splash] },
    querySelector: () => ({}),
  };
  return { document, innerWidth: 822, innerHeight: 1020, getComputedStyle: el => el.style };
}

test("do not mount on the 5.13 splash even after the conversation tabs appear", async () => {
  const page = renderer();
  let polls = 0;
  const evaluate = expression => runInNewContext(expression, page);
  await startup.waitForWorkBuddyWorkspace(evaluate, async () => {
    assert.ok(++polls <= 3);
    if (polls === 2) page.document.body.children = [];
  });
  assert.equal(polls, 2);
});

test("a stuck splash or missing sidebar cannot authorize injection", async () => {
  const page = renderer();
  for (const condition of ["splash", "loading", "sidebar"]) {
    if (condition === "loading") {
      page.document.body.children = [];
      page.document.readyState = "loading";
    }
    if (condition === "sidebar") {
      page.document.readyState = "complete";
      page.document.querySelector = () => null;
    }
    await assert.rejects(startup.waitForWorkBuddyWorkspace(
      expression => runInNewContext(expression, page), async () => {}, 2,
    ), /workspace/);
  }
  await assert.rejects(startup.waitForWorkBuddyWorkspace(async () => { throw Error("closed"); }), /closed/);
});

test("an unrelated floating tool or an existing ready window can attach immediately", async () => {
  const page = renderer();
  page.document.body.children[0].getBoundingClientRect = () => ({ left: 0, top: 0, right: 124, bottom: 36 });
  await startup.waitForWorkBuddyWorkspace(expression => runInNewContext(expression, page),
    () => assert.fail("unexpected wait"));
});

for (const failure of ["timeout", "probe", "mount"]) {
  test("connection closes once on workspace failure: " + failure, async () => {
    const { withWorkBuddyConnection } = await import("../../../scripts/wb-connection.mjs");
    const events = [];
    await assert.rejects(withWorkBuddyConnection({
      port: 9335, targets: async () => [{}], pickWorkBuddyTarget: rows => rows[0],
      assertLoopbackDebuggerUrl: () => "fixture",
      open: async () => ({ close: () => events.push("close") }),
      probe: async () => {
        if (failure === "probe") throw Error("probe");
        if (failure === "timeout") await startup.waitForWorkBuddyWorkspace(async () => false, async () => {}, 1);
      },
      run: async () => { events.push("mount"); throw Error("mount"); },
    }), /workspace|probe|mount/);
    assert.deepEqual(events, failure === "mount" ? ["mount", "close"] : ["close"]);
  });
}
