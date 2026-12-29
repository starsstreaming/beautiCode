import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Only reclaim the observed owner's unique entry. Another contender may
// already have acquired the same directory with a different nonce.
function releaseClaim(dir, name) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const file = path.join(dir, name);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size !== 0 || st.nlink !== 1) return;
  try {
    fs.unlinkSync(file);
    fs.rmdirSync(dir);
  } catch (error) {
    // Another writer can replace an empty directory before rmdir. Never
    // retry against its claim or mask the completed action's result.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function checkClaim(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw new Error("Invalid pointer lock");
  const files = fs.readdirSync(dir);
  // Older writers created the directory first. Allow them to finish. An
  // rmdir can only reclaim an empty directory and never a populated claim.
  if (!files.length) {
    if (Date.now() - st.mtimeMs > 60_000) fs.rmdirSync(dir);
    return;
  }
  const match = files.length === 1 && /^([1-9]\d{0,9})-[a-f0-9]{16}$/.exec(files[0]);
  if (!match) throw new Error("Unrecognized pointer lock");
  try { process.kill(Number(match[1]), 0); }
  catch (error) {
    if (error.code === "ESRCH") releaseClaim(dir, files[0]);
  }
}

// Serialize only pointer updates, never the host command or application startup.
export function withPointerLock(root, action) {
  const lock = path.join(root, ".control-center-package.lock");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const name = process.pid + "-" + crypto.randomBytes(8).toString("hex");
  // Publish the populated directory in one step. No live writer can own
  // the shared name with an incomplete record.
  const staged = fs.mkdtempSync(lock + "-");
  let held = staged;
  try {
    fs.writeFileSync(path.join(staged, name), "", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if (fs.lstatSync(lock, { throwIfNoEntry: false })) {
          checkClaim(lock);
        } else {
          fs.renameSync(staged, lock);
          held = lock;
          break;
        }
      } catch (error) {
        if (!["ENOENT", "EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
      }
      Atomics.wait(wait, 0, 0, 10);
    }
    if (held !== lock) throw new Error("Control Center pointer is busy");
    return action();
  } finally {
    releaseClaim(held, name);
  }
}
