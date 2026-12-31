import fs from "node:fs";
import { probeCursorCdpRestriction, inspectDoctorFiles } from "./doctor-files.mjs";

const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const messages = {
  UNSUPPORTED: ["当前系统或 Node.js 版本不受支持。", "请使用支持该客户端的系统和 Node.js 22 或更新版本。"],
  CLIENT_CDP_DISABLED: ["当前安装的客户端官方正式版已禁用 --remote-debugging-port 调试开关，无法通过 CDP 注入背景。", "此为客户端自身构建限制，无需重复配置；请等待官方或插件形态支持。"],
  NOT_INSTALLED: ["未检测到客户端。", "如已安装，请检查安装目录或系统注册信息。"],
  NOT_CONFIGURED: ["尚未检测到 beautiCode 接线。", "确认客户端已安装后，按文档执行该宿主的 install。"],
  RUNTIME_MISSING: ["缺少包内组件或已安装的运行时。", "核对安装包完整性，再为该宿主重新执行 install。"],
  RUNTIME_DIFFERENT: ["当前运行时和包内关键文件不同。", "核对所用版本，升级后重新执行该宿主的 install。"],
  CONFIG_INVALID: ["运行时指针、主题配置或插件接线异常。", "备份配置，检查权限、插件链接和配置格式。"],
  MEDIA_MISSING: ["已保存的壁纸文件不存在。", "恢复原文件，或在背景面板中重新选择。"],
  MEDIA_FAILED: ["媒体为空或尚未成功加载。", "等待加载完成后重试，持续失败时检查文件格式和可读性。"],
  NOT_RUNNING: ["客户端尚未启动。", "打开客户端，等主窗口加载完成后复查。"],
  GUARDIAN_FAILED: ["未确认守护进程正常运行。", "检查启动项和权限，必要时重新执行该宿主的 install。"],
  STARTING: ["客户端已运行，尚未连接调试端口。", "等待启动完成，仍未连接时检查背景版启动方式。"],
  HOST_STARTUP_FAILED: ["WorkBuddy 显示启动失败，主界面暂时无法操作。", "确认没有进行中的任务后，使用 WorkBuddy 窗口中的重启按钮，启动完成后复查。"],
  UI_CHANGED: ["界面锚点与适配规则不符。", "检查客户端版本和适配更新，持续异常时附上诊断报告。"],
  INJECTION_FAILED: ["未检测到完整的背景组件。", "等待页面恢复后重试，检查守护和版本兼容性。"],
  RESTORE_FAILED: ["已保存壁纸，但页面尚未恢复媒体。", "等待恢复完成，必要时在背景面板重新选择。"],
  OCCLUDED: ["媒体不可见或检测到不透明遮挡。", "检查面板透明度和客户端更新，仍被遮挡时反馈版本。"],
  CLEARED: ["已主动清除壁纸，页面无媒体。", "无需修复，可随时重新选择背景。"],
  NO_BACKGROUND: ["页面未选择壁纸。", "如需壁纸，请在背景面板选择。"],
  UNVERIFIED: ["现有证据不足以确认壁纸显示。", "查看主窗口实际效果，加载完成后复查。"],
  OK: ["已检测到加载且可见的媒体，未发现已知遮挡。", "无需操作。探针无法排除所有遮挡。"],
};

const states = ["not-installed", "waiting-for-launch", "guardian-not-ready", "host-ambiguous",
  "cdp-missing", "entry-missing", "partial-injection", "host-ui-updated", "host-starting", "host-startup-failed", "anchor-text-mismatch",
  "ready", "no-background", "media-not-ready", "presentation-unverified", "injected-but-occluded",
  "probe-failed", "probe-invalid-response", "probe-timeout", "not-checked", "plugin-wired", "conflict"];
const allowed = (value, values) => values.includes(value) ? value : "unknown";
const flag = value => typeof value === "boolean" ? value : null;

// Never merge raw probes, exception messages, process identifiers, paths or selectors into reports.
function evidenceFor(health) {
  return {
    state: allowed(health.state, states),
    guardian: allowed(health.guardian, ["running", "stopped", "not-running", "not-applicable"]),
    client: allowed(health.client, ["running", "closed", "ambiguous"]),
    cdp: allowed(health.cdp, ["connected", "missing", "wrong-host"]),
    anchor: flag(health.anchor),
    entry: flag(health.entry) ?? allowed(health.entry, ["visible", "not-mounted", "offscreen"]),
    style: flag(health.style), stage: flag(health.stage),
    selected: flag(health.selected), media: flag(health.media),
    mediaVisible: flag(health.mediaVisible), occluded: flag(health.occluded),
    opaqueSelectorCount: Array.isArray(health.opaqueSelectors) ? health.opaqueSelectors.length : null,
    unverifiable: flag(health.unverifiable),
  };
}

export function classifyDoctor(e) {
  if (!e.supported) return "UNSUPPORTED";
  if (e.bundleReady === false) return "RUNTIME_MISSING";
  if (e.state === "conflict" || e.runtime === "invalid" || e.theme === "invalid") return "CONFIG_INVALID";
  if (e.detected === false) return "NOT_INSTALLED";
  if (e.cdpBlockedByClient === true) return "CLIENT_CDP_DISABLED";
  if (e.configured === false) return "NOT_CONFIGURED";
  if (e.runtime === "missing") return "RUNTIME_MISSING";
  if (e.theme === "missing") return "MEDIA_MISSING";
  if (e.theme === "invalid-media") return "MEDIA_FAILED";
  if (e.state.startsWith("probe-")) return "UNVERIFIED";
  if (e.state === "guardian-not-ready" || ["stopped", "not-running"].includes(e.guardian)) return "GUARDIAN_FAILED";
  if (e.client === "closed" || e.state === "waiting-for-launch") return "NOT_RUNNING";
  if (e.client !== "running" || e.guardian !== "running") return "UNVERIFIED";
  if (e.cdp === "wrong-host") return "UNVERIFIED";
  if (e.state === "cdp-missing" || e.cdp === "missing") return "STARTING";
  if (e.cdp !== "connected") return "UNVERIFIED";
  if (e.state === "host-starting") return "STARTING";
  if (e.state === "host-startup-failed") return "HOST_STARTUP_FAILED";
  if (["host-ui-updated", "anchor-text-mismatch"].includes(e.state) || e.anchor === false) return "UI_CHANGED";
  if (["entry-missing", "partial-injection"].includes(e.state) || ["not-mounted", "offscreen"].includes(e.entry) ||
      e.entry === false) return "INJECTION_FAILED";
  if (e.selected === false || e.state === "no-background") {
    if (e.theme === "present") return "RESTORE_FAILED";
    if (e.runtime === "different") return "RUNTIME_DIFFERENT";
    if (e.runtime !== "matched" || e.theme === "unknown") return "UNVERIFIED";
    return e.theme === "cleared" ? "CLEARED" : "NO_BACKGROUND";
  }
  if (e.style === false || e.stage === false) return "INJECTION_FAILED";
  if (e.state === "media-not-ready" || (e.media === false && e.unverifiable === false)) return "MEDIA_FAILED";
  if (e.state === "injected-but-occluded" || e.occluded === true || (e.media && e.mediaVisible === false)) return "OCCLUDED";
  if (e.runtime === "different") return "RUNTIME_DIFFERENT";
  if (e.runtime === "matched" && e.cdp === "connected" && e.state === "presentation-unverified" &&
      (e.entry === true || e.entry === "visible") &&
      [e.anchor, e.style, e.stage, e.selected, e.media, e.mediaVisible].every(v => v === true) &&
      e.occluded === false && e.unverifiable === false && ["present", "default"].includes(e.theme)) return "OK";
  return "UNVERIFIED";
}

function finding(host, evidence) {
  const code = classifyDoctor(evidence);
  const [reason, advice] = messages[code];
  const actionRequired = !["OK", "CLEARED", "NO_BACKGROUND", "UNVERIFIED", "CLIENT_CDP_DISABLED"].includes(code);
  const updateRecommended = ["RUNTIME_DIFFERENT", "UI_CHANGED"].includes(code) || evidence.runtime === "different";
  return { host, code, reason, advice, actionRequired, updateRecommended, evidence };
}

export function createDoctor({ hosts, defaultOptions, getHostStatus, detectHostAvailability, runHostHealth }) {
  return async function runDoctor(host, options = {}) {
    if (host && !hosts.includes(host)) throw new Error("未知诊断宿主。");
    const resolved = defaultOptions(options);
    const nodeSupported = Number(process.versions.node.split(".")[0]) >= 22;
    const results = [];
    for (const target of host ? [host] : hosts) {
      const e = { supported: nodeSupported, ...evidenceFor({}) };
      try {
        const detection = detectHostAvailability(target, resolved);
        e.supported &&= detection.reason !== "unsupported-platform";
        if (e.supported) {
          const status = getHostStatus(target, resolved);
          e.detected = detection.available;
          e.configured = status.installed;
          e.bundleReady = status.runtimeReady;
          e.missingComponents = status.missingRuntime.length;
          if (e.configured) Object.assign(e, inspectDoctorFiles(target, resolved));
          if (target === "cursor" && e.detected) Object.assign(e, probeCursorCdpRestriction(resolved));
          if (e.runtime === "matched") e.matchingPackageVersion = version;
          if (e.bundleReady && (e.configured || target === "dsh")) {
            const health = await runHostHealth(target, options);
            Object.assign(e, evidenceFor(health));
            if (typeof health.reason === "string" && /^probe-(timeout|failed):/.test(health.reason)) {
              e.state = health.reason.split(":")[0];
            }
            if (e.cdp === "connected" && e.cdpBlockedByClient === true) {
              e.cdpBlockedByClient = false;
            }
          }
        }
      } catch {
        e.state = "probe-failed";
      }
      results.push(finding(target, e));
    }
    return { schema: "beauticode.doctor/v1", platform: resolved.platform, node: process.versions.node,
      nodeSupported, version, hosts: results };
  };
}

export function formatDoctor(report, format) {
  if (format === "json") return JSON.stringify(report, null, 2);
  const md = format === "markdown";
  const lines = [(md ? "# " : "") + "beautiCode Doctor " + report.version + " · " + report.platform + " · Node " + report.node];
  for (const row of report.hosts) {
    const facts = Object.entries(row.evidence).filter(([, v]) => v !== null && v !== "unknown")
      .map(([key, value]) => key + "=" + value).join(" ");
    lines.push("", (md ? "## " : "") + row.host + " [" + row.code + "]", row.reason,
      "建议 " + row.advice, "需要操作 " + (row.actionRequired ? "是" : "否") + " · 建议检查更新 " + (row.updateRecommended ? "是" : "否"),
      "证据 " + facts);
  }
  return lines.join(md ? "  \n" : "\n");
}

export function doctorExitCode(report) {
  return report.hosts.every(row => ["OK", "CLEARED", "NO_BACKGROUND"].includes(row.code)) ? 0 : 1;
}
