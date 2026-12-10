#!/usr/bin/python3 -I
"""Owner root line step for keeper.sso: publish keeper-sso.ts next to the keeper's files and register the request;
--rollback takes both out again. Needs MIS v2.1's installed keeper files (keeper-sso.ts imports vault-edge.ts) and
loads that pinned installer; MIS v2.1's own rollback refuses while keeper.sso is registered. No keeper restart: the
keeper never loads the new file."""
import hashlib
import json
import os
import pwd
import runpy
import stat
import sys
from pathlib import Path

V2_NAME = "root-vault-mis-status-v2-1.py"
V2_PIN = "8d451dc182efda97352c5384ff6a2b0b24011b591ed1d1b9a1a19b0d1171b710"
PINS = {
    "keeper-sso.ts": "d973a58c5b0573627a7578af2c071400bd49e3ac5a503585e64e7eb5f08a4745",
    "keeper-sso-request.json": "452398449bccada37260b1a8e51264576013867047c84d253e67eb9171eeafea",
}
NAME = "keeper.sso"
BACKUP = "before-keeper-sso"


def v2(stage, uid):
    p = stage / V2_NAME
    info = p.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022
            and hashlib.sha256(p.read_bytes()).hexdigest() == V2_PIN):
        raise ValueError(f"staged {V2_NAME} must be a root-owned file matching its pin")
    return runpy.run_path(str(p))


def mis_stages(root, uid, base, guarded):
    """Each MIS v2.1 install stage (a /root stage holding its rollback snapshot) whose installer is not the guarded one
    staged here: its installer path and bytes. Its rollback runs that copy, so it is refreshed to wait for keeper.sso;
    one that pins other keeper files than this release refuses the install."""
    found = []
    for snap in sorted((root / "root").glob("*/before-mis-status")):
        st = snap.parent.lstat()
        base["need"](stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o077, "an MIS stage must be a root-owned 0700 directory")
        inst = snap.parent / V2_NAME
        old = base["regular"](inst, uid)
        if old != guarded:
            base["need"](runpy.run_path(str(inst)).get("PINS") == base["PINS"],
                         f"MIS stage {snap.parent.name} is from another release: roll it back or remove it first")
            found.append((inst, old))
    return found


def apply(root, stage, uid, base):
    """The request goes last; a failure puts back what this run changed."""
    need, regular, digest, replace = base["need"], base["regular"], base["digest"], base["replace"]
    data = {n: regular(stage / n, uid) for n in PINS}
    need(all(digest(b) == PINS[n] for n, b in data.items()), "staged release files must match the installer's pins")
    spec = json.loads(data["keeper-sso-request.json"])
    need(list(spec) == [NAME] and spec[NAME]["kind"] == "read" and spec[NAME]["args"] == [],
         "keeper-sso-request.json must define only the argument-free read keeper.sso")
    for n, p in base["paths"](root).items():
        need(digest(regular(p, uid)) == base["PINS"][n], f"installed {n} must be the MIS v2.1 pin")
    target, cfg = root / base["KEEP"] / "keeper-sso.ts", root / base["CFG"]
    base["root_dirs"](root, uid, {"keeper-sso.ts": target}, cfg)
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(NAME not in conf["requests"] and not os.path.lexists(target), "keeper.sso or its file is already present")
    guarded = regular(stage / V2_NAME, uid)
    stages = mis_stages(root, uid, base, guarded)
    backup = stage / BACKUP
    backup.mkdir(mode=0o700)  # no overwriting the first snapshot on a retry
    replace(backup / "requests.json", original, 0o600)
    st = cfg.stat()
    try:
        for inst, _ in stages:
            replace(inst, guarded, stat.S_IMODE(inst.stat().st_mode))
        replace(target, data["keeper-sso.ts"], 0o644)
        conf["requests"].update(spec)
        replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException:
        replace(cfg, original, stat.S_IMODE(st.st_mode), st.st_gid)
        target.unlink(missing_ok=True)
        for inst, old in stages:
            replace(inst, old, stat.S_IMODE(inst.stat().st_mode))
        raise


def remove(root, uid, base):
    """The rollback: the request first, then the file, only while that file is still this release's."""
    need, regular, replace = base["need"], base["regular"], base["replace"]
    target, cfg = root / base["KEEP"] / "keeper-sso.ts", root / base["CFG"]
    base["root_dirs"](root, uid, {"keeper-sso.ts": target}, cfg)
    need(base["digest"](regular(target, uid)) == PINS["keeper-sso.ts"], "installed keeper-sso.ts must be this release's")
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(NAME in conf["requests"], "keeper.sso is not registered")
    del conf["requests"][NAME]
    st = cfg.stat()
    replace(cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    target.unlink()


def main(argv):
    if argv not in (["--install"], ["--rollback"]):
        raise ValueError("arguments must be --install or --rollback")
    stage = Path.cwd()
    if not (os.geteuid() == 0 and stage.parent == Path("/root") and stage.stat().st_uid == 0
            and stat.S_IMODE(stage.stat().st_mode) == 0o700):
        raise ValueError("run as root from a fresh root-owned 0700 stage under /root")
    base = v2(stage, 0)
    with base["step"]("preflight"):
        vault = pwd.getpwnam("dori-vault")
        base["need"](vault.pw_uid == 994 and vault.pw_dir == "/var/lib/dori-vault", "dori-vault must be uid 994 with home /var/lib/dori-vault")
    if argv == ["--rollback"]:
        with base["step"]("rollback"):
            remove(Path("/"), 0, base)
        print("ROLLED BACK; keeper.sso and keeper-sso.ts removed", flush=True)
        return
    with base["step"]("apply"):
        apply(Path("/"), stage, 0, base)
    print("INSTALLED; keeper.sso registered", flush=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as e:
        # a base step stops as '<step>: <reason>'; before the base loads only a ValueError's text is shown
        sys.exit("keeper.sso stopped at " + (str(e) if hasattr(e, "step") else
                                             "start: " + (str(e) if type(e) is ValueError else type(e).__name__)))
