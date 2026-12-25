import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

// Model a library created before automatic snapshots were removed. New writes
// must neither manufacture this fixture nor modify it during recovery.
export async function legacySnapshot(store) {
  const id = "library-" + randomUUID();
  await fs.cp(store.paths.savedDir, path.join(store.paths.snapshotsDir, id), { recursive: true });
  return id;
}
