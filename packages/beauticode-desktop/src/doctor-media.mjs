import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Run a bounded metadata check with the path on stdin, never in a command line.
// Reject redirected parents before touching their children.
const windowsCheck = String.raw`
$ErrorActionPreference = 'Stop'
$file = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$root = [IO.Path]::GetPathRoot($file)
if ([IO.DriveInfo]::new($root).DriveType -notin 'Fixed','Removable') { 'unknown'; exit }
$current = $root
$parts = $file.Substring($root.Length).Split('\', [StringSplitOptions]::RemoveEmptyEntries)
if (-not $parts.Length) { 'invalid-media'; exit }
try {
  foreach ($part in $parts) {
    $current = [IO.Path]::Combine($current, $part)
    $attributes = [IO.File]::GetAttributes($current)
    if ($attributes -band [IO.FileAttributes]::ReparsePoint) { 'unknown'; exit }
  }
  if (($attributes -band [IO.FileAttributes]::Directory) -or [IO.FileInfo]::new($file).Length -le 0) { 'invalid-media' }
  else { 'present' }
} catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { 'missing' }
`;

function linuxCheck(file) {
  const mounts = new Map();
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n")) {
    const mount = line.split(" ")[4].replace(/\\([0-7]{3})/g, (_, digits) => String.fromCharCode(parseInt(digits, 8)));
    mounts.set(mount, line.split(" - ")[1].split(" ")[0]);
  }
  const local = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "tmpfs", "overlay", "zfs", "vfat", "ntfs3", "exfat"]);
  let current = "/";
  if (!local.has(mounts.get(current))) return "unknown";
  const parts = file.slice(1).split("/").filter(Boolean);
  if (!parts.length) return "invalid-media";
  let info;
  for (const part of parts) {
    current = path.join(current, part);
    if (mounts.has(current) && !local.has(mounts.get(current))) return "unknown";
    try { info = fs.lstatSync(current); }
    catch (error) { return ["ENOENT", "ENOTDIR"].includes(error.code) ? "missing" : "unknown"; }
    if (info.isSymbolicLink()) return "unknown";
  }
  return info.isFile() && info.size > 0 ? "present" : "invalid-media";
}

const here = fileURLToPath(import.meta.url);
if (process.platform === "linux" && process.argv[1] === here && process.argv[2] === "--metadata") {
  process.stdout.write(linuxCheck(fs.readFileSync(0, "utf8")));
}

export function inspectMedia(file, platform, spawn = spawnSync) {
  if (typeof file !== "string" || !file || file.includes("\0")) return "invalid";
  const windows = platform === "win32";
  if (platform !== process.platform || (windows ? !/^[a-z]:[\\/]/i.test(file) : !/^\/[^/]/.test(file))) return "unknown";
  if (windows && (file.slice(2).includes(":") || /[\\/](?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$|[\\/])/i.test(file))) return "unknown";
  if (file.split(/[\\/]/).includes("..")) return "unknown";
  const normalized = path.normalize(file);
  const result = spawn(windows ? "powershell.exe" : process.execPath,
    windows ? ["-NoProfile", "-NonInteractive", "-Command", windowsCheck] : [here, "--metadata"],
    { input: windows ? Buffer.from(normalized).toString("base64") : normalized,
      encoding: "utf8", windowsHide: true, timeout: 4000, maxBuffer: 4096 });
  const value = result.stdout?.trim();
  if (result.error || result.status !== 0 || !["missing", "invalid-media", "present"].includes(value)) return "unknown";
  // A Wallpaper Engine descriptor can survive removal of the referenced asset.
  return value === "present" && path.basename(file).toLowerCase() === "project.json" ? "unknown" : value;
}
