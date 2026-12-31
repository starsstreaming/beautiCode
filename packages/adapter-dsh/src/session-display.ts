import type { BackgroundStore, BackgroundTone } from "@beauticode/core";
import type { DshHostApplier } from "./bridge.js";

export class SessionDisplay {
  fishMode = false;
  videoMuted = true;
  backgroundTone: BackgroundTone = "auto";

  constructor(private readonly store: BackgroundStore, private readonly current: () => DshHostApplier | null) {}

  async setFishMode(enabled: boolean): Promise<{
    ok: boolean;
    fish: boolean;
    sessions: number;
    error?: string;
  }> {
    const host = this.current();
    if (!host) {
      return { ok: false, fish: this.fishMode, sessions: 0, error: "Session is not started" };
    }
    const want = Boolean(enabled);
    if (want) {
      const manifest = await this.store.readActiveManifest();
      if (this.current() !== host) {
        return { ok: false, fish: this.fishMode, sessions: 0, error: "Session already stopped" };
      }
      if (!manifest.background) {
        this.fishMode = false;
        return {
          ok: false,
          fish: false,
          sessions: 0,
          error: "No active background. Apply an image or video first.",
        };
      }
    }
    this.fishMode = want;
    try {
      const result = await host.setFishMode(want);
      if (result.ok) this.fishMode = result.fish;
      else if (!want) this.fishMode = false;
      return result;
    } catch (error) {
      return {
        ok: false,
        fish: this.fishMode,
        sessions: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async setMuted(muted: boolean): Promise<{
    ok: boolean;
    muted: boolean;
    blocked: boolean;
    sessions: number;
    error?: string;
  }> {
    const host = this.current();
    if (!host) {
      return {
        ok: false,
        muted: this.videoMuted,
        blocked: false,
        sessions: 0,
        error: "Session is not started",
      };
    }
    this.videoMuted = Boolean(muted);
    try {
      const result = await host.setMuted(this.videoMuted);
      if (result.ok) this.videoMuted = result.muted;
      return result;
    } catch (error) {
      return {
        ok: false,
        muted: this.videoMuted,
        blocked: false,
        sessions: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async setBackgroundTone(tone: BackgroundTone): Promise<{
    ok: boolean;
    tone: BackgroundTone;
    sessions: number;
    error?: string;
  }> {
    const host = this.current();
    if (!host) {
      return { ok: false, tone: this.backgroundTone, sessions: 0, error: "Session is not started" };
    }
    this.backgroundTone = tone === "light" || tone === "auto" ? tone : "dark";
    try {
      const result = await host.setBackgroundTone(this.backgroundTone);
      if (result.ok) this.backgroundTone = result.tone;
      return result;
    } catch (error) {
      return {
        ok: false,
        tone: this.backgroundTone,
        sessions: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
