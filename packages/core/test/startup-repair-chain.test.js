import assert from "node:assert/strict";
import test from "node:test";
import { StartupRepairChain } from "../dist/index.js";

const row = (pid, createdAtMs, port = null) => ({ pid, createdAtMs, port });

test("a controlled relaunch cannot recursively restart its own blind replacement", () => {
  let now = 1_000;
  const chain = new StartupRepairChain(() => now);
  assert.equal(chain.claim(row(10, now)), true);
  chain.markLaunched();
  now += 100;
  chain.observeSnapshot([row(11, now)]);
  assert.equal(chain.claim(row(11, now)), false);
  assert.equal(chain.claim(row(10, 1_000)), false);
});

test("closing the replacement resets the budget only after sustained absence, not a transient empty snapshot", () => {
  let now = 1_000;
  const chain = new StartupRepairChain(() => now);
  assert.equal(chain.claim(row(10, now)), true);
  chain.markLaunched();
  now += 100;
  chain.observeSnapshot([row(11, now)]);
  // Single transient empty snapshot must NOT release the launch-chain budget.
  chain.observeSnapshot([]);
  now += 100;
  assert.equal(chain.claim(row(12, now)), false);
  // Two brief empty snapshots (< closeConfirmMs) still do NOT release the budget.
  chain.observeSnapshot([]);
  now += 500;
  chain.observeSnapshot([]);
  assert.equal(chain.claim(row(13, now)), false);
  // Sustained absence (>= 2 consecutive empty snapshots spanning >= 2000ms) confirms user close.
  now += 1_600;
  chain.observeSnapshot([]);
  now += 100;
  assert.equal(chain.claim(row(14, now)), true);
});

test("A02: stale verification callback and verification failure cannot unlock runaway repairs", () => {
  let now = 1_000;
  const chain = new StartupRepairChain(() => now);
  assert.equal(chain.claim(row(10, now)), true);
  const token1 = chain.currentToken();
  assert.equal(chain.markLaunched(token1), true);
  now += 100;
  chain.observeSnapshot([row(11, now)]);
  // Verification failed / timed out: budget stays locked for this launch chain.
  assert.equal(chain.markVerificationFailed(token1), true);
  assert.equal(chain.claim(row(12, now)), false);
  // Genuine user close & reopen starts token2.
  now += 500;
  chain.observeSnapshot([]);
  now += 2_100;
  chain.observeSnapshot([]);
  now += 100;
  assert.equal(chain.claim(row(20, now)), true);
  const token2 = chain.currentToken();
  assert.notEqual(token2, token1);
  assert.equal(chain.markLaunched(token2), true);
  // Stale async verification for token1 arrives late -> MUST be ignored!
  assert.equal(chain.markVerified(token1), false);
  now += 100;
  chain.observeSnapshot([row(21, now)]);
  assert.equal(chain.claim(row(21, now)), false);
  // Verification for current token2 DOES release the chain.
  assert.equal(chain.markVerified(token2), true);
  now += 100;
  assert.equal(chain.claim(row(22, now)), true);
});

test("the teardown gap does not reset a relaunch budget", () => {
  let now = 1_000;
  const chain = new StartupRepairChain(() => now);
  assert.equal(chain.claim(row(10, now)), true);
  chain.markLaunched();
  chain.observeSnapshot([]);
  now += 100;
  assert.equal(chain.claim(row(11, now)), false);
});

test("verified CDP releases the chain but the same generation stays handled", () => {
  let now = 1_000;
  const chain = new StartupRepairChain(() => now);
  assert.equal(chain.claim(row(10, now)), true);
  chain.markLaunched();
  chain.markVerified();
  assert.equal(chain.claim(row(10, now)), false);
  now += 100;
  assert.equal(chain.claim(row(11, now)), true);
});

test("unknown creation time, stale processes and missing host do not claim a repair", () => {
  let now = 20_000;
  const chain = new StartupRepairChain(() => now);
  assert.equal(chain.claim(row(10, null)), false);
  assert.equal(chain.claim(row(10, 10_000)), false);
  chain.observeSnapshot([]);
  assert.equal(chain.claim(row(11, now)), true);
  chain.markLaunched();
  now += 30_001;
  assert.equal(chain.claim(row(12, now)), true, "a launch that never produced a process expires safely");
});
