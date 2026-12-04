import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { recordBackgroundSwitch } from "../dist/index.js";

async function isolatedRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "beauticode-star-invitation-test-"));
}

test("offers the invitation on the third distinct successful switch and never again", async () => {
  const root = await isolatedRoot();
  const record = (previous, next, outcome = "applied") =>
    recordBackgroundSwitch({ previous, next, outcome }, root);

  assert.equal(await record(null, "first-theme"), false);
  assert.equal(await record("first-theme", "second-theme", "failed"), false);
  assert.equal(await record("first-theme", "second-theme", "restored"), false);
  assert.equal(await record("first-theme", "first-theme"), false);
  assert.equal(await record("first-theme", "second-theme"), false);
  assert.equal(await record("second-theme", null), false);
  assert.equal(await record("second-theme", "first-theme"), false);
  assert.equal(await record("first-theme", "third-theme"), true);
  assert.equal(await record("third-theme", "first-theme"), false);
});

test("concurrent switches across hosts claim one shared invitation", async () => {
  const root = await isolatedRoot();
  const outcomes = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    recordBackgroundSwitch({ previous: `before-${i}`, next: `after-${i}`, outcome: "applied" }, root)));

  assert.equal(outcomes.filter(Boolean).length, 1);
  assert.equal(await recordBackgroundSwitch({ previous: "later", next: "latest", outcome: "applied" }, root), false);
});
