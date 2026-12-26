import { HOSTS } from "./index.mjs";

const INSTALL_READY_CODES = new Set(["OK", "CLEARED", "NO_BACKGROUND"]);
const INSTALL_PENDING_CODES = new Set(["NOT_RUNNING", "STARTING", "UNVERIFIED"]);
const INSTALL_BLOCKED_CODES = new Set(["CLIENT_CDP_DISABLED"]);
const INSTALL_SKIPPED_CODES = new Set(["NOT_INSTALLED", "UNSUPPORTED"]);
const INSTALL_FAILURE_CODES = new Set([
  "GUARDIAN_FAILED",
  "INJECTION_FAILED",
  "RUNTIME_MISSING",
  "RUNTIME_DIFFERENT",
  "CONFIG_INVALID",
  "UI_CHANGED",
  "OCCLUDED",
  "NOT_CONFIGURED",
  "MEDIA_MISSING",
  "MEDIA_FAILED",
  "RESTORE_FAILED",
]);


/**
 * Evaluate structured post-install Doctor diagnosis for one host without
 * parsing stderr text. Never claims the guardian is ready unless structured
 * evidence confirms healthy/ready state.
 */
export function classifyHostInstallOutcome(host, diagnosis) {
  const rows = Array.isArray(diagnosis?.hosts) ? diagnosis.hosts : [];
  const row = rows.find((item) => item && item.host === host) || null;
  if (!row || typeof row.code !== "string") {
    return {
      ok: true,
      status: "installed-pending-verify",
      guardianReady: false,
      pendingVerify: true,
      message: "已完成安装配置，守护与宿主状态待复查。",
    };
  }
  const code = row.code;
  if (INSTALL_READY_CODES.has(code)) {
    return {
      ok: true,
      status: "ready",
      guardianReady: true,
      pendingVerify: false,
      diagnosticCode: code,
      message: "已完成安装配置，守护与宿主状态已就绪。",
    };
  }
  if (INSTALL_PENDING_CODES.has(code)) {
    return {
      ok: true,
      status: "installed-pending-verify",
      guardianReady: false,
      pendingVerify: true,
      diagnosticCode: code,
      message: code === "NOT_RUNNING"
        ? "已完成安装配置，客户端尚未启动，守护接管状态待启动后复查。"
        : "已完成安装配置，守护接管或页面注入状态待复查。",
    };
  }
  if (INSTALL_BLOCKED_CODES.has(code)) {
    const msg = "当前客户端正式版已禁用调试开关（CLIENT_CDP_DISABLED），无法接管背景。";
    return {
      ok: false,
      status: "client-blocked",
      guardianReady: false,
      pendingVerify: false,
      diagnosticCode: code,
      error: msg,
      message: msg,
    };
  }
  if (code === "GUARDIAN_FAILED") {
    const msg = "安装命令已执行，但未确认守护进程正常运行（GUARDIAN_FAILED），请检查旧守护状态或权限后重试。";
    return {
      ok: false,
      status: "guardian-not-ready",
      guardianReady: false,
      pendingVerify: false,
      diagnosticCode: code,
      error: msg,
      message: msg,
    };
  }
  if (INSTALL_FAILURE_CODES.has(code) || INSTALL_SKIPPED_CODES.has(code)) {
    const msg = `安装命令已执行，但诊断仍报告异常（${code}），请查看下方诊断结果。`;
    return {
      ok: false,
      status: "failed",
      guardianReady: false,
      pendingVerify: false,
      diagnosticCode: code,
      error: msg,
      message: msg,
    };
  }
  return {
    ok: true,
    status: "installed-pending-verify",
    guardianReady: false,
    pendingVerify: true,
    diagnosticCode: code,
    message: "已完成安装配置，守护状态待复查。",
  };
}

/**
 * Aggregate post-install Doctor classification for `install-all`.
 * Uses the exact same failure / blocked / pending / ready code sets as single-host
 * classification, filtering only NOT_INSTALLED and UNSUPPORTED into `skippedHosts`.
 */
export function classifyAllInstallOutcome(diagnosis) {
  const rows = Array.isArray(diagnosis?.hosts) ? diagnosis.hosts : [];
  const validRows = rows.filter(
    (row) => row && HOSTS.includes(row.host) && typeof row.code === "string",
  );
  const reportedHosts = new Set(validRows.map((row) => row.host));
  // Doctor all-host evidence must account for each supported host exactly once.
  const incompleteEvidence = validRows.length !== rows.length ||
    validRows.length !== reportedHosts.size || reportedHosts.size !== HOSTS.length;
  const skippedRows = validRows.filter((row) => INSTALL_SKIPPED_CODES.has(row.code));
  const activeRows = validRows.filter((row) => !INSTALL_SKIPPED_CODES.has(row.code));
  const failedRows = activeRows.filter((row) => INSTALL_FAILURE_CODES.has(row.code));
  const blockedRows = activeRows.filter((row) => INSTALL_BLOCKED_CODES.has(row.code));
  const pendingRows = activeRows.filter((row) => INSTALL_PENDING_CODES.has(row.code));
  const unknownRows = activeRows.filter(
    (row) =>
      !INSTALL_FAILURE_CODES.has(row.code) &&
      !INSTALL_BLOCKED_CODES.has(row.code) &&
      !INSTALL_PENDING_CODES.has(row.code) &&
      !INSTALL_READY_CODES.has(row.code),
  );
  const skippedExtra = skippedRows.length > 0 ? { skippedHosts: skippedRows.map((r) => r.host) } : {};

  if (failedRows.length > 0) {
    const msg = "安装命令已执行，但部分客户端守护或组件仍报告异常，请查看下方诊断结果。";
    return {
      ok: false,
      status: "partial-failed",
      guardianReady: false,
      pendingVerify: false,
      failedHosts: failedRows.map((r) => r.host),
      ...(blockedRows.length > 0 ? { blockedHosts: blockedRows.map((r) => r.host) } : {}),
      ...skippedExtra,
      error: msg,
      message: msg,
    };
  }
  if (blockedRows.length > 0) {
    const msg = "部分客户端正式版已禁用调试开关（CLIENT_CDP_DISABLED），无法接管背景，请查看下方诊断结果。";
    return {
      ok: false,
      status: "client-blocked",
      guardianReady: false,
      pendingVerify: false,
      blockedHosts: blockedRows.map((r) => r.host),
      ...(pendingRows.length > 0 ? { pendingHosts: pendingRows.map((r) => r.host) } : {}),
      ...skippedExtra,
      error: msg,
      message: msg,
    };
  }
  if (incompleteEvidence) {
    return {
      ...skippedExtra,
      ok: true,
      guardianReady: false,
      pendingVerify: true,
      status: "installed-pending-verify",
      ...(pendingRows.length > 0 ? { pendingHosts: pendingRows.map((r) => r.host) } : {}),
      ...(unknownRows.length > 0 ? { unknownHosts: unknownRows.map((r) => r.host) } : {}),
      message: "已完成安装，但宿主诊断结果不完整或格式异常，请稍后手动复检。",
    };
  }
  if (activeRows.length === 0) {
    if (skippedRows.length > 0) {
      return {
        ok: true,
        status: "all-skipped",
        guardianReady: false,
        pendingVerify: false,
        ...skippedExtra,
        message: "未检测到本机可配置的受支持客户端，已跳过安装。",
      };
    }
    return {
      ok: true,
      status: "installed-pending-verify",
      guardianReady: false,
      pendingVerify: true,
      message: "已完成安装配置，客户端与守护状态待复查。",
    };
  }
  if (pendingRows.length > 0 || unknownRows.length > 0) {
    return {
      ok: true,
      status: "installed-pending-verify",
      guardianReady: false,
      pendingVerify: true,
      ...(pendingRows.length > 0 ? { pendingHosts: pendingRows.map((r) => r.host) } : {}),
      ...(unknownRows.length > 0 ? { unknownHosts: unknownRows.map((r) => r.host) } : {}),
      ...skippedExtra,
      message: "已完成本机已安装客户端的安装配置，部分客户端守护或启动状态待复查。",
    };
  }
  return {
    ok: true,
    status: "ready",
    guardianReady: true,
    pendingVerify: false,
    ...skippedExtra,
    message: "已完成本机已安装客户端的一键配置，守护已就绪。",
  };
}
