import fs from "node:fs";
import path from "node:path";

// The packer records the compiled workspaces, including newly split modules.
// The receipt can add requirements only inside the selected host's known
// module directories. Never scan the user's install or accept arbitrary paths.
function requiredRuntimeFiles(host, required, runtimeRoot) {
  if (!runtimeRoot || path.basename(runtimeRoot) !== "runtime") return required;
  const manifest = path.join(runtimeRoot, "..", "build-manifest.json");
  let receipt;
  try {
    const stat = fs.lstatSync(manifest);
    if (!stat.isFile() || stat.size > 1024 * 1024) return required;
    receipt = JSON.parse(fs.readFileSync(manifest, "utf8"));
  } catch { return required; }
  if (receipt?.schema !== "beauticode.build/v2" ||
      !["beauticode-desktop", "beauticode-linux"].includes(receipt.packageName) ||
      !receipt.files || typeof receipt.files !== "object" || Array.isArray(receipt.files)) return required;

  const roots = host === "codex" || host === "dsh"
    ? [host + "/vendor/core/", host + "/vendor/adapter-" + host + "/"]
    : host === "workbuddy"
      ? ["workbuddy/packages/core/dist/", "workbuddy/packages/adapter-workbuddy/dist/"]
      : ["desktop/packages/core/dist/", "desktop/packages/adapter-desktop-cdp/dist/",
         "desktop/packages/adapter-" + host + "/dist/"];
  const files = new Set(required);
  for (const key of Object.keys(receipt.files)) {
    if (!key.startsWith("runtime/")) continue;
    const relative = key.slice("runtime/".length);
    const root = roots.find(dir => relative.startsWith(dir));
    if (root && /^(?:[\w-]+\/)*[\w-]+\.js$/.test(relative.slice(root.length))) files.add(relative);
  }
  return [...files];
}

function runtimeFilePresent(file, options) {
  if (options.exists !== fs.existsSync) return options.exists(file);
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function missingRuntimeFiles(host, required, options) {
  const root = options.exists === fs.existsSync ? options.runtimeRoot : null;
  const files = requiredRuntimeFiles(host, required, root);
  return files.filter(relative => !runtimeFilePresent(path.join(options.runtimeRoot, relative), options));
}
