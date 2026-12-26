import { SkinCatalogError } from "./skin-source.js";

export class ApplyWaitTimeoutError extends SkinCatalogError {
  readonly isApplyTimeout = true;
  constructor(message: string) {
    super(message);
    this.name = "ApplyWaitTimeoutError";
  }
}

export async function runApplyWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  onTimeout: (err: Error) => void,
): Promise<T> {
  // Prevent late unhandled rejections if the outer timeout wins the race.
  work.catch(() => {});
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new ApplyWaitTimeoutError(timeoutMessage);
          onTimeout(err);
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
