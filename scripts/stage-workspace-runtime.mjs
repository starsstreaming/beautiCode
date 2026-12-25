import fs from "node:fs/promises";
import path from "node:path";

// The eight runtime workspaces compile src/**/*.ts to dist/ with the same
// relative layout. Enumerate current sources, not old compiler outputs. Never
// remove or change dist: concurrent workspace builds/tests may be using it.
export async function stageWorkspaceRuntime(dist, dest, { codexRenderer = false } = {}) {
  const src = path.join(path.dirname(dist), "src");
  await fs.mkdir(dest, { recursive: true });
  async function copy(relative, source) {
    const output = path.join(dest, relative);
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.copyFile(source, output);
  }
  async function visit(dir = "") {
    for (const entry of await fs.readdir(path.join(src, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(rel);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        const js = rel.slice(0, -3) + ".js";
        await copy(js, path.join(dist, js)); // Missing expected output must fail the pack.
      } else if (codexRenderer && dir === "renderer" && entry.isFile() && /\.(?:js|css)$/.test(entry.name)) {
        // These are first-party runtime assets, not compiler outputs.
        await copy(rel, path.join(src, rel));
      }
    }
  }
  await visit();
}
