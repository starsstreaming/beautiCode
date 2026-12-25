import path from "node:path";

function xdgDir(env, key, home, fallback) {
  const value = env[key];
  return value && path.isAbsolute(value) ? value : path.join(home, ...fallback);
}

/** Match pluginHome() in integrations/codex-desktop/cli.js, including override precedence. */
export function codexPluginHome({ env, platform, home }) {
  const local = env.LOCALAPPDATA || env.BEAUTICODE_DATA_ROOT;
  if (local) return path.join(local, "beautiCode", "codex-plugin");
  if (platform === "linux") return path.join(xdgDir(env, "XDG_DATA_HOME", home, [".local", "share"]), "beautiCode", "codex-plugin");
  return path.join(home, ".beauticode", "codex-plugin");
}

function joinWinPath(base, ...parts) {
  if (process.platform !== "win32" && typeof base === "string" && base.startsWith("/")) {
    return path.posix.join(base, ...parts);
  }
  return path.win32.join(base, ...parts);
}

function windowsExecutableCandidates(host, env, home) {
  const local = env.LOCALAPPDATA || joinWinPath(home, "AppData", "Local");
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  if (host === "codex") return [
    joinWinPath(local, "Programs", "ChatGPT", "ChatGPT.exe"),
    joinWinPath(local, "Programs", "chatgpt", "ChatGPT.exe"),
    joinWinPath(local, "Programs", "Codex", "Codex.exe"),
    joinWinPath(local, "Programs", "codex", "Codex.exe"),
    joinWinPath(local, "OpenAI", "Codex", "Codex.exe"),
    joinWinPath(local, "OpenAI", "ChatGPT", "ChatGPT.exe"),
    joinWinPath(local, "Codex", "app", "Codex.exe"),
    joinWinPath(programFiles, "Codex", "Codex.exe"),
    joinWinPath(programFiles, "ChatGPT", "ChatGPT.exe"),
    joinWinPath(programFilesX86, "ChatGPT", "ChatGPT.exe"),
  ];
  if (host === "workbuddy") return [
    joinWinPath(local, "Programs", "WorkBuddy", "WorkBuddy.exe"),
    joinWinPath(local, "WorkBuddy", "WorkBuddy.exe"),
    joinWinPath(programFiles, "WorkBuddy", "WorkBuddy.exe"),
    joinWinPath(programFilesX86, "WorkBuddy", "WorkBuddy.exe"),
  ];
  if (host === "cursor") return [
    joinWinPath(local, "Programs", "cursor", "Cursor.exe"),
    joinWinPath(programFiles, "Cursor", "Cursor.exe"),
    joinWinPath(programFilesX86, "Cursor", "Cursor.exe"),
  ];
  if (host === "doubao") return [
    // Pre-install detection runs before the desktop adapter is loaded.
    joinWinPath(local, "Doubao", "Application", "app", "Doubao.exe"),
    joinWinPath(local, "Doubao", "Application", "Doubao.exe"),
    joinWinPath(local, "Doubao", "Doubao.exe"),
    joinWinPath(local, "Programs", "Doubao", "Doubao.exe"),
    joinWinPath(programFiles, "Doubao", "Doubao.exe"),
    "D:\\Doubao\\app\\Doubao.exe",
  ];
  if (host === "doubaowork") return [
    joinWinPath(local, "DoubaoWork", "Application", "app", "DoubaoWork.exe"),
  ];
  return [];
}

/** Mirrors the adapters' Linux executable candidates (deb/rpm/opt and per-user installs). */
function linuxExecutableCandidates(host, env, home) {
  const data = xdgDir(env, "XDG_DATA_HOME", home, [".local", "share"]);
  if (host === "codex") return [
    "/usr/lib/chatgpt/ChatGPT", "/opt/ChatGPT/ChatGPT", "/opt/chatgpt/ChatGPT",
    "/usr/lib/codex/Codex", "/opt/Codex/Codex",
    path.join(data, "chatgpt", "ChatGPT"), path.join(home, ".local", "opt", "ChatGPT", "ChatGPT"),
  ];
  if (host === "workbuddy") return [
    "/opt/WorkBuddy/workbuddy", "/opt/workbuddy/workbuddy", "/usr/lib/workbuddy/workbuddy",
    path.join(data, "WorkBuddy", "workbuddy"),
  ];
  if (host === "cursor") return [
    ...(env.BEAUTICODE_CURSOR_EXECUTABLE ? [env.BEAUTICODE_CURSOR_EXECUTABLE] : []),
    "/usr/share/cursor/cursor", "/opt/Cursor/cursor", "/opt/cursor/cursor",
    path.join(data, "cursor", "cursor"), path.join(home, "Applications", "cursor", "cursor"),
  ];
  return [];
}

export { linuxExecutableCandidates, windowsExecutableCandidates, xdgDir };
