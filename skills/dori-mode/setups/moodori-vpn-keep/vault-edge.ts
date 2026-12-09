import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// Both binaries run as the vault uid. The directory (0700) is provisioned by
// root. Never unlink the lock: two open inodes would mean two owners.
export const vaultDir = "/var/lib/dori-vault/state/vpn-keep";
export const lockPath = `${vaultDir}/edge.lock`;
export const socketPath = `${vaultDir}/edge.sock`;
export const readyPath = `${vaultDir}/portal-ready`;

// Root's one-shot permission to work outside the keep window: one expiry (epoch ms) in a regular file owned by root
// and the vault group, mode 0640. Missing, expired, malformed, otherwise owned or moded, or more than GRANT_MAX_MS
// ahead is no grant. It widens only the window: the pause file / STOP, maxFails and the MOTP-only login stay.
export const grantPath = "/etc/dori-vault/vpn-keep-grant";
export const GRANT_MAX_MS = 60 * 60_000;
export function granted(nowMs: number, path = grantPath, owner = { uid: 0, gid: process.getgid?.() ?? -1 }): boolean {
  let fd: number;
  // O_NONBLOCK: a FIFO put there must not hang the keeper; isFile then refuses it
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return false; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== owner.uid || st.gid !== owner.gid || (st.mode & 0o777) !== 0o640 || st.size > 64) return false;
    const m = /^([1-9]\d{12})\n?$/.exec(readFileSync(fd, "utf8"));
    const until = m ? Number(m[1]) : 0;
    return until > nowMs && until - nowMs <= GRANT_MAX_MS;
  } catch { return false; } finally { closeSync(fd); }
}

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
