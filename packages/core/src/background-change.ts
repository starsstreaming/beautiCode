import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveBackgroundImagePath, resolveBackgroundVideoPath } from "./media-source.js";
import type { BackgroundMedia } from "./types.js";

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Compares the primary media, ignoring a video poster and playback position. */
export async function backgroundWasSwitched(
  before: BackgroundMedia | null,
  beforeDir: string,
  after: BackgroundMedia | null,
  afterDir: string,
): Promise<boolean> {
  if (!before || !after) return false;
  if (before.type !== after.type || JSON.stringify(before.effects) !== JSON.stringify(after.effects)) return true;
  if (before.source?.kind === "local" && after.source?.kind === "local") {
    const previous = path.normalize(before.source.path);
    const next = path.normalize(after.source.path);
    return process.platform === "win32" ? previous.toLowerCase() !== next.toLowerCase() : previous !== next;
  }
  const knownBefore = before.provenance;
  const knownAfter = after.provenance;
  if (knownBefore && knownAfter && knownBefore.source === knownAfter.source &&
      knownBefore.sourceSkinId === knownAfter.sourceSkinId &&
      knownBefore.sourceVersion === knownAfter.sourceVersion) return false;
  const resolve = before.type === "video" ? resolveBackgroundVideoPath : resolveBackgroundImagePath;
  const previous = resolve(beforeDir, before);
  const next = resolve(afterDir, after);
  if (!previous || !next) return false;
  const [previousStat, nextStat] = await Promise.all([fs.stat(previous), fs.stat(next)]);
  if (previousStat.size !== nextStat.size) return true;
  const [previousDigest, nextDigest] = await Promise.all([digest(previous), digest(next)]);
  return previousDigest !== nextDigest;
}
