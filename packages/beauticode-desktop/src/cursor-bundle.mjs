import fs from "node:fs";
import path from "node:path";

export function readObject(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return "invalid";
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : "invalid";
  } catch (error) {
    return error.code === "ENOENT" ? "absent" : "invalid";
  }
}

function readHeadText(file, maxBytes = 65536) {
  let fd;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fd = fs.openSync(file, "r");
    const read = fs.readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function parseCursorSemver(raw) {
  if (typeof raw !== "string") return null;
  const version = raw.trim();
  if (!version || version.length > 123) return null;

  const match = /^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})(?:-([0-9A-Za-z.-]{1,40}))?(?:\+([0-9A-Za-z.-]{1,64}))?$/.exec(version);
  if (!match) return null;

  const prerelease = match[4] ?? null;
  if (prerelease?.split(".").some((id) => !id || /^0[0-9]+$/.test(id))) return null;

  const build = match[5] ?? null;
  if (build?.split(".").some((id) => !id)) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build,
    version,
  };
}

export function inspectCursorBundle(exe, existsFn = fs.existsSync, realpathFn = fs.realpathSync.native) {
  if (!exe || !existsFn(exe)) return null;
  const dirs = [];
  if (typeof realpathFn === "function") {
    try {
      const real = realpathFn(exe);
      if (real) {
        const realDir = path.dirname(real);
        if (!dirs.includes(realDir)) dirs.push(realDir);
        const parentDir = path.dirname(realDir);
        if (parentDir !== realDir && !dirs.includes(parentDir)) dirs.push(parentDir);
      }
    } catch { /* ignore unreadable realpath */ }
  }
  const rawDir = path.dirname(exe);
  if (!dirs.includes(rawDir)) dirs.push(rawDir);
  let dir = null;
  let head = null;
  for (const candidateDir of dirs) {
    const mainJs = path.join(candidateDir, "resources", "app", "out", "main.js");
    const candidateHead = readHeadText(mainJs, 65536);
    if (candidateHead) {
      dir = candidateDir;
      head = candidateHead;
      break;
    }
  }
  if (!dir || !head) return { exe, blocked: false, clientVersion: null, identified: false };
  const pkg = readObject(path.join(dir, "resources", "app", "package.json"));
  const product = readObject(path.join(dir, "resources", "app", "product.json"));
  // Missing metadata may fall back to product.json. An invalid primary
  // version (including null or a number) is not evidence of a release.
  const hasPrimary = pkg === "invalid" || Object.hasOwn(pkg, "version");
  const productParsed = parseCursorSemver(product.version);
  const parsed = hasPrimary ? parseCursorSemver(pkg.version) : productParsed;
  const hasConflictingMetadata = product === "invalid" || (Object.hasOwn(product, "version") && (
    !productParsed || productParsed.prerelease ||
    productParsed.major !== parsed?.major || productParsed.minor !== parsed?.minor ||
    productParsed.patch !== parsed?.patch
  ));
  const hasBlockEvidence =
    head.includes("Release builds don't allow debugger switches") &&
    head.includes("remote-debugging-port");
  // Any semver prerelease tag (including -dev, -rc.1, -preview.2, -beta, -nightly,
  // with or without +build metadata) lacks definitive final-release evidence;
  // build metadata alone (+build.5) does NOT make a final release a prerelease.
  const isPrerelease = Boolean(parsed?.prerelease);
  const isNonStableProduct = Boolean(
    product &&
    typeof product === "object" &&
    (product.isDev === true ||
      product.release === false ||
      (typeof product.quality === "string" &&
        !/^(?:stable|release|prod|production)$/i.test(product.quality.trim()))),
  );
  // Only confirm CLIENT_CDP_DISABLED when the effective install is a known
  // Cursor 3.x+ final official release build carrying the debugger-switch gate.
  const blocked = Boolean(
    hasBlockEvidence &&
    !hasConflictingMetadata &&
    parsed &&
    parsed.major >= 3 &&
    !isPrerelease &&
    !isNonStableProduct,
  );
  return {
    exe,
    blocked,
    clientVersion: parsed ? parsed.version : null,
    identified: Boolean(parsed && !hasConflictingMetadata),
  };
}

// Startup repair may observe any of the configured installations. An explicit
// quick launch checks only the executable selected for that invocation.
export function canMonitorCursorStartup(executables) {
  return executables.some(canRepairCursorExecutable);
}

// An auto-update can replace the bundle without restarting the guardian.
// Consult only the installation that owns the observed process.
export function canRepairCursorExecutable(executable) {
  // Read-only diagnosis may be inconclusive. Stopping a client needs
  // positive evidence that this exact installation is still supported.
  try {
    if (!fs.statSync(executable).isFile()) return false;
    const bundle = inspectCursorBundle(executable);
    return bundle?.identified === true && !bundle.blocked;
  } catch { return false; }
}
