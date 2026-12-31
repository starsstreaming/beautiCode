import path from "node:path";
import {
  TRAY_STARTING_MESSAGE,
  callDshControl,
  readDshControlFile,
  readTrayClaim,
} from "./control-client.mjs";
import { canvasImagePath } from "./presets.mjs";

const sessions = new Map();
// Disposal outlives removal from sessions: the old injector still owns its lock.
const closing = new Map();
const DSH_VERIFY_DEADLINE_MS = 10_000;

export const ENGINE_MISSING_MESSAGE =
  "beautiCode 插件未能加载本机导入引擎。请执行 npx beauticode-dsh，或从完整安装目录加载桥接。";

export function resolvePluginBaseUrl(ctx, observedPort = null) {
  const candidates = [
    ctx?.webServer?.server?.address?.()?.port,
    ctx?.webServer?.httpServer?.address?.()?.port,
    observedPort,
    ctx?.webServer?.port,
  ];
  for (const port of candidates) {
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return `http://127.0.0.1:${port}`;
    }
  }
  return "http://127.0.0.1:3080";
}

export function resolveBaseUrlOption(options) {
  const raw =
    typeof options?.getBaseUrl === "function"
      ? options.getBaseUrl()
      : options?.baseUrl;
  return typeof raw === "string" && raw ? raw : "http://127.0.0.1:3080";
}

function sessionKey(dataRoot) {
  return path.resolve(dataRoot);
}

export async function loadAdapter() {
  const errors = [];
  for (const specifier of [
    new URL("./vendor/adapter-dsh/index.js", import.meta.url).href,
    "@beauticode/adapter-dsh",
    new URL("../../packages/adapter-dsh/dist/index.js", import.meta.url).href,
  ]) {
    try {
      return await import(specifier);
    } catch (error) {
      errors.push(`${specifier}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const failure = new Error(`${ENGINE_MISSING_MESSAGE}（${errors.join("；")}）`);
  failure.code = "ENGINE_MISSING";
  throw failure;
}

export async function hasLiveTray(dataRoot) {
  const control = await readDshControlFile(dataRoot);
  if (!control) return false;
  try {
    await callDshControl(dataRoot, {
      method: "GET",
      path: "/health",
      timeoutMs: 2_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function hasLiveTrayClaim(dataRoot) {
  return Boolean(await readTrayClaim(dataRoot));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stopSessionOnce(entry, session) {
  if (!session) return Promise.resolve();
  if (entry.stopPromise) return entry.stopPromise;
  entry.stopPromise = Promise.resolve()
    .then(() => session.stop())
    .catch(() => {
      /* ignore cleanup errors from superseded or disposed session */
    });
  return entry.stopPromise;
}

async function waitAndStopEntry(entry) {
  if (!entry) return;
  try {
    // Only await this entry's own lifecycle (which never awaits any replacement),
    // preventing circular waits across concurrent port switches.
    const startedSession =
      entry.session ?? (await entry.lifecyclePromise?.catch(() => null));
    await stopSessionOnce(entry, startedSession ?? entry.session);
  } catch {
    /* ignore cleanup errors from superseded entry */
  }
}

function createDisposedError() {
  const error = new Error("DSH 会话已关闭。");
  error.code = "DSH_SESSION_DISPOSED";
  return error;
}

async function awaitEntryOrReplacement(initialEntry) {
  let cursor = initialEntry;
  for (let hop = 0; hop < 64; hop += 1) {
    if (cursor.session?.isOpen && !cursor.disposed && !cursor.supersededBy) {
      return cursor.session;
    }
    const result = await cursor.lifecyclePromise;
    if (result && result === cursor.session && result.isOpen && !cursor.disposed && !cursor.supersededBy) {
      return result;
    }
    if (cursor.supersededBy) {
      let next = cursor.supersededBy;
      while (next.supersededBy) next = next.supersededBy;
      cursor = next;
      continue;
    }
    if (cursor.disposed) {
      throw createDisposedError();
    }
    return null;
  }
  throw new Error("DSH 会话端口切换过于频繁，未能稳定建立连接。");
}

export async function ensureInProcessSession(options) {
  const dataRoot = path.resolve(options.dataRoot);
  const key = sessionKey(dataRoot);
  const deps = options?._deps || null;
  const checkLiveTray = deps?.hasLiveTray ?? hasLiveTray;
  const checkLiveTrayClaim = deps?.hasLiveTrayClaim ?? hasLiveTrayClaim;
  const getAdapter = deps?.loadAdapter ?? loadAdapter;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    while (closing.has(key)) await closing.get(key);
    // A bridge may have been disposed during the readiness probe or while
    // waiting for an older session to finish closing.
    if (options.signal?.aborted) throw createDisposedError();
    const baseUrl = resolveBaseUrlOption(options);
    const current = sessions.get(key);
    let previousToStop = null;
    if (current) {
      if (current.baseUrl === baseUrl && !current.disposed && !current.supersededBy) {
        if (current.session && !current.session.isOpen) {
          sessions.delete(key);
        } else if (current.session?.isOpen) {
          return current.session;
        } else if (current.lifecyclePromise) {
          const resolved = await awaitEntryOrReplacement(current);
          if (resolved) return resolved;
          continue;
        }
      } else {
        // Listening port changed (or previous entry is closing): install the
        // new entry and link supersededBy forward so callers waiting on the
        // old entry settle without deadlocking.
        previousToStop = current;
        sessions.delete(key);
      }
    }

    const entry = {
      baseUrl,
      session: null,
      lifecyclePromise: null,
      stopPromise: null,
      supersededBy: null,
      disposed: false,
    };
    if (previousToStop && !previousToStop.supersededBy) {
      previousToStop.supersededBy = entry;
    }
    sessions.set(key, entry);

    entry.lifecyclePromise = (async () => {
      if (previousToStop) {
        await waitAndStopEntry(previousToStop);
      }
      if (entry.disposed || entry.supersededBy || sessions.get(key) !== entry) {
        return null;
      }
      if (await checkLiveTray(dataRoot) || await checkLiveTrayClaim(dataRoot)) {
        const error = new Error(TRAY_STARTING_MESSAGE);
        error.code = "TRAY_CLAIMED";
        throw error;
      }
      if (entry.disposed || entry.supersededBy || sessions.get(key) !== entry) {
        return null;
      }
      const adapter = await getAdapter();
      if (entry.disposed || entry.supersededBy || sessions.get(key) !== entry) {
        return null;
      }
      const session = new adapter.DshSession({
        dataRoot,
        baseUrl,
        verifyDeadlineMs: DSH_VERIFY_DEADLINE_MS,
        bundledGalleryImagePath: canvasImagePath() || undefined,
      });
      try {
        await session.start();
      } catch (error) {
        const stillCurrent =
          !entry.disposed && !entry.supersededBy && sessions.get(key) === entry;
        if (sessions.get(key) === entry) sessions.delete(key);
        if (!stillCurrent) {
          await stopSessionOnce(entry, session);
          return null;
        }
        const message =
          typeof adapter.toChineseErrorMessage === "function"
            ? adapter.toChineseErrorMessage(error)
            : (error instanceof Error ? error.message : String(error));
        throw new Error(message);
      }
      if (entry.disposed || entry.supersededBy || sessions.get(key) !== entry) {
        await stopSessionOnce(entry, session);
        return null;
      }
      entry.session = session;
      return session;
    })();

    try {
      const resolved = await awaitEntryOrReplacement(entry);
      if (resolved) return resolved;
    } catch (error) {
      if (sessions.get(key) === entry) sessions.delete(key);
      throw error;
    }
  }

  throw new Error("DSH 会话端口切换过于频繁，未能稳定建立连接。");
}

export async function stopInProcessSession(dataRoot) {
  if (dataRoot == null) {
    const all = [...new Set([...sessions.keys(), ...closing.keys()])];
    await Promise.all(all.map((key) => stopInProcessSession(key)));
    return;
  }
  const key = sessionKey(dataRoot);
  if (closing.has(key)) return closing.get(key);
  const current = sessions.get(key);
  if (!current) return;
  sessions.delete(key);
  current.disposed = true;
  const pending = waitAndStopEntry(current);
  closing.set(key, pending);
  try { await pending; }
  finally { if (closing.get(key) === pending) closing.delete(key); }
}

export async function resolveApplyBackend(options) {
  if (await hasLiveTray(options.dataRoot)) {
    return { kind: "tray" };
  }
  if (await hasLiveTrayClaim(options.dataRoot)) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (await hasLiveTray(options.dataRoot)) {
        return { kind: "tray" };
      }
      await sleep(100);
    }
    if (await hasLiveTrayClaim(options.dataRoot)) {
      const error = new Error(TRAY_STARTING_MESSAGE);
      error.code = "TRAY_CLAIMED";
      throw error;
    }
  }
  try {
    const session = await ensureInProcessSession(options);
    return { kind: "local", session };
  } catch (error) {
    if (await hasLiveTray(options.dataRoot)) {
      return { kind: "tray" };
    }
    throw error;
  }
}
