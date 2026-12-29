import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Only reclaim the observed owner's unique entry. Another contender may
// already have acquired the same directory with a different nonce.
function releaseClaim(dir, name) {
  const file = path.join(dir, name);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size !== 0 || st.nlink !== 1) return;
  fs.unlinkSync(file);
  fs.rmdirSync(dir);
}

function checkClaim(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw new Error("Invalid pointer lock");
  const files = fs.readdirSync(dir);
  if (!files.length) return; // The owner may still be creating its entry.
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
  for (let attempt = 0; ; attempt++) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || attempt >= 100) throw error;
      try { checkClaim(lock); }
      catch (cause) { if (cause.code !== "ENOENT") throw cause; }
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  try { fs.writeFileSync(path.join(lock, name), "", { flag: "wx", mode: 0o600 }); }
  catch (error) {
    try { fs.rmdirSync(lock); } catch { /* never remove unexpected entries */ }
    throw error;
  }
  try { return action(); }
  finally { releaseClaim(lock, name); }
}
