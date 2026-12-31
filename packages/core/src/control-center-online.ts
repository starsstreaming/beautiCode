import { isSafeSkinId } from "./skin-catalog.js";
import type { SkinCatalogQuery } from "./skin-source.js";
import { ONLINE_TIMEOUT_MS, ONLINE_INSTALL_TIMEOUT_MS, sanitizeControlCenterError, type ControlCenterHostAdapter } from "./control-center-contract.js";

export async function runOnlineAction(adapter: ControlCenterHostAdapter, action: string,
  payload: Record<string, unknown>, invalidatePreviewIndex: () => void, requestSignal?: AbortSignal): Promise<Record<string, unknown>> {
  if (action === "online-catalog") {
    if (!adapter.onlineCatalog) {
      return { ok: false, error: "外部皮肤站当前未启用，不影响本地「我的主题库」使用。" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ONLINE_TIMEOUT_MS);
    try {
      const query: SkinCatalogQuery = {};
      if (typeof payload.q === "string" && payload.q.trim()) query.q = payload.q.trim();
      if (payload.type === "image" || payload.type === "video") query.type = payload.type;
      const res = await adapter.onlineCatalog(query, controller.signal);
      if (res.ok === false) {
        return {
          ok: false,
          error: res.error || "外部皮肤站（hnnulwh.cn）暂不可达，不影响本地主题库使用。",
        };
      }
      return {
        ok: true,
        skins: Array.isArray(res.skins) ? res.skins : [],
        url: res.url || "",
        canInstall: Boolean(adapter.onlineInstall),
      };
    } catch {
      return {
        ok: false,
        error: "外部皮肤站（hnnulwh.cn）连接超时或服务器暂不可达，不影响本地「我的主题库」使用。",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (action === "online-install") {
    invalidatePreviewIndex();
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    if (!id || !isSafeSkinId(id)) return { ok: false, error: "皮肤 ID 无效。" };
    if (!adapter.onlineInstall) return { ok: false, error: "外部皮肤安装暂不可用。" };
    const timeoutMs = Number.isFinite(adapter.onlineInstallTimeoutMs) && (adapter.onlineInstallTimeoutMs ?? 0) > 0
      ? Number(adapter.onlineInstallTimeoutMs)
      : ONLINE_INSTALL_TIMEOUT_MS;
    const controller = new AbortController();
    const signal = requestSignal ? AbortSignal.any([controller.signal, requestSignal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error("操作超时。")), timeoutMs);
    try {
      return await adapter.onlineInstall(id, signal);
    } catch (error) {
      const structured = error && typeof error === "object"
        ? (error as {
            applied?: unknown;
            rolledBack?: unknown;
            pendingVerify?: unknown;
            recoveryPending?: unknown;
            commitState?: unknown;
            phase?: unknown;
          })
        : null;
      if (structured?.applied === true) {
        return {
          ok: false,
          status: "applied-unconfirmed",
          applied: true,
          rolledBack: false,
          pendingVerify: false,
          ...(structured.recoveryPending === true ? { recoveryPending: true } : {}),
          error: sanitizeControlCenterError(
            error,
            "新皮肤已应用到宿主，但后续确认或连接中断；已保留新文件，请刷新确认当前背景。",
          ),
        };
      }
      if (
        structured?.phase === "apply-unknown" ||
        structured?.commitState === "unknown-pending" ||
        structured?.pendingVerify === true
      ) {
        return {
          ok: false,
          status: structured?.phase === "cleanup-failed"
            ? "cleanup-failed"
            : structured?.phase === "restore-failed"
              ? "restore-failed"
              : "unknown-pending",
          applied: false,
          rolledBack: false,
          pendingVerify: true,
          recoveryPending: structured?.recoveryPending !== false,
          error: sanitizeControlCenterError(
            error,
            "皮肤应用状态未确认，已保留文件以避免背景失效，请刷新或重连后核实当前背景。",
          ),
        };
      }
      if (
        structured?.phase === "restore-failed" ||
        structured?.phase === "cleanup-failed" ||
        structured?.recoveryPending === true
      ) {
        return {
          ok: false,
          status: String(structured.phase || "recovery-pending"),
          applied: false,
          rolledBack: false,
          pendingVerify: true,
          recoveryPending: true,
          error: sanitizeControlCenterError(
            error,
            "外部皮肤安装未完成且自动恢复受阻，已保留备份与恢复记录，请稍后核实。",
          ),
        };
      }
      if (controller.signal.aborted) {
        // Only report rollback/unchanged when download phase aborted before touching target
        // or rollback was explicitly confirmed; never claim unchanged for unknown apply state!
        const confirmedRollback =
          structured?.rolledBack === true || structured?.phase === "download";
        if (confirmedRollback) {
          return {
            ok: false,
            status: "rolled-back",
            applied: false,
            rolledBack: true,
            pendingVerify: false,
            error: "下载外部皮肤超时，原背景保持不变，请稍后重试。",
          };
        }
        return {
          ok: false,
          status: "unknown-pending",
          applied: false,
          rolledBack: false,
          pendingVerify: true,
          recoveryPending: true,
          error: "皮肤安装等待超时且状态未确认，已保留文件以避免背景失效，请刷新后核实当前背景。",
        };
      }
      const confirmedRollback = structured?.rolledBack === true;
      return {
        ok: false,
        status: confirmedRollback ? "rolled-back" : "unknown-pending",
        applied: false,
        rolledBack: confirmedRollback,
        pendingVerify: !confirmedRollback,
        ...(confirmedRollback ? {} : { recoveryPending: true }),
        error: sanitizeControlCenterError(
          error,
          confirmedRollback
            ? "外部皮肤安装失败，原背景保持不变。"
            : "外部皮肤安装中断且结果待核实，已保守保留相关文件，请刷新后确认当前背景。",
        ),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  return {ok:false, error:"未知在线操作。"};
}
