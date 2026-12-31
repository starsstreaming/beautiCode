import type { BackgroundStore, MediaServerController } from "@beauticode/core";
import type { DshHostApplier } from "./bridge.js";

/** Both reads must finish before the session can release its injector lease. */
export async function needsBackgroundRestore(
  host: DshHostApplier, store: BackgroundStore, mediaServer: MediaServerController,
): Promise<boolean> {
  const [statusResult, manifestResult] = await Promise.allSettled([
    host.status(),
    store.readActiveManifest(),
  ]);
  if (statusResult.status === "rejected") throw statusResult.reason;
  if (manifestResult.status === "rejected") throw manifestResult.reason;
  const status = statusResult.value;
  const manifest = manifestResult.value;
  const media = manifest.background?.type ?? "clear";
  // Media URLs are process-local. After the tray/session host restarts,
  // the DSH page may still report the same generation while pointing at
  // a dead loopback server, so force one reapply when local handles are
  // absent.
  const localMediaMissing =
    media === "image"
      ? mediaServer.activeImage == null
      : media === "video"
        ? mediaServer.activeImage == null || mediaServer.activeVideo == null
        : false;
  const stale =
    status.connectedClients > 0 &&
    (status.current?.generation !== manifest.generation ||
      status.current.media !== media ||
      localMediaMissing);
  return stale;
}
