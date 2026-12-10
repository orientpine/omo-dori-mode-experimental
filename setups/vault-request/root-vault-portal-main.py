#!/usr/bin/python3 -I
"""Owner root line step for portal.main (PORTAL-MAIN.md): after one Y, publish the read, make the out folder, write
the board list and register the four reads. Needs MIS v2.1's installed keeper files and loads that pinned installer."""
import grp
import hashlib
import json
import os
import pwd
import runpy
import stat
import sys
from pathlib import Path

V2_NAME = "root-vault-mis-status-v2-1.py"
V2_PIN = "64aef2eab2b94fb2a26c6d168bc042655843a60791f5ef58014c3721a34cf53e"
PINS = {
    "portal-main.ts": "dcf98d24d9fc33114b2096e4410a7f88177ed060a15f512f4ad7540d55c30f51",
    "portal-main-request.json": "2bfb43041003c2e92ea229fdb76f21e7a09351bee9c8bd92b7f5d79b90d26227",
    "portal-main-defaults.json": "6129eb6a260bd02d61d057c7806cbeb4f4db1ae4f82fd3427815cce324ecc7ad",
}
NAMES = ("portal.main", "portal.main.find", "portal.main.post", "portal.main.attach")
POLICY = Path("etc/dori-vault/portal-main.json")
OUT = Path("var/lib/dori-portal-out")
VAULT_UID = 994
BACKUP = "before-portal-main"


def v2(stage, uid):
    p = stage / V2_NAME
    info = p.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022
            and hashlib.sha256(p.read_bytes()).hexdigest() == V2_PIN):
        raise ValueError(f"staged {V2_NAME} must be a root-owned file matching its pin")
    return runpy.run_path(str(p))


def read_path(root, base):
    return root / base["KEEP"] / "portal-main.ts"


def staged(stage, uid, base):
    data = {n: base["regular"](stage / n, uid) for n in PINS}
    base["need"](all(base["digest"](b) == PINS[n] for n, b in data.items()), "staged release files must match the installer's pins")
    spec = json.loads(data["portal-main-request.json"])
    base["need"](tuple(spec) == NAMES and all(s["kind"] == "read" for s in spec.values()),
                 "portal-main-request.json must define only the portal.main reads")
    return data, spec, json.loads(data["portal-main-defaults.json"])


def out_dir(root, uid, vault_uid, lead_gid, need):
    """/var/lib/dori-portal-out root 0755 and its portal-main dori-vault:oriclaw 2750, made or already so."""
    made = []
    for d, owner, group, mode in ((root / OUT, uid, -1, 0o755), (root / OUT / "portal-main", vault_uid, lead_gid, 0o2750)):
        if not os.path.lexists(d):
            d.mkdir(mode=0o700)
            made.append(d)
            os.chown(d, owner, group)
            d.chmod(mode)
        st = d.lstat()
        need(stat.S_ISDIR(st.st_mode) and st.st_uid == owner and group in (-1, st.st_gid) and stat.S_IMODE(st.st_mode) == mode,
             "the out folder must be root 0755 / dori-vault:oriclaw 2750 or absent")
    return made


def apply(root, stage, uid, base, files, owners):
    """owners: (vault uid, vault gid, lead gid). The requests go last; a failure puts back what this run changed."""
    vault_uid, vault_gid, lead_gid = owners
    need, regular = base["need"], base["regular"]
    data, spec, policy_data = files
    for n, p in base["paths"](root).items():
        need(base["digest"](regular(p, uid)) == base["PINS"][n], f"installed {n} must be the MIS v2.1 pin")
    target, cfg, policy = read_path(root, base), root / base["CFG"], root / POLICY
    base["root_dirs"](root, uid, {"portal-main.ts": target}, cfg)
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(not set(spec) & set(conf["requests"]) and not os.path.lexists(target), "portal.main or its read file is already present")
    backup = stage / BACKUP
    backup.mkdir(mode=0o700)  # no overwriting the first snapshot on a retry
    base["replace"](backup / "requests.json", original, 0o600)
    old = regular(policy, uid) if policy.exists() else None
    made = []
    try:
        base["replace"](target, data["portal-main.ts"], 0o644)
        made = out_dir(root, uid, vault_uid, lead_gid, need)
        base["replace"](policy, (json.dumps(policy_data, indent=2, ensure_ascii=False) + "\n").encode(), 0o640, vault_gid)
        conf["requests"].update(spec)
        st = cfg.stat()
        base["replace"](cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException:
        st = cfg.stat()
        base["replace"](cfg, original, stat.S_IMODE(st.st_mode), st.st_gid)
        target.unlink(missing_ok=True)
        if old is None:
            policy.unlink(missing_ok=True)
        else:
            base["replace"](policy, old, 0o640, vault_gid)
        for d in reversed(made):
            d.rmdir()
        raise


def main(argv, ask=input, say=print):
    if argv != ["--install"]:
        raise ValueError("arguments must be --install")
    stage = Path.cwd()
    if not (os.geteuid() == 0 and stage.parent == Path("/root") and stage.stat().st_uid == 0
            and stat.S_IMODE(stage.stat().st_mode) == 0o700):
        raise ValueError("run as root from a fresh root-owned 0700 stage under /root")
    base = v2(stage, 0)
    with base["step"]("preflight"):
        vault = pwd.getpwnam("dori-vault")
        base["need"](vault.pw_uid == VAULT_UID and vault.pw_dir == "/var/lib/dori-vault", "dori-vault must be uid 994 with home /var/lib/dori-vault")
        lead_gid = grp.getgrnam(base["LEAD_GROUP"]).gr_gid
        files = staged(stage, 0, base)
    policy = files[2]
    say(f"portal main {policy['main']}; links only to {', '.join(policy['hosts'])}")
    for key, b in policy["boards"].items():
        say(f"  board {key}: {' > '.join(b['path'])}; attachments by {', '.join(b['attach'])}")
    say(f"attachments to /{OUT}/portal-main (dori-vault:oriclaw 2750), 200 files of 64 MiB at most")
    if ask("이대로? [Y/n] ").strip().lower() not in ("", "y"):
        say("not accepted; nothing written")
        return False
    with base["step"]("apply"):
        apply(Path("/"), stage, 0, base, files, (VAULT_UID, vault.pw_gid, lead_gid))
    say(f"INSTALLED; {', '.join(NAMES)} registered; board list /{POLICY} ({', '.join(policy['boards'])}); out folder /{OUT}/portal-main")
    return True


if __name__ == "__main__":
    try:
        sys.exit(0 if main(sys.argv[1:]) else 1)
    except SystemExit:
        raise
    except Exception as e:
        # a base step stops as '<step>: <reason>'; before the base loads only a ValueError's text is shown
        sys.exit("portal.main stopped at " + (str(e) if hasattr(e, "step") else
                                              "start: " + (str(e) if type(e) is ValueError else type(e).__name__)))
