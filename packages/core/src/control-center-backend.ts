import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { validateImageFile } from "./media-validation.js";
import { INVALID_IMPORT_CHARACTER, MAX_IMPORT_NAME } from "./control-center-name.js";
import type { ControlCenterHostId } from "./control-center-modal.js";
import { ALL_HOSTS, HOST_LABELS, MAX_INLINE_PREVIEW_BYTES, SELECTION_TTL_MS, sanitizeControlCenterError, type ControlCenterHostAdapter, type InternalThemeRow, isHostId, type DesktopModules } from "./control-center-contract.js";
import { readHostRows, resolveControlCenterPreviewFile } from "./control-center-library.js";
import { resolveDesktopCliBin, resolveDesktopPackageSrcDir, loadDesktopModules, runDoctorCliAsync, formatDoctorMarkdownFallback } from "./control-center-desktop.js";
import { validatePatch, editBackgroundStoreThemeMeta } from "./control-center-edit.js";
import { runOnlineAction } from "./control-center-online.js";
import { createRepairHandler } from "./control-center-repair.js";

export { CONTROL_CENTER_MAX_PAYLOAD_BYTES, sanitizeControlCenterError, parseControlCenterBindingPayload, finalizeControlCenterBindingResult, type ControlCenterThemeItem, type ControlCenterLiveTheme, type ControlCenterApplyInput, type ControlCenterThemePatch, type ControlCenterHostAdapter } from "./control-center-contract.js";
export { resolveControlCenterPreviewFile } from "./control-center-library.js";
export { resolveDesktopCliBin, resolveDesktopPackageSrcDir } from "./control-center-desktop.js";

export function createControlCenterBackend(adapter: ControlCenterHostAdapter) {
  const repair = createRepairHandler(adapter, getDesktopModules, profileDependencies);
  const selections = new Map<
    string,
    { kind: "image" | "video"; path: string; name: string; expiresAt: number }
  >();
  let desktopModulesPromise: Promise<DesktopModules | null> | null = null;
  let doctorEpoch = 0;
  let inFlightDoctor: { epoch: number; promise: Promise<{ report: Record<string, unknown>; text: string }> } | null = null;
  let cachedDoctor: { epoch: number; at: number; data: { report: Record<string, unknown>; text: string } } | null = null;
  let previewPathIndex = new Map<string, string | null>();
  let previewIndexAt = 0;
  const PREVIEW_INDEX_TTL_MS = 10_000;

  function invalidatePreviewIndex() {
    previewPathIndex.clear();
    previewIndexAt = 0;
  }

  function currentHostRootOverride(): string | undefined {
    return adapter.store?.paths?.root || adapter.dataRoot || undefined;
  }

  function profileDependencies(desktop: DesktopModules, targetHost?: ControlCenterHostId) {
    if (targetHost !== adapter.host || (!adapter.store && !adapter.dataRoot)) return {};
    return {
      openStore: (h: string) => h === adapter.host && adapter.store
        ? adapter.store
        : desktop.openLibrary(h, h === adapter.host ? adapter.dataRoot : undefined),
    };
  }

  function getDesktopModules() {
    if (!desktopModulesPromise) {
      const loader = typeof adapter.loadDesktopModules === "function"
        ? adapter.loadDesktopModules
        : () => loadDesktopModules(adapter.desktopSrcDir);
      desktopModulesPromise = loader()
        .then((mod) => {
          if (!mod) desktopModulesPromise = null;
          return mod;
        })
        .catch(() => {
          desktopModulesPromise = null;
          return null;
        });
    }
    return desktopModulesPromise;
  }

  function pruneSelections() {
    const now = Date.now();
    for (const [key, item] of selections) {
      if (item.expiresAt <= now) selections.delete(key);
    }
    while (selections.size > 16) {
      const oldest = selections.keys().next().value;
      if (oldest) selections.delete(oldest);
      else break;
    }
  }

  async function listRows(scope: "current" | "all"): Promise<InternalThemeRow[]> {
    const live = adapter.listCurrentHostThemes
      ? await adapter.listCurrentHostThemes().catch(() => null)
      : null;
    const currentRoot = currentHostRootOverride();
    if (scope === "current") {
      return readHostRows(adapter.host, live, currentRoot);
    }
    const all: InternalThemeRow[] = [];
    for (const host of ALL_HOSTS) {
      const rows = await readHostRows(
        host,
        host === adapter.host ? live : null,
        host === adapter.host ? currentRoot : undefined,
      ).catch(() => []);
      all.push(...rows);
    }
    return all;
  }

  async function handle(
    rawRequest: Record<string, unknown>,
    callCtx?: { signal?: AbortSignal; pickMedia?: ControlCenterHostAdapter["pickMedia"]; attachPreviewFile?: (filePath: string, inputId: string) => Promise<boolean> },
  ): Promise<Record<string, unknown>> {
    const pickMedia = callCtx?.pickMedia ?? adapter.pickMedia;
    const action = typeof rawRequest.action === "string" ? rawRequest.action : "";
    const payload =
      rawRequest.payload && typeof rawRequest.payload === "object" && !Array.isArray(rawRequest.payload)
        ? (rawRequest.payload as Record<string, unknown>)
        : {};

    try {
      // Omission means this host. A stale/invalid explicit target must never mutate it.
      if (["apply", "edit", "delete", "relink", "snapshots", "recover", "repair"].includes(action)
          && Object.hasOwn(payload, "host") && !isHostId(payload.host)) {
        return { ok: false, error: "未知宿主，未执行操作。" };
      }
      // The DSH HTTP bridge can display other hosts, but cannot administer them.
      if (adapter.host === "dsh" && (
        (action === "repair" && (payload.host !== "dsh" || payload.action === "install-all")) ||
        (["edit", "relink", "recover"].includes(action) && payload.host && payload.host !== "dsh")
      )) return { ok: false, error: "请在目标宿主内执行此操作。" };
      if (action === "library") {
        const scope = payload.scope === "all" ? "all" : "current";
        const rows = await listRows(scope);
        previewPathIndex = new Map(rows.map((row) => [`${row.item.host}:${row.item.id}`, row.previewPath]));
        previewIndexAt = Date.now();
        const themes = rows.map((row) => row.item).sort((a, b) => {
          if (a.host === adapter.host && b.host !== adapter.host) return -1;
          if (b.host === adapter.host && a.host !== adapter.host) return 1;
          if (a.current !== b.current) return a.current ? -1 : 1;
          if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
          if (a.builtin !== b.builtin) return a.builtin ? 1 : -1;
          return (b.lastUsedAt || b.savedAt).localeCompare(a.lastUsedAt || a.savedAt);
        });
        const current = themes.find((t) => t.host === adapter.host && t.current);
        return {
          ok: true,
          currentHost: adapter.host,
          scope,
          themes,
          activeThemeId: current?.id ?? null,
          supportsSnapshots: adapter.host === "codex" || adapter.host === "dsh",
        };
      }

      if (action === "preview") {
        const host = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: true, mode: "unavailable" };
        let preview: { filePath: string; mime: string; size: number } | null = null;
        const indexKey = `${host}:${themeId}`;
        if (previewIndexAt > 0 && Date.now() - previewIndexAt < PREVIEW_INDEX_TTL_MS && previewPathIndex.has(indexKey)) {
          const indexedPath = previewPathIndex.get(indexKey);
          if (indexedPath && path.isAbsolute(indexedPath) && !/^[\\/]{2}/.test(indexedPath)) {
            const validated = await validateImageFile(indexedPath, { mode: "fast" }).catch(() => null);
            if (validated && (!(host === "codex" || host === "dsh") || validated.size > 128)) {
              preview = {
                filePath: validated.filePath,
                mime: validated.mime || "image/png",
                size: validated.size,
              };
            }
          }
        } else {
          const live = host === adapter.host && adapter.listCurrentHostThemes
            ? await adapter.listCurrentHostThemes().catch(() => null)
            : null;
          const previewRoot = host === adapter.host ? currentHostRootOverride() : undefined;
          preview = await resolveControlCenterPreviewFile(host, themeId, live, {
            ...(previewRoot ? { root: previewRoot } : {}),
          });
        }
        if (!preview) return { ok: true, mode: "unavailable" };
        if (preview.size <= MAX_INLINE_PREVIEW_BYTES) {
          const buf = await fsp.readFile(preview.filePath);
          return {
            ok: true,
            mode: "data-url",
            dataUrl: `data:${preview.mime};base64,${buf.toString("base64")}`,
          };
        }
        const attachPreview = callCtx?.attachPreviewFile ?? adapter.attachPreviewFile;
        const token = payload.deliveryId;
        if (attachPreview && typeof token === "string" && /^[0-9a-f]{32}$/.test(token)) {
          const attached = await attachPreview(preview.filePath, "beauticode-cc-preview-" + token).catch(() => false);
          if (attached) return { ok: true, mode: "file-input" };
        }
        return { ok: true, mode: "unavailable" };
      }

      if (action === "apply") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        if (targetHost === adapter.host) {
          return await adapter.applyCurrentHostTheme({ themeId });
        }
        const rows = await readHostRows(targetHost);
        const found = rows.find((row) => row.item.id === themeId);
        if (!found || !found.mediaPath || found.item.type === "scene") {
          return { ok: false, error: "该跨宿主主题缺少可用的本地媒体文件。" };
        }
        return await adapter.applyCurrentHostTheme({
          sourceHost: targetHost,
          filePath: found.mediaPath,
          mediaType: found.item.type,
          name: found.item.name,
        });
      }

      if (action === "pick") {
        const kind = payload.kind === "video" ? "video" : "image";
        if (!pickMedia) {
          return { ok: false, error: "当前宿主暂未启用内置文件选择器。" };
        }
        const picked = await pickMedia(kind);
        if (picked.cancelled) return { ok: true, cancelled: true };
        pruneSelections();
        const selectionId = crypto.randomUUID();
        const fileName = picked.name || path.basename(picked.path);
        const suggestedName = path.parse(fileName).name.slice(0, 80) || "新主题";
        selections.set(selectionId, {
          kind,
          path: picked.path,
          name: fileName,
          expiresAt: Date.now() + SELECTION_TTL_MS,
        });
        return { ok: true, selectionId, fileName, suggestedName };
      }

      if (action === "import-selected") {
        invalidatePreviewIndex();
        pruneSelections();
        const selectionId = typeof payload.selectionId === "string" ? payload.selectionId.trim() : "";
        const themeName = typeof payload.themeName === "string" ? payload.themeName.trim() : "";
        const selected = selections.get(selectionId);
        if (!selected) return { ok: false, error: "文件选择令牌已过期，请重新选择。" };
        if (!themeName || themeName.length > MAX_IMPORT_NAME || INVALID_IMPORT_CHARACTER.test(themeName)) {
          return { ok: false, error: "主题名称无效。" };
        }
        selections.delete(selectionId);
        if (adapter.importLocalMedia) {
          return await adapter.importLocalMedia({
            kind: selected.kind,
            filePath: selected.path,
            themeName,
          });
        }
        return await adapter.applyCurrentHostTheme({
          filePath: selected.path,
          mediaType: selected.kind,
          name: themeName,
        });
      }

      if (action === "clear") {
        invalidatePreviewIndex();
        return await adapter.clearBackground();
      }

      if (action === "edit") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        const patch = validatePatch(payload);
        if (targetHost === adapter.host && adapter.editCurrentHostTheme) {
          return await adapter.editCurrentHostTheme(themeId, patch);
        }
        if (targetHost === "codex" || targetHost === "dsh") {
          const hostStore = targetHost === adapter.host ? adapter.store : undefined;
          const hostRoot = targetHost === adapter.host ? adapter.dataRoot : undefined;
          await editBackgroundStoreThemeMeta(targetHost, themeId, patch, {
            ...(hostStore ? { store: hostStore } : {}),
            ...(hostRoot ? { root: hostRoot } : {}),
          });
          return { ok: true, message: "已更新主题信息。" };
        }
        return { ok: false, error: `请在 ${HOST_LABELS[targetHost]} 客户端内编辑该宿主主题。` };
      }

      if (action === "delete") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        if (targetHost === adapter.host && adapter.deleteCurrentHostTheme) {
          return await adapter.deleteCurrentHostTheme(themeId);
        }
        return { ok: false, error: `请切换到 ${HOST_LABELS[targetHost]} 客户端内删除该宿主主题。` };
      }

      if (action === "relink") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const themeId = typeof payload.themeId === "string" ? payload.themeId.trim() : "";
        const kind = payload.kind === "video" ? "video" : "image";
        if (!themeId) return { ok: false, error: "主题 ID 无效。" };
        if (targetHost === adapter.host && pickMedia && adapter.relinkCurrentHostTheme) {
          const picked = await pickMedia(kind);
          if (picked.cancelled) return { ok: true, cancelled: true, message: "已取消重新关联。" };
          return await adapter.relinkCurrentHostTheme(themeId, picked.path);
        }
        const desktop = await getDesktopModules();
        if (!desktop) return { ok: false, error: "未检测到 beauticode-desktop 模块，暂无法重新关联。" };
        const result = await desktop.executeRepairAction({
          action: "pick-relink",
          host: targetHost,
          id: themeId,
          kind,
        }, {
          ...profileDependencies(desktop, targetHost),
          ...(targetHost === adapter.host && pickMedia ? { pickMedia } : {}),
        });
        if (result.ok !== true || !result.reapplyRequired || targetHost !== adapter.host) return result;
        // The saved file has already changed. Retrying uses Apply, not another picker.
        try {
          const applied = await adapter.applyCurrentHostTheme({ themeId });
          if (applied.ok) return { ...result, reapplyRequired: false, message: "已重新关联并应用当前壁纸。" };
        } catch { /* A disconnected client can retry from its library. */ }
        return { ...result, ok: false, error: "主题文件已更新，但当前壁纸加载失败。请在主题库中重新应用。" };
      }

      if (action === "snapshots") {
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        if (targetHost !== "codex" && targetHost !== "dsh") {
          return { ok: true, supported: false, snapshots: [] };
        }
        const desktop = await getDesktopModules();
        if (!desktop) return { ok: true, supported: false, snapshots: [] };
        const hostStore = targetHost === adapter.host && adapter.store
          ? adapter.store
          : desktop.openLibrary(
              targetHost,
              targetHost === adapter.host && adapter.dataRoot ? adapter.dataRoot : undefined,
            );
        const raw = typeof desktop.listRecoverySnapshots === "function"
          ? await desktop.listRecoverySnapshots(hostStore)
          : await desktop.recoverDeleted(hostStore, {}).catch(() => []);
        const snapshots = Array.isArray(raw)
          ? raw
          : (raw && typeof raw === "object" && Array.isArray((raw as { snapshots?: unknown }).snapshots))
            ? (raw as { snapshots: unknown[] }).snapshots
            : [];
        return { ok: true, supported: true, snapshots };
      }

      if (action === "recover") {
        invalidatePreviewIndex();
        const targetHost = isHostId(payload.host) ? payload.host : adapter.host;
        const snapshot = typeof payload.snapshot === "string" ? payload.snapshot.trim() : "";
        if (!snapshot) return { ok: false, error: "缺少恢复快照名称。" };
        const desktop = await getDesktopModules();
        if (!desktop) return { ok: false, error: "未检测到 beauticode-desktop 恢复模块。" };
        return await desktop.executeRepairAction(
          {
            action: "recover",
            host: targetHost,
            snapshot,
          },
          profileDependencies(desktop, targetHost),
        );
      }

      if (action === "doctor") {
        const force = payload.force === true;
        if (!force && cachedDoctor && Date.now() - cachedDoctor.at < 15_000) {
          return { ok: true, ...cachedDoctor.data };
        }
        let executeDoctor: () => Promise<Record<string, unknown>>;
        if (typeof adapter.runDoctorCli === "function") {
          executeDoctor = adapter.runDoctorCli;
        } else {
          const srcDir = resolveDesktopPackageSrcDir(adapter.desktopSrcDir);
          const cliPath = resolveDesktopCliBin(srcDir);
          if (!cliPath) {
            const pkgName = process.platform === "linux" ? "beauticode-linux" : "beauticode-desktop";
            return {
              ok: false,
              error: `未检测到 ${pkgName} 诊断组件，请通过 ${pkgName} all install 安装完整包。`,
            };
          }
          executeDoctor = () => runDoctorCliAsync(cliPath);
        }
        // Always run doctor asynchronously in a child process so host guardian
        // event loops never freeze on synchronous health probes.
        // On force=true (e.g. post-repair refresh), never reuse a pre-existing
        // in-flight probe started before the mutation; guard cache writes by epoch
        // so an older slower probe can never overwrite a newer report.
        if (!force && inFlightDoctor) {
          const data = await inFlightDoctor.promise;
          return { ok: true, ...data };
        }
        const epoch = ++doctorEpoch;
        const run = executeDoctor()
          .then((report) => {
            const data = { report, text: formatDoctorMarkdownFallback(report) };
            if (!cachedDoctor || epoch >= cachedDoctor.epoch) {
              cachedDoctor = { epoch, at: Date.now(), data };
            }
            return data;
          })
          .finally(() => {
            if (inFlightDoctor?.epoch === epoch) {
              inFlightDoctor = null;
            }
          });
        inFlightDoctor = { epoch, promise: run };
        const data = await run;
        return { ok: true, ...data };
      }

      if (action === "repair" || action === "repair-status") return await repair(action, payload);
      if (action === "online-catalog" || action === "online-install") {
        return await runOnlineAction(adapter, action, payload, invalidatePreviewIndex, callCtx?.signal);
      }
      return { ok: false, error: "未知的控制中心操作。" };
    } catch (error) {
      return {
        ok: false,
        error: sanitizeControlCenterError(error),
      };
    }
  }

  return { handle };
}
