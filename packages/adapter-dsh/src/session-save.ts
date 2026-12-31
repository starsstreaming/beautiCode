import type { ApplyInput, ApplyResult, ApplyTransaction, BackgroundStore, SavedThemeInfo } from "@beauticode/core";
import type { DshHostApplier } from "./bridge.js";

export function prepareSave(
  tx: ApplyTransaction, input: ApplyInput, store: BackgroundStore, host: DshHostApplier, themeName?: string,
) {
  const saved = { theme: null as SavedThemeInfo | null };
  const run = (snapshotThemeId?: string | null): Promise<ApplyResult> => tx.run(
    input,
    themeName
      ? {
          snapshotThemeId,
          beforeFinalize: async () => {
            // Persist the initial seek so a restore before the periodic
            // progress writer runs still resumes at the requested position.
            let videoPositionSec: number | null = null;
            if (input.type === "video") {
              if (host) {
                try {
                  const position = await host.getPlaybackPosition();
                  if (
                    position.ok &&
                    position.hasVideo &&
                    Number.isFinite(position.currentTime)
                  ) {
                    videoPositionSec = position.currentTime;
                  }
                } catch {
                  /* fall back to input.startAt below */
                }
              }
              const startAt =
                typeof input.startAt === "number" && Number.isFinite(input.startAt)
                  ? input.startAt
                  : null;
              if (videoPositionSec == null && startAt != null) {
                videoPositionSec = Math.max(0, startAt);
              }
            }
            saved.theme = await store.saveCurrentTheme(themeName, {
              ...(videoPositionSec != null ? { videoPositionSec } : {}),
            });
          },
          onRollback: async () => {
            if (saved.theme) {
              await store.deleteSavedTheme(saved.theme.id);
            }
          },
        }
      : { snapshotThemeId },
  );
  return { saved, run };
}
