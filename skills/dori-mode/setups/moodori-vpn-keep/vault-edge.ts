import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { spawnSync } from "node:child_process";

// Both binaries run as the vault uid. The directory (0700) is provisioned by
// root. Never unlink the lock: two open inodes would mean two owners.
export const vaultDir = "/var/lib/dori-vault/state/vpn-keep";
export const lockPath = `${vaultDir}/edge.lock`;
export const socketPath = `${vaultDir}/edge.sock`;
export const readyPath = `${vaultDir}/portal-ready`;

export function tryEdgeLock(path: string, create = false): (() => void) | undefined {
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0), 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.geteuid?.() || (st.mode & 0o777) !== 0o600 || st.nlink !== 1)
      throw new Error("unsafe edge lock");
    // flock(2) attaches to the shared open-file description. Closing fd in
    // the parent (including process death) releases it; SSH never inherits fd.
    const r = spawnSync("/usr/bin/flock", ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
    if (r.status === 0) return () => closeSync(fd);
    if (r.status !== 75) throw new Error("edge lock unavailable");
  } catch (e) { closeSync(fd); throw e; }
  closeSync(fd);
  return undefined;
}

export function pageSocket(raw: string, sock: string): string {
  const url = new URL(raw);
  if (url.protocol !== "ws:" || !/^\/devtools\/page\/[A-Za-z0-9-]+$/.test(url.pathname) || url.search || url.hash)
    throw new Error("unexpected page target");
  return `ws+unix://${sock}:${url.pathname}`;
}
