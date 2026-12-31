import fs from "node:fs";
import path from "node:path";
import type { DesktopCdpHostSpec } from "@beauticode/adapter-desktop-cdp";

interface CandidateOptions {
  env?: NodeJS.ProcessEnv;
  readRecord?: () => unknown;
  exists?: (file: string) => boolean;
  realpath?: (file: string) => string;
}

export function cursorExecutableCandidates(options: CandidateOptions = {}): string[] {
  const env = options.env || process.env;
  const localPath = (value: unknown): value is string => typeof value === "string" && /^[a-z]:[\\/]/i.test(value);
  const isCursor = (value: unknown): value is string =>
    localPath(value) && path.win32.basename(value).toLowerCase() === "cursor.exe";
  const local = env.LOCALAPPDATA;
  const readRecord = options.readRecord || (() => {
    if (!localPath(local)) return null;
    const recordPath = path.win32.join(local, "beauticode", "hosts", "cursor", "executable.json");
    return JSON.parse(fs.readFileSync(recordPath, "utf8")) as unknown;
  });
  const exists = options.exists || fs.existsSync;
  const realpath = options.realpath || fs.realpathSync.native;
  const values = new Map<string, string>();
  const add = (candidate: string) => {
    const normalized = path.win32.normalize(candidate);
    const key = normalized.toLowerCase();
    if (!values.has(key)) values.set(key, normalized);
  };
  if (localPath(local)) add(path.win32.join(local, "Programs", "cursor", "Cursor.exe"));
  for (const dir of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (localPath(dir)) add(path.win32.join(dir, "Cursor", "Cursor.exe"));
  }
  try {
    const record = readRecord() as { schema?: unknown; host?: unknown; path?: unknown };
    const candidate = record?.path;
    if (record?.schema === "beauticode.host-executable/v1" && record.host === "cursor" &&
      isCursor(candidate) && exists(candidate)) {
      const canonical = realpath(candidate);
      if (isCursor(canonical)) add(canonical);
    }
  } catch { /* Missing or invalid ownership record is not a process candidate. */ }
  return [...values.values()];
}

/** Official .deb/.rpm installs and common manual/AppImage-extracted layouts. */
export function cursorLinuxExecutableCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || "";
  const values = [
    env.BEAUTICODE_CURSOR_EXECUTABLE || "",
    "/usr/share/cursor/cursor",
    "/opt/Cursor/cursor",
    "/opt/cursor/cursor",
    home ? path.posix.join(home, ".local", "share", "cursor", "cursor") : "",
    home ? path.posix.join(home, "Applications", "cursor", "cursor") : "",
  ];
  return [...new Set(values.filter((value) => path.posix.isAbsolute(value)))];
}

export const CURSOR_CDP_SPEC: DesktopCdpHostSpec = Object.freeze({
  kind: "cursor",
  displayName: "Cursor",
  processName: "Cursor.exe",
  executableCandidates: Object.freeze(cursorExecutableCandidates()),
  linux: Object.freeze({
    executableCandidates: Object.freeze(cursorLinuxExecutableCandidates()),
  }),
  defaultPort: 9341,
  candidatePorts: Object.freeze([9351, 9361, 9371]),
  popupTopInset: 44,
  // Cursor's vscode-file URL embeds the installation directory. Match its
  // stable renderer contract structurally instead of pinning one machine's
  // drive/path.
  targetUrl: "vscode-file://vscode-app/",
  targetRuntimeUrl: "vscode-file://vscode-app/",
  targetIdentity: Object.freeze({
    protocol: "vscode-file:",
    hostname: "vscode-app",
    pathSuffix: "/resources/app/out/vs/code/electron-sandbox/workbench/workbench.html",
    hostEvidence: Object.freeze({
      path: Object.freeze(["/cursor/"]),
      targetText: Object.freeze(["cursor"]),
      browser: Object.freeze(["cursor"]),
    }),
  }),
  mount: "cursor",
  // Cursor's measured agent sidebar places Customize second in header actions.
  // The exact position and label are both required; an upstream reorder fails closed.
  // Cursor 3.2x: header cells are [New Agent, Search, Automations, Customize];
  // Earlier builds put Customize in the second cell. Each match also allows the injected entry right after it (nth-last-child(-n+2)).
  anchorSelector: '[data-action-id="marketplace"][data-sidebar-primary-action], .agent-sidebar-header-actions > .agent-sidebar-cell:nth-child(2):nth-last-child(-n+2), .agent-sidebar-header-actions > .agent-sidebar-cell:nth-child(4):nth-last-child(-n+2)',
  anchorText: "Customize",
  anchorTexts: Object.freeze(["Customize", "自定义", "自訂"]),
  strings: Object.freeze({
    entry: "background",
    title: "Background",
    dim: "Background shadow",
    blur: "Background blur",
    transparency: "Panel transparency",
    sound: "Sound",
    soundOn: "On",
    soundOff: "Off",
    importBackground: "Import background",
    chooseFile: "Choose file",
    savedThemes: "Saved themes",
    choose: "Choose",
    skinCenter: "Skin center",
    open: "Open",
    clearBackground: "Clear background",
    clear: "Clear",
    saveTheme: "Save theme",
    themeNamePlaceholder: "Theme name",
    cancel: "Cancel",
    saveAndApply: "Save and apply",
    nameRequired: "Enter a theme name.",
    noThemes: "No saved themes.",
    close: "Close",
    image: "Image",
    video: "Video",
    missingFile: "The original file is unavailable.",
    unsupportedFile: "Unsupported image or video format.",
    importFailed: "The background could not be loaded.",
    appliedImage: "Image background applied.",
    appliedVideo: "Video background applied.",
  }),
  contract: Object.freeze({
    backdropSelectors: Object.freeze([
      "body > div:has(.agent-panel)",
      "div:has(> .ui-sidebar)",
      ".monaco-workbench",
      ".part.editor",
      ".editor-group-container",
      ".editor-instance",
      ".monaco-editor",
      ".monaco-editor-background",
      ".monaco-editor .margin",
      ".agent-panel",
      ".terminal-outer-container",
      // Cursor 3.2x folder workbench (unified sidebar + agent auxiliary bar).
      ".part.unifiedsidebar",
      ".agent-sidebar",
      ".part.auxiliarybar",
      ".part.editor > .content",
      ".editor-container",
      ".composer-bar",
    ]),
    surfaceSelectors: Object.freeze([
      ".ui-sidebar",
      ".ui-prompt-input__container",
      ".part.sidebar",
      ".part.panel",
      '[role="dialog"]',
    ]),
    flattenSelectors: Object.freeze([
      ".ui-prompt-input__container > *",
      ".part.sidebar > .content",
      ".part.panel > .content",
    ]),
    readingSelectors: Object.freeze(['.agent-panel', '.monaco-editor', '.ui-sidebar', '.part.sidebar', '.part.panel', '.agent-sidebar-header-actions']),
    opaqueSelectors: Object.freeze(['.ui-prompt-input__container']),
  }),
  theme: Object.freeze({
    classElementSelector: '.monaco-workbench',
    highContrastLightClassTokens: Object.freeze(['hc-light']),
    highContrastClassTokens: Object.freeze(["cursor-high-contrast", "hc-black"]),
    darkClassTokens: Object.freeze(["cursor-dark", "vs-dark"]),
    lightClassTokens: Object.freeze(["cursor-light", "vs", "vs-light"]),
    observeAttributes: Object.freeze(["class", "data-theme"]),
  }),
});
