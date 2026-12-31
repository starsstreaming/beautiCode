#!/usr/bin/env node
import { stageWorkspaceRuntime } from "./stage-workspace-runtime.mjs";
import { spawnSync } from "node:child_process";
import { writeArtifactManifest } from "./artifact-manifest.mjs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageCodexPlugin } from "./pack-codex-plugin.mjs";
import { stageDshPlugin } from "./pack-dsh-plugin.mjs";
import { rewriteRuntimeWorkspaceImports } from "./portable-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sourceRoot = path.join(repoRoot, "packages", "beauticode-desktop");
const linuxRoot = path.join(repoRoot, "packages", "beauticode-linux");

export function defaultStageDir() {
  return path.join(repoRoot, "artifacts", "desktop-aggregate");
}

export function defaultLinuxStageDir() {
  return path.join(repoRoot, "artifacts", "linux");
}

function runBuild() {
  const result = spawnSync(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["run", "build"],
    { cwd: repoRoot, stdio: "inherit", shell: process.platform === "win32" },
  );
  if (result.status !== 0) throw new Error("Failed to build the desktop aggregate runtimes.");
}

async function copyTree(fromDir, toDir, filter = () => true) {
  await fsp.mkdir(toDir, { recursive: true });
  for (const entry of await fsp.readdir(fromDir, { withFileTypes: true })) {
    if (!filter(entry.name, entry)) continue;
    const source = path.join(fromDir, entry.name);
    const dest = path.join(toDir, entry.name);
    if (entry.isDirectory()) await copyTree(source, dest, filter);
    else if (entry.isFile()) await fsp.copyFile(source, dest);
  }
}

async function copyText(from, to, rewrite = (value) => value) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.writeFile(to, rewrite(await fsp.readFile(from, "utf8")), "utf8");
}

function rewriteDesktopRunner(text) {
  return text
    .replaceAll("loadModule('@beauticode/adapter-desktop-cdp', '../packages/adapter-desktop-cdp/dist/index.js')", "loadModule('../packages/adapter-desktop-cdp/dist/index.js', '../packages/adapter-desktop-cdp/dist/index.js')")
    .replaceAll("loadModule('@beauticode/core', '../packages/core/dist/index.js')", "loadModule('../packages/core/dist/index.js', '../packages/core/dist/index.js')")
    .replaceAll("loadModule('@beauticode/adapter-cursor', '../packages/adapter-cursor/dist/index.js')", "loadModule('../packages/adapter-cursor/dist/index.js', '../packages/adapter-cursor/dist/index.js')")
    .replaceAll("loadModule('@beauticode/adapter-doubao', '../packages/adapter-doubao/dist/index.js')", "loadModule('../packages/adapter-doubao/dist/index.js', '../packages/adapter-doubao/dist/index.js')")
    .replaceAll("loadModule('@beauticode/adapter-doubaowork', '../packages/adapter-doubaowork/dist/index.js')", "loadModule('../packages/adapter-doubaowork/dist/index.js', '../packages/adapter-doubaowork/dist/index.js')");
}

function rewriteWorkbuddyRunner(text) {
  return text
    .replaceAll("'@beauticode/adapter-workbuddy',", "'../packages/adapter-workbuddy/dist/index.js',")
    .replaceAll("await import('@beauticode/core')", "await import('../packages/core/dist/index.js')")
    .replaceAll("无法导入 @beauticode/adapter-workbuddy", "无法导入 WorkBuddy adapter");
}

function rewriteWorkbuddySetup(text) {
  return text.replace(
    /if \(PACKAGED_RUNTIME\) \{[\s\S]*?^\}\r?\n\r?\nstartDaemon\(\);/m,
    "if (PACKAGED_RUNTIME) {\n  log('  ✓ 使用包内预构建 WorkBuddy adapter');\n}\n\nstartDaemon();",
  );
}

function rewriteCodexCli(text) {
  return text
    .replaceAll('from "@beauticode/core"', 'from "./vendor/core/index.js"')
    .replaceAll("from '@beauticode/core'", "from './vendor/core/index.js'")
    .replaceAll("找不到 @beauticode/adapter-codex", "找不到 Codex adapter")
    .replace(/\s*const repoCore = path\.resolve\(here, "\.\.\/\.\.\/packages\/core\/dist"\);[\s\S]*?\s*await fsp\.rename\(temporaryVendor, vendorRoot\);\r?\n}/, "\n  throw new Error(\"缺少包内 Codex vendor runtime。\");\n}");
}

function rewriteCodexWatchHost(text) {
  return text
    .replace(
      /  const workspace = path\.join\(here, "\.\.\/\.\.\/packages\/adapter-codex\/dist\/index\.js"\);\r?\n  const file = fs\.existsSync\(vendor\) \? vendor : workspace;/,
      "  const file = vendor;",
    )
    .replaceAll("@beauticode/adapter-codex", "Codex adapter");
}

async function copyDesktopRuntime(destRoot) {
  const desktop = path.join(destRoot, "runtime", "desktop");
  await copyText(
    path.join(sourceRoot, "src", "cursor-bundle.mjs"),
    path.join(desktop, "packages", "beauticode-desktop", "src", "cursor-bundle.mjs"),
  );
  await copyText(
    path.join(sourceRoot, "src", "windows-host-install.mjs"),
    path.join(desktop, "packages", "beauticode-desktop", "src", "windows-host-install.mjs"),
  );
  await copyText(
    path.join(repoRoot, "scripts", "desktop-cdp-runner.mjs"),
    path.join(desktop, "scripts", "desktop-cdp-runner.mjs"),
    rewriteDesktopRunner,
  );
  await copyText(path.join(repoRoot, "scripts", "quick-launch.mjs"), path.join(desktop, "scripts", "quick-launch.mjs"));
  await copyText(
    path.join(repoRoot, "scripts", "desktop-cdp-setup.mjs"),
    path.join(desktop, "scripts", "desktop-cdp-setup.mjs"),
  );
  await copyText(
    path.join(repoRoot, "scripts", "desktop-runner-identity.mjs"),
    path.join(desktop, "scripts", "desktop-runner-identity.mjs"),
  );
  await copyText(path.join(repoRoot, "scripts", "guardian-process.mjs"), path.join(desktop, "scripts", "guardian-process.mjs"));
  await copyText(path.join(repoRoot, "scripts", "xdg-autostart.mjs"), path.join(desktop, "scripts", "xdg-autostart.mjs"));
  await copyText(
    path.join(repoRoot, "scripts", "portable-runtime.mjs"),
    path.join(desktop, "scripts", "portable-runtime.mjs"),
  );
  await stageWorkspaceRuntime(path.join(repoRoot, "packages", "core", "dist"), path.join(desktop, "packages", "core", "dist"));
  const adapters = ["adapter-desktop-cdp", "adapter-cursor", "adapter-doubao", "adapter-doubaowork"];
  for (const name of adapters) {
    await stageWorkspaceRuntime(path.join(repoRoot, "packages", name, "dist"), path.join(desktop, "packages", name, "dist"));
  }
  await rewriteRuntimeWorkspaceImports(desktop, adapters);
}

async function copyWorkbuddyRuntime(destRoot) {
  const workbuddy = path.join(destRoot, "runtime", "workbuddy");
  await copyText(
    path.join(sourceRoot, "src", "windows-host-install.mjs"),
    path.join(workbuddy, "packages", "beauticode-desktop", "src", "windows-host-install.mjs"),
  );
  await copyText(
    path.join(repoRoot, "scripts", "wb-cdp-runner.mjs"),
    path.join(workbuddy, "scripts", "wb-cdp-runner.mjs"),
    rewriteWorkbuddyRunner,
  );
  await copyText(path.join(repoRoot, "scripts", "quick-launch.mjs"), path.join(workbuddy, "scripts", "quick-launch.mjs"));
  for (const name of ["wb-startup-media.mjs", "wb-runner-log.mjs", "wb-theme-name-diagnostic.mjs", "windows-owned-env.mjs", "owned-file.mjs", "workbuddy-windows-wiring.mjs", "workbuddy-guardian.mjs", "workbuddy-install-transaction.mjs", "workbuddy-linux-wiring.mjs", "xdg-autostart.mjs"]) {
    await copyText(path.join(repoRoot, "scripts", name), path.join(workbuddy, "scripts", name));
  }
  await copyText(
    path.join(repoRoot, "scripts", "wb-setup.mjs"),
    path.join(workbuddy, "scripts", "wb-setup.mjs"),
    rewriteWorkbuddySetup,
  );
  await copyText(path.join(repoRoot, "scripts", "guardian-process.mjs"), path.join(workbuddy, "scripts", "guardian-process.mjs"));
  await copyText(
    path.join(repoRoot, "scripts", "portable-runtime.mjs"),
    path.join(workbuddy, "scripts", "portable-runtime.mjs"),
  );
  await stageWorkspaceRuntime(path.join(repoRoot, "packages", "core", "dist"), path.join(workbuddy, "packages", "core", "dist"));
  await stageWorkspaceRuntime(path.join(repoRoot, "packages", "adapter-workbuddy", "dist"), path.join(workbuddy, "packages", "adapter-workbuddy", "dist"));
  await rewriteRuntimeWorkspaceImports(workbuddy, ["adapter-workbuddy"]);
  await copyTree(
    path.join(repoRoot, "assets", "themes", "internal-beyond"),
    path.join(workbuddy, "assets", "themes", "internal-beyond"),
    (name, entry) => entry.isDirectory() || name === "bg-canvas-4k.webp" || name === "NOTICE.md",
  );
}

export async function stageDesktopAggregate(destRoot = defaultStageDir(), opts = {}) {
  if (opts.build !== false) runBuild();
  await fsp.rm(destRoot, { recursive: true, force: true });
  await fsp.mkdir(destRoot, { recursive: true });
  // `beauticode-linux` is a separate distributable: its own manifest, README and
  // bin, sharing beauticode-desktop's CLI source (src/) and the same runtimes.
  const linux = opts.variant === "linux";
  const packageRoot = linux ? linuxRoot : sourceRoot;
  const manifest = JSON.parse(await fsp.readFile(path.join(packageRoot, "package.json"), "utf8"));
  // Source workspaces must install anywhere; only the distributable carries the
  // platform restriction (beauticode-desktop stays Windows-only).
  if (linux) {
    manifest.os = ["linux"];
    manifest.cpu = ["x64"];
  } else {
    manifest.os = ["win32"];
  }
  delete manifest.scripts?.test;
  await fsp.writeFile(path.join(destRoot, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  for (const name of ["README.md", "LICENSE"]) {
    const source = name === "LICENSE" ? path.join(repoRoot, name) : path.join(packageRoot, name);
    if (fs.existsSync(source)) await fsp.copyFile(source, path.join(destRoot, name));
  }
  await copyTree(path.join(packageRoot, "bin"), path.join(destRoot, "bin"));
  await copyTree(path.join(sourceRoot, "src"), path.join(destRoot, "src"));
  await stageDshPlugin(path.join(destRoot, "runtime", "dsh"), { build: false });
  await stageCodexPlugin(path.join(destRoot, "runtime", "codex"), { build: false });
  await copyDesktopRuntime(destRoot);
  await copyWorkbuddyRuntime(destRoot);
  await copyText(
    path.join(destRoot, "runtime", "codex", "cli.js"),
    path.join(destRoot, "runtime", "codex", "cli.js"),
    rewriteCodexCli,
  );
  await copyText(
    path.join(destRoot, "runtime", "codex", "watch-host.mjs"),
    path.join(destRoot, "runtime", "codex", "watch-host.mjs"),
    rewriteCodexWatchHost,
  );
  await writeArtifactManifest(destRoot, repoRoot);
  return destRoot;
}

export async function stageLinuxPackage(destRoot = defaultLinuxStageDir(), opts = {}) {
  return stageDesktopAggregate(destRoot, { ...opts, variant: "linux" });
}

async function main() {
  if (process.argv.includes("--linux")) {
    const dest = await stageLinuxPackage();
    const { version } = JSON.parse(await fsp.readFile(path.join(dest, "package.json"), "utf8"));
    process.stdout.write(`Staged beauticode-linux@${version} at ${dest}\n`);
    return;
  }
  const dest = await stageDesktopAggregate();
  const { version } = JSON.parse(await fsp.readFile(path.join(dest, "package.json"), "utf8"));
  process.stdout.write(`Staged beauticode-desktop@${version} at ${dest}\n`);
}

const launchedDirectly =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
if (launchedDirectly) await main();
