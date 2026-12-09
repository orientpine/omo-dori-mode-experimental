#!/usr/bin/python3 -I
"""Offline leaf of an owner transaction. Keeper MUST already be drained/stopped."""
import hashlib
import json
import os
import pwd
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

KEEP = Path("opt/dori-vault-keeper/src/skills/dori-mode/setups/moodori-vpn-keep")
LIB = Path("usr/local/libexec/dori-vault")
CFG = Path("etc/dori-vault/dori-vault.json")
OLD_KEEP = "1c9f0184863b5399d7bf7fcf5acf70d6fa33dc55eaa84257d409b3fc82d13044"
BASE_CHECKER = "db9e57699fa631deebc30fc6f3ecc27fe03670baaa6c40727da2d9b39f93c15a"
FILES = ("vault-edge.ts", "mis-status.ts", "mis-owner-read", "keep.ts")


def need(ok):
    if not ok:
        raise ValueError("precondition")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def regular(p, uid):
    info = p.lstat()
    need(stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022 and info.st_nlink == 1)
    return p.read_bytes()


def replace(p, data, mode, group=None):
    fd, temp = tempfile.mkstemp(dir=p.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            if group is not None:
                os.fchown(out.fileno(), -1, group)
            os.fchmod(out.fileno(), mode)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, p)
    finally:
        Path(temp).unlink(missing_ok=True)


def apply(root, stage, uid):
    # The caller pins this private stage (including all payloads) before invocation.
    paths = {n: root / (LIB if n == "mis-owner-read" else KEEP) / n for n in FILES}
    cfg = root / CFG
    for d in (cfg.parent, *[p.parent for p in paths.values()]):
        while d != root:
            st = d.lstat()
            need(stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022)
            d = d.parent
    need(digest(regular(paths["keep.ts"], uid)) == OLD_KEEP)
    need(digest(regular(root / LIB / "check-card-discord", uid)) == BASE_CHECKER)
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(isinstance(conf["requests"], dict) and "portal.mis.status" not in conf["requests"])
    for n in FILES[:-1]:
        need(not os.path.lexists(paths[n]))
    data = {n: regular(stage / n, uid) for n in FILES}
    spec = json.loads(regular(stage / "mis-request.json", uid))
    need(list(spec) == ["portal.mis.status"] and spec["portal.mis.status"]["kind"] == "read")
    conf["requests"].update(spec)
    backup = stage / "before-mis-status"
    backup.mkdir(mode=0o700)  # no overwriting the initial snapshot on retry
    old = regular(paths["keep.ts"], uid)
    replace(backup / "keep.ts", old, 0o600)
    replace(backup / "requests.json", original, 0o600)
    st = cfg.stat()
    written = []
    try:
        for n in FILES:
            replace(paths[n], data[n], 0o755 if n == "mis-owner-read" else 0o644)
            written.append(n)
        # Publish the request last. No credential or company site profile is staged.
        replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException:
        for n in reversed(written):
            if n == "keep.ts":
                replace(paths[n], old, 0o644)
            else:
                paths[n].unlink()
        raise


def main():
    need(sys.argv[1:] == ["--install"] and os.geteuid() == 0)
    stage = Path.cwd()
    need(stage.parent == Path("/root") and stage.stat().st_uid == 0 and stat.S_IMODE(stage.stat().st_mode) == 0o700)
    vault = pwd.getpwnam("dori-vault")
    need(vault.pw_uid == 994 and vault.pw_dir == "/var/lib/dori-vault")
    home = Path(vault.pw_dir).lstat()
    need(stat.S_ISDIR(home.st_mode) and home.st_uid == 994 and stat.S_IMODE(home.st_mode) == 0o700)
    # Never stop a live login. Parent owns the maintenance window and restart.
    unit = "dori-vault-vpn-keep.service"
    for prop, wanted in [("LoadState", "loaded"), ("ActiveState", "inactive"), ("MainPID", "0"), ("User", "dori-vault")]:
        need(subprocess.check_output(["/usr/bin/systemctl", "show", "-p", prop, "--value", unit],
                                     timeout=5, stderr=subprocess.DEVNULL).decode().strip() == wanted)
    keep = json.loads(regular(Path("/etc/dori-vault/vpn-keep.json"), 0))
    # Do not start a replacement while an older TCP forwarding listener survives.
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        for line in Path(table).read_text().splitlines()[1:]:
            fields = line.split()
            need(not (fields[3] == "0A" and int(fields[1].split(":")[1], 16) == keep.get("cdpPort", 9224)))
    apply(Path("/"), stage, 0)


if __name__ == "__main__":
    try:
        main()
        print("INSTALLED; keeper remains stopped; no live request executed")
    except Exception as e:
        sys.exit("mis-status installation refused: " + type(e).__name__)
