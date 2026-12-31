import assert from "node:assert/strict";
import test from "node:test";
import { classifyDoctor } from "../src/doctor.mjs";

test("Doctor reports a blocked WorkBuddy host even when the background is visible", async () => {
  const evidence = { supported: true, detected: true, configured: true, bundleReady: true,
    state: "host-startup-failed", client: "running", guardian: "running", cdp: "connected",
    runtime: "matched", theme: "present", anchor: true, entry: true, style: true, stage: true,
    selected: true, media: true, mediaVisible: true, occluded: false, unverifiable: false };
  assert.equal(classifyDoctor(evidence), "HOST_STARTUP_FAILED");
  assert.equal(classifyDoctor({ ...evidence, state: "host-starting" }), "STARTING");
  assert.equal(classifyDoctor({ ...evidence, state: "presentation-unverified" }), "OK");
});
