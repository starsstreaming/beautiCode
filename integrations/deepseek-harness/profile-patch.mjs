import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

function fileUriInsert(uri) {
  return [
    "# beauticode-bridge (installer)",
    "- insert:",
    "    - id: beauticode-bridge",
    `      name: '${uri}'`,
    "      inject: [webServer]",
    "",
  ].join("\n");
}

function packageInsert(pluginName) {
  return [
    "# beauticode-bridge (installer)",
    "- insert:",
    "    - id: beauticode-bridge",
    `      name: '${pluginName}'`,
    "      inject: [webServer]",
    "",
  ].join("\n");
}

function splitDocument(text) {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const header = bom + (/^(?:(?:[ \t]*(?:#.*)?|%[^\r\n]*)\r?\n)*---[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/.exec(text.slice(bom.length))?.[0] || "");
  const rest = text.slice(header.length);
  const end = /^\.\.\.[ \t]*(?:#.*)?\r?$/m.exec(rest);
  const content = end ? rest.slice(0, end.index) : rest;
  const footer = end ? rest.slice(end.index) : "";
  if (/^---(?:[ \t]|$)/m.test(content) || footer.split(/\r?\n/).slice(1).some(line => line.trim() && !line.trimStart().startsWith("#"))) {
    throw new Error("Expected one DSH overlay document.");
  }
  return { header, content, footer };
}

function hasBridge(text, { unconfiguredOnly = false } = {}) {
  const bridge = stripBridge(splitDocument(text).content);
  return bridge.count > 0 && (!unconfiguredOnly || !bridge.configured);
}

async function backupPatch(filePath) {
  const base = `${filePath}.beauticode-backup-${Date.now()}`;
  let backup = base;
  let suffix = 0;
  while (fs.existsSync(backup)) backup = `${base}-${++suffix}`;
  await fsp.copyFile(filePath, backup, fs.constants.COPYFILE_EXCL);
  return backup;
}

function stripBridge(text) {
  const lines = text.split(/\r?\n/);
  const removed = new Array(lines.length).fill(false);
  const indentOf = (line) => line.match(/^[ \t]*/)?.[0].length ?? 0;
  const content = (line) => line.trim() && !line.trimStart().startsWith("#");
  const rootIndent = indentOf(lines.find(content) ?? "");
  let count = 0;
  let configured = false;

  for (let i = 0; i < lines.length; i += 1) {
    const insert = lines[i].match(/^([ \t]*)-\s*insert:\s*(?:#.*)?$/);
    if (!insert) continue;
    const insertIndent = insert[1].length;
    if (insertIndent !== rootIndent) continue;
    let blockEnd = i + 1;
    while (blockEnd < lines.length) {
      const line = lines[blockEnd];
      if (line.trim() && indentOf(line) <= insertIndent) break;
      blockEnd += 1;
    }

    let foundBridge = false;
    const childIndent = indentOf(lines.slice(i + 1, blockEnd).find(content) ?? "");
    for (let j = i + 1; j < blockEnd; ) {
      const bridge = lines[j].match(
        /^([ \t]*)-\s*id:\s*beauticode-bridge\s*(?:#.*)?$/,
      );
      if (!bridge || bridge[1].length !== childIndent) {
        j += 1;
        continue;
      }
      foundBridge = true;
      count++;
      const itemIndent = bridge[1].length;
      let itemEnd = j + 1;
      while (itemEnd < blockEnd) {
        const line = lines[itemEnd];
        if (line.trim() && indentOf(line) <= itemIndent) break;
        itemEnd += 1;
      }
      // Only options belonging to this bridge protect its entry. Another
      // plugin in the same insert block can also have a config section.
      if (lines.slice(j + 1, itemEnd).some(line => /^\s+config\s*:/.test(line))) configured = true;
      for (let k = j; k < itemEnd; k += 1) removed[k] = true;
      j = itemEnd;
    }

    if (!foundBridge) continue;
    const marker = `${insert[1]}# beauticode-bridge (installer)`;
    if (i > 0 && lines[i - 1].trimEnd() === marker) removed[i - 1] = true;
    const hasSibling = lines
      .slice(i + 1, blockEnd)
      .some(
        (line, offset) =>
          !removed[i + 1 + offset] &&
          line.trim() !== "" &&
          !line.trimStart().startsWith("#"),
      );
    if (!hasSibling) {
      for (let k = i; k < blockEnd; k += 1) removed[k] = true;
    }
    i = blockEnd - 1;
  }

  return { count, configured, rootIndent, text: lines.filter((_, index) => !removed[index]).join("\n") };
}

function overlayPayload(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.split("#", 1)[0].trim())
    .filter(Boolean)
    .join("\n");
}

function isEmptyOverlay(text) {
  const payload = overlayPayload(text);
  return payload === "" || /^\[\s*\]$/.test(payload);
}

// Appending a block item to a flow collection corrupts the entire document.
// Reject unfamiliar layouts before copying a plugin or updating another profile.
export function checkOverlayForInstall(text) {
  const { content } = splitDocument(text);
  const payload = overlayPayload(content);
  if (!isEmptyOverlay(content) && !/^-(?:[ \t]|\n|$)/.test(payload)) {
    throw new Error("Unsupported DSH overlay. Use a block list or an empty array.");
  }
}

// DSH seeds overlays as `# comment\n[]`. `[]` is already a complete YAML
// document, so appending `- insert:` makes js-yaml throw.
function keptOverlay(text) {
  if (!isEmptyOverlay(text)) return text;
  // An empty sequence is replaced by the installer entry. Keep any notes,
  // including the inline comment that used to belong to the sequence.
  return text.split(/\r?\n/).flatMap((line) => {
    if (!line.trim() || line.trimStart().startsWith("#")) return [line];
    const idx = line.indexOf("#");
    return idx === -1 ? [] : [line.match(/^[ \t]*/)[0] + line.slice(idx)];
  }).join("\n");
}

function withTrailingNewline(text) {
  return text.endsWith("\n") ? text : `${text}\n`;
}

async function updateOverlay(filePath, raw, text) {
  // Generated blocks use LF. Match the profile on both the first install
  // and later rewrites, including a CRLF document with a header and footer.
  const eol = raw.match(/\r?\n/)?.[0] ?? "\n";
  const next = text.replace(/\r?\n/g, eol);
  if (next !== raw) await fsp.writeFile(filePath, next, "utf8");
}

async function writePatch(filePath, body) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const insert = withTrailingNewline(body);
  if (!fs.existsSync(filePath)) {
    await fsp.writeFile(filePath, insert, "utf8");
    return;
  }
  const raw = await fsp.readFile(filePath, "utf8");
  checkOverlayForInstall(raw);
  const { header, content, footer } = splitDocument(raw);
  const rewrite = stripBridge(content);
  // A customized bridge belongs to the user. Reinstalling must not replace
  // its nested settings with the minimal installer template.
  if (rewrite.count === 1 && rewrite.configured) return;
  if (rewrite.count > 1) {
    await backupPatch(filePath);
  }
  const remainder = rewrite.count ? rewrite.text : content;
  const kept = keptOverlay(remainder);
  const aligned = insert.replace(/^(?=.)/gm, " ".repeat(rewrite.rootIndent));
  const next = (kept ? withTrailingNewline(kept) : "") + aligned;
  const prefix = header && header !== "\uFEFF" ? withTrailingNewline(header) : header;
  await updateOverlay(filePath, raw, prefix + next + footer);
}

async function removePatch(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const raw = await fsp.readFile(filePath, "utf8");
  const { header, content, footer } = splitDocument(raw);
  const rewrite = stripBridge(content);
  if (!rewrite.count) return false;
  if (rewrite.configured) await backupPatch(filePath);
  const kept = keptOverlay(rewrite.text);
  if (isEmptyOverlay(kept)) {
    const notes = kept.trim() ? withTrailingNewline(kept) : "# Your patch layer for this dsh profile.\n";
    await updateOverlay(filePath, raw, header + notes + "[]\n" + footer);
    return true;
  }
  await updateOverlay(filePath, raw, header + withTrailingNewline(kept) + footer);
  return true;
}

export { backupPatch, fileUriInsert, hasBridge, packageInsert, removePatch, writePatch };
