#!/usr/bin/python3 -I
"""One owner root line, run after the MIS v2.1 line: register the read-only IRIS
and company lookups, probe each named page with every value masked, then write
each source's root-only policy after the owner confirms it with y. No draft, no
submit, no keeper restart (the keeper never loads the new files)."""
import getpass
import hashlib
import json
import os
import pwd
import re
import runpy
import stat
import subprocess
import sys
from pathlib import Path

V2_NAME = "root-vault-mis-status-v2-1.py"
# MIS v2.1's installer (#609). Its PINS are the installed state this release requires.
V2_PIN = "e55f5f38069c411dd9746c895b7a43e6cf2e3ca538a423449637c6b28158759a"
PINS = {
    "portal-read.ts": "e984d45feab059388bc6ccb5caa6f975c680b6d7fc97ba77e8916e44b7b432b7",
    "portal-owner-read": "651a9bc88f3527dd508fab43ea8fe8791c12f38ef031e988179449307773647d",
    "portal-request.json": "b5c3bc0abc90aff771ff35f848799803f1354682fd2cf1f3ba0f5849e5fea917",
}
FILES = ("portal-read.ts", "portal-owner-read")
POLICY = Path("etc/dori-vault/portal-sources.json")
MIS_POLICY = Path("etc/dori-vault/mis-status.json")
VAULT_UID = 994
SOURCES = ("iris", "board", "library", "education")
# Mirrors ALLOWED / STATES in portal-read.ts; the read re-validates every policy.
ALLOWED = {
    "iris": ("title", "start", "end", "due", "evaluation", "budget", "report"),
    "board": ("title", "date"),
    "library": ("title", "date"),
    "education": ("title", "date", "due", "state", "required_hours", "done_hours"),
}
STATE_FIELDS = ("state", "evaluation", "budget", "report")
STATES = ("planned", "active", "closed", "not_started", "draft", "submitted", "pending", "in_progress",
          "returned", "accepted", "completed", "open")
NAME = re.compile(r"[A-Za-z_]\w{0,63}")
URL = re.compile(r"https://[^\s@/]+/\S{0,2000}")


def v2(stage, uid):
    """The staged v2 installer, loaded only after its pin matches."""
    p = stage / V2_NAME
    info = p.lstat()
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o022
            and hashlib.sha256(p.read_bytes()).hexdigest() == V2_PIN):
        raise ValueError("precondition")
    return runpy.run_path(str(p))


def paths(root, base):
    return {n: root / (base["LIB"] if n == "portal-owner-read" else base["KEEP"]) / n for n in FILES}


def staged(stage, uid, base):
    data = {n: base["regular"](stage / n, uid) for n in (*FILES, "portal-request.json", "mis-request.json")}
    mis = data.pop("mis-request.json")
    base["need"]({n: base["digest"](b) for n, b in data.items()} == PINS and base["digest"](mis) == base["PINS"]["mis-request.json"])
    spec = json.loads(data["portal-request.json"])
    base["need"](list(spec) == ["portal.iris.lookup", "portal.company.lookup"] and all(s["kind"] == "read" for s in spec.values()))
    return data, spec, json.loads(mis)


def apply(root, stage, uid, base):
    need, regular, digest = base["need"], base["regular"], base["digest"]
    data, spec, mis = staged(stage, uid, base)
    # Exactly v2's installed state: its four files, its request, the card checker.
    for n, p in base["paths"](root).items():
        need(digest(regular(p, uid)) == base["PINS"][n])
    need(digest(regular(root / base["LIB"] / "check-card-discord", uid)) == base["BASE_CHECKER"])
    files = paths(root, base)
    cfg = root / base["CFG"]
    # Same rule as v2: every directory we write under is root-owned and not group/world-writable.
    for d in (cfg.parent, *[p.parent for p in files.values()]):
        while d != root:
            st = d.lstat()
            need(stat.S_ISDIR(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022)
            d = d.parent
    original = regular(cfg, uid)
    conf = json.loads(original)
    need(conf["requests"].get("portal.mis.status") == mis["portal.mis.status"])
    need(not set(spec) & set(conf["requests"]) and not any(os.path.lexists(p) for p in files.values()))
    conf["requests"].update(spec)
    backup = stage / "before-portal-reads"
    backup.mkdir(mode=0o700)  # no overwriting the initial snapshot on retry
    base["replace"](backup / "requests.json", original, 0o600)
    try:
        for n in FILES:
            base["replace"](files[n], data[n], 0o755 if n == "portal-owner-read" else 0o644)
        st = cfg.stat()  # publish the requests last
        base["replace"](cfg, (json.dumps(conf, indent=2) + "\n").encode(), stat.S_IMODE(st.st_mode), st.st_gid)
    except BaseException:
        undo(root, stage, base)
        raise


def undo(root, stage, base):
    cfg = root / base["CFG"]
    st = cfg.stat()
    base["replace"](cfg, (stage / "before-portal-reads/requests.json").read_bytes(), stat.S_IMODE(st.st_mode), st.st_gid)
    for p in paths(root, base).values():
        p.unlink(missing_ok=True)


def show_tables(tables, say):
    for i, t in enumerate(tables):
        say(f"[{i}] table rows={t['rows']} header_rows={t['head']} cols={t['cols']}")
        for j, c in enumerate(t["columns"]):
            say(f"      col {j:<3} header_len={c['head']:<4} first={c['t']}/{c['len']}")


def write_source(probe, name, url, target, ask, secret, say, group, base, guild_hint=None):
    """Owner picks the list and columns from the masked probe; nothing is
    written without y. Existing guild, queries and other sources are kept."""
    need = base["need"]
    if probe["mode"] == "nexacro":
        nx = probe["nexacro"]
        base["show_probe"](nx, say)
        i = int(ask("dataset number: "))
        need(0 <= i < len(nx["datasets"]))
        totals = [t for t in nx["totals"] if i in t["rows_of"]]
        need(totals)
        for j, t in enumerate(totals):
            say(f"  ({j}) {'.'.join(t['path'])}")
        src = {"url": url, "mode": "nexacro", "dataset": nx["datasets"][i]["path"],
               "total": totals[int(ask("server total number: "))]["path"]}
        cols = {c["id"] for c in nx["datasets"][i]["columns"] if c.get("id")}

        def col(v):
            need(v in cols)
            return v
    else:
        show_tables(probe["tables"], say)
        i = int(ask("table number: "))
        need(0 <= i < len(probe["tables"]))
        t = probe["tables"][i]
        skip = ask(f"header rows to skip [{t['head']}]: ").strip()
        src = {"url": url, "mode": "table", "table": i, "skip": int(skip) if skip else t["head"], "cols": t["cols"]}
        need(0 <= src["skip"] <= 20 and 1 <= t["cols"] <= 64)
        empty = " ".join(ask("the list's no-results line exactly as shown (empty: none, an empty list is then unavailable): ").split()) \
            if t["cols"] >= 2 else ""
        if empty:
            need(len(empty) <= 200)
            src["empty"] = empty

        def col(v):
            need(v.isdigit() and int(v) < t["cols"])
            return int(v)
    columns = {}
    for field in ALLOWED[name]:
        v = ask(f"{field} column (empty to skip): ").strip()
        if v:
            columns[field] = col(v)
    need(columns and (name not in ("board", "library") or {"title", "date"} <= set(columns)))
    src["columns"] = columns
    key = ask("row key column for single-record queries (empty: none): ").strip()
    if key:
        src["key"] = col(key)
    owner = ask("owner column, if the list mixes other people's rows (empty: none): ").strip()
    if owner:
        value = secret("your value in the owner column (not echoed): ")
        need(value and len(value) <= 200)
        src["owner"] = {"column": col(owner), "value": value}
    if set(columns) & set(STATE_FIELDS):
        mapping = {}
        while True:
            # Same whitespace rule as the read, which collapses runs and trims.
            label = " ".join(ask("site state label as shown (empty to finish): ").split())
            if not label:
                break
            state = ask(f"  maps to {'/'.join(STATES)}: ").strip()
            need(state in STATES and len(label) <= 200)
            mapping[label] = state
        need(mapping)
        src["mapping"] = mapping
    old = json.loads(target.read_bytes()) if target.exists() else {}
    guild = old.get("guild") or guild_hint or ask("owner guild id: ").strip()
    need(re.fullmatch(r"[1-9]\d{16,19}", guild))
    policy = {"guild": guild, "sources": {**old.get("sources", {}), name: src}, "queries": old.get("queries", {})}
    say(f"{name}: {src['mode']} list, fields {', '.join(columns)}, key={'yes' if key else 'no'}, "
        f"owner filter={'yes' if owner else 'no'}, {len(src.get('mapping', {}))} state labels, "
        f"{len(policy['queries'])} queries kept")
    if ask(f"write {name} into {target}? [y/N] ").strip() != "y":
        say(f"{name}: policy not written")
        return False
    base["replace"](target, (json.dumps(policy, indent=2, ensure_ascii=False) + "\n").encode(), 0o640, group)
    say(f"{name}: policy written root:dori-vault 0640 ({target})")
    return True


def probe(url, stage, name, base):
    vault = pwd.getpwuid(VAULT_UID)
    p = subprocess.run([base["BUN"], str(Path("/") / base["KEEP"] / "portal-read.ts"), "--probe", url], user=VAULT_UID,
                       group=VAULT_UID, extra_groups=[], env={"PATH": "/usr/bin:/bin", "HOME": vault.pw_dir,
                                                              "USER": vault.pw_name, "LANG": "C.UTF-8"},
                       cwd=vault.pw_dir, stdin=subprocess.DEVNULL, capture_output=True, timeout=120)
    base["need"](len(p.stdout) <= 1 << 20)
    out = json.loads(p.stdout)
    base["replace"](stage / f"probe-{name}.json", p.stdout, 0o600)
    if p.returncode != 0 or "error" in out:
        code = out.get("error") if isinstance(out, dict) and out.get("error") in (
            "keeper_busy", "vpn_unavailable", "owner_auth_required") else "unavailable"
        raise RuntimeError(f"{name} probe {code}")
    return out


def ask_urls(ask, say):
    """Without URL arguments the owner types each page's address; empty skips that source."""
    urls = {}
    for name in SOURCES:
        url = ask(f"{name} page URL exactly as the address bar shows it (empty: skip): ").strip()
        if url and URL.fullmatch(url):
            urls[name] = url
        elif url:
            say(f"{name}: URL not accepted, skipped")
    return urls


def probe_and_policies(urls, stage, base):
    urls = urls or ask_urls(input, print)
    if not urls:
        print("no source URL given; nothing probed (run the probe line later)", flush=True)
        return
    if not base["wait_ready"](180):
        sys.exit("INSTALLED; probes deferred: keeper not ready (outside the keep window or VPN down). Later run the "
                 "same line with --probe instead of --install")
    group = pwd.getpwuid(VAULT_UID).pw_gid
    mis = Path("/") / MIS_POLICY
    hint = json.loads(mis.read_bytes()).get("guild") if mis.exists() else None
    probes = {}
    for name, url in urls.items():
        try:
            probes[name] = (probe(url, stage, name, base), url)
        except RuntimeError as e:
            print(f"{e}; other sources continue", flush=True)
    write_sources(probes, Path("/") / POLICY, input, getpass.getpass, print, group, base, hint)


def write_sources(probes, target, ask, secret, say, group, base, hint=None):
    """One bad answer drops only that source; re-run --probe for it later."""
    written = []
    for name, (result, url) in probes.items():
        try:
            if write_source(result, name, url, target, ask, secret, say, group, base, hint):
                written.append(name)
        except (ValueError, KeyError, IndexError, TypeError):
            say(f"{name}: policy not written")
    return written


def parse(argv):
    if not (len(argv) % 2 == 1 and argv[0:1] in (["--install"], ["--probe"])):
        raise ValueError("precondition")
    urls = {}
    for flag, url in zip(argv[1::2], argv[2::2]):
        name = flag[2:]
        if not (flag.startswith("--") and name in SOURCES and name not in urls and URL.fullmatch(url)):
            raise ValueError("precondition")
        urls[name] = url
    return argv[0], urls


def main(argv):
    mode, urls = parse(argv)
    stage = Path.cwd()
    if not (os.geteuid() == 0 and stage.parent == Path("/root") and stage.stat().st_uid == 0
            and stat.S_IMODE(stage.stat().st_mode) == 0o700):
        raise ValueError("precondition")
    base = v2(stage, 0)
    vault = pwd.getpwnam("dori-vault")
    base["need"](vault.pw_uid == VAULT_UID and vault.pw_dir == "/var/lib/dori-vault")
    if mode == "--probe":
        for n, p in paths(Path("/"), base).items():
            base["need"](base["digest"](base["regular"](p, 0)) == PINS[n])
        return probe_and_policies(urls, stage, base)
    apply(Path("/"), stage, 0, base)
    print("INSTALLED; portal.iris.lookup and portal.company.lookup registered", flush=True)
    probe_and_policies(urls, stage, base)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except SystemExit:
        raise
    except Exception as e:
        sys.exit("portal reads v3 stopped: " + (str(e) if isinstance(e, RuntimeError) else type(e).__name__))
