import fs from "node:fs/promises";
import path from "node:path";
import { defaultDataRoot } from "./paths.js";

export interface BackgroundSwitch {
  previous: string | null;
  next: string | null;
  outcome: "applied" | "failed" | "restored";
}

const SWITCHES_BEFORE_INVITATION = 3;

/** Returns true once per local beautiCode data root, shared by all adapters. */
export async function recordBackgroundSwitch(
  change: BackgroundSwitch,
  root = defaultDataRoot(),
): Promise<boolean> {
  if (change.outcome !== "applied" || !change.previous || !change.next ||
      change.previous === change.next) {
    return false;
  }

  return recordConfirmedBackgroundSwitch(root);
}

/** Claims the invitation for callers that already have a verified change receipt. */
export async function recordConfirmedBackgroundSwitch(root = defaultDataRoot()): Promise<boolean> {
  const directory = path.join(root, "star-invitation");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  // Creating a directory is exclusive across processes. No media IDs or paths
  // are written, and only the adapter that claims the third slot may show the UI.
  for (let slot = 1; slot <= SWITCHES_BEFORE_INVITATION; slot += 1) {
    try {
      await fs.mkdir(path.join(directory, String(slot)), { mode: 0o700 });
      return slot === SWITCHES_BEFORE_INVITATION;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return false;
}
