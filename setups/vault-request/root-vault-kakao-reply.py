#!/usr/bin/python3 -I
"""One owner root line: OkDori's KakaoTalk commands for the lead as fixed vault requests of dori-kakao.

  --install          1 shape: /etc/dori-kakao (names, owner, mode, key names) and /etc/sudoers.d/dori-kakao
                       (subject, runas, command paths, the subcommands that kakao allows); refuses unless that
                       command set is exactly PARITY
                     2 install: vault-request with per-request bounds (from the pinned release only),
                       kakao-vault, dori-kakao.json, state, the oriclaw drop-in; root only presses Y: the Discord
                       settings are the vault's own card bot (dori-vault.json discord_card; its reader token copied
                       as root, never the lead's) and owner-self is the room KakaoTalk calls 나와의 채팅
                     3 verify: owner, mode and sha256 of each file, visudo, and a refused probe through the wrapper
                     4 the KakaoTalk watcher on this tree (it reports name-calls): backup, swap, restart only
                       dori-kakao-watch, verify; the old tree is put back on any failure
  --rooms            ask the room allow-list again and replace it (more rooms, ask-only rooms, confirm authors)
  --token            take the vault card bot settings and reader token again (e.g. once dori-vault has one)
  --test-send ID     one fixed text to owner-self, on the owner's answer message ID (one use)
  --rollback         remove the drop-in, both JSON files, kakao-vault and the reader token copy; put back the
                     earlier vault-request (only if this install swapped it) and watcher tree; ledgers, logs and
                     spools stay
okdori's /etc/sudoers.d/dori-kakao line is only read here; a later step narrows it.
Every value root types stays off the screen except aliases, classes and counts; no chat id, token or body."""
from __future__ import annotations

import ast
import fcntl
import grp
import hashlib
import json
import os
import pwd
import re
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ACCOUNT, ACCOUNT_UID, LEAD = "dori-kakao", 995, "oriclaw"
KAKAO_BIN = "/opt/dori-kakao/bin/kakao"
VAULT_BIN = "/opt/dori-kakao/bin/kakao-vault"
WRAPPER = Path("usr/local/bin/vault-request")
CARD_CHECKER = Path("usr/local/libexec/dori-vault/check-card-discord")
KAKAO = Path(KAKAO_BIN[1:])
HELPER = Path(VAULT_BIN[1:])
ETC = Path("etc/dori-kakao")
ROOMS = ETC / "reply-rooms.json"
OKDORI_SUDO = Path("etc/sudoers.d/dori-kakao")
SUDO = Path("etc/sudoers.d/dori-kakao-oriclaw")
VAULT_CFG = Path("etc/dori-vault/dori-kakao.json")
LEAD_CFG = Path("etc/dori-vault/dori-vault.json")
VAULT = Path("var/lib/dori-kakao/vault")
WATCH_ROOMS = Path("var/lib/dori-kakao/state/kakao-rooms.json")
SPOOLS = (Path("var/lib/dori-kakao-drafts"), Path("var/lib/dori-kakao-outbox"))
LOGS = Path("var/log/dori-vault/dori-kakao")
RULE = f"{LEAD} ALL=({ACCOUNT}) NOPASSWD: NOSETENV: /usr/local/bin/vault-request\n"
TEST_TEXT = "짱돌 카톡 답장 시험 1회"
PINS = {
    "kakao-vault": "39998becf522e23068a28d0a9d5e767dc2b48423e282e6104902aecc7c288049",
    "vault-request": "5692d3364c1565cee677b6cef1654edbfd67eaa44f08048d78478bffc40171e3",
    # The wrapper the host runs now; the rollback puts exactly these bytes back.
    "vault-request.before": "2400a2c398905902d1dfcab1fb4e96ab68c1c3423594c0cf5d6d1c620fb7bd91",
}
# Digest of the watcher tree (skills/dori-mode of this release) as tree() computes it.
SRC_TREE = "c4bad2dd795b2bb52516924bb543503805c57f6ce810a3550146c888a2e65302"
WATCH_SRC = Path("opt/dori-kakao/src")
WATCH_NEW = Path("opt/dori-kakao/src.new")
WATCH_BACKUP = Path("opt/dori-kakao/src.before-kakao-vault")
WATCH_UNIT = "dori-kakao-watch.service"
WATCH_LOG = Path("var/lib/dori-kakao-out/watch.log")
BUN = "/opt/dori-kakao/bin/bun"
PROOF_SOCKET = "dori-kakao-proof"
CONFIRM_CHANNEL = "1555211347338199112"
# D-K4: cards and owner replies are read with the vault's own card bot (dori-vault.json); the confirm message an owner
# reply answers is posted by the lead's bot, ZzangDori.
ZZANG_BOT = "1555209184281100320"
LANE_ENV = Path(f"home/{LEAD}/.dori/dori.env")
OWNER_KEY = "DORI_DISCORD_OWNER"
WRAPPER_MARK = ETC / "vault-request.swapped-by-kakao"
SELF_CHAT_NAME, SELF_CHAT_TYPE = "나와의 채팅", "MemoChat"
LIVE_PINS = {
    CARD_CHECKER: "db9e57699fa631deebc30fc6f3ecc27fe03670baaa6c40727da2d9b39f93c15a",
    KAKAO: "42502ae7002c39551df37ef9820c28a46ba720905e4e101b4f1915cbd5c375c0",
}
# What okdori's sudo line reaches (kakao's own allow-list) -> the vault request that gives the lead the same.
PARITY = {
    ("chat", "list"): "kakao.rooms",
    ("chat", "leave"): "kakao.leave",
    ("message", "list"): "kakao.read",
    ("message", "send"): "kakao.reply",
    ("message", "mark-read"): "kakao.mark-read",
    ("message", "upload-tar"): "kakao.send-file",
    ("member", "list"): "kakao.members",
    ("whoami",): "kakao.whoami",
}
USAGE_ONLY = {("help",), ("--help",), ("-h",), ("--version",), ("-V",)}
CHAT = {"pattern": "[0-9]{1,20}", "max_length": 20}
ALIAS = {"pattern": "[a-z0-9][a-z0-9-]{0,31}", "max_length": 32}


def request(kind: str, argv: list[str], *args: dict, timeout: int | None = None) -> dict:
    entry = {"kind": kind, "argv": argv, "args": list(args)}
    return entry if timeout is None else {**entry, "timeout": timeout}


# Large chats and uploads outlast the wrapper's 30-second default (owner: OkDori's level, no needless limits).
REQUESTS = {
    "kakao.rooms": request("read", [KAKAO_BIN, "chat", "list", "--all"], timeout=120),
    "kakao.read": request("read", [VAULT_BIN, "--read", "{0}", "{1}"], CHAT, {"pattern": "[1-9][0-9]{0,2}", "max_length": 3},
                          timeout=120),
    "kakao.read-asked": request("write-outside", [VAULT_BIN, "--read-asked", "{0}", "{1}"], CHAT,
                                {"pattern": "[1-9][0-9]{0,2}", "max_length": 3}, timeout=120),
    # Every request that names a chat passes kakao-vault's ask_rooms gate (D-K5); its -asked twin takes an owner card.
    "kakao.members": request("read", [VAULT_BIN, "--members", "{0}"], CHAT),
    "kakao.members-asked": request("write-outside", [VAULT_BIN, "--members-asked", "{0}"], CHAT),
    "kakao.mark-read": request("read", [VAULT_BIN, "--mark-read", "{0}", "{1}"], CHAT, CHAT),
    "kakao.mark-read-asked": request("write-outside", [VAULT_BIN, "--mark-read-asked", "{0}", "{1}"], CHAT, CHAT),
    "kakao.whoami": request("read", [KAKAO_BIN, "whoami"]),
    "kakao.reply": request("write-outside", [VAULT_BIN, "--send", "{0}", "{1}"], ALIAS,
                           {"pattern": "[0-9a-f]{64}", "max_length": 64}),
    "kakao.send-file": request("write-outside", [VAULT_BIN, "--send-file", "{0}", "{1}"], ALIAS,
                               {"pattern": "[0-9a-f]{64}\\.[a-z0-9]{1,8}", "max_length": 73}, timeout=600),
    "kakao.leave": request("write-outside", [VAULT_BIN, "--leave", "{0}"], ALIAS),
}
SNOWFLAKE = re.compile(r"[1-9][0-9]{16,19}")
RULE_LINE = re.compile(r"(\S+)\s+\S+\s*=\s*(?:\(([^)]*)\)\s*)?((?:[A-Z_]+:\s*)*)(.*)")


class Stop(Exception):
    """A REFUSE line: nothing further is done."""


@dataclass(frozen=True)
class Ids:
    kakao_uid: int
    kakao_gid: int
    lead_uid: int
    lead_gid: int
    root_uid: int = 0
    root_gid: int = 0


def need(ok: bool, why: str) -> None:
    if not ok:
        raise Stop(why)


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def tree(path: Path) -> str:
    """sha256 of '<file sha256>  ./<relative path>' lines in byte order of the path (the MIS lines' tree())."""
    digest = hashlib.sha256()
    for p in sorted(path.rglob("*"), key=lambda p: os.fsencode(str(p))):
        st = p.lstat()
        if stat.S_ISDIR(st.st_mode):
            continue
        need(stat.S_ISREG(st.st_mode), f"/{p} is not a plain file")
        digest.update(f"{sha(p.read_bytes())}  ./{p.relative_to(path)}\n".encode())
    return digest.hexdigest()


def name_of(uid: int, gid: int) -> str:
    try:
        user = pwd.getpwuid(uid).pw_name
    except KeyError:
        user = str(uid)
    try:
        group = grp.getgrgid(gid).gr_name
    except KeyError:
        group = str(gid)
    return f"{user}:{group}"


def describe(path: Path) -> str:
    st = path.lstat()
    kind = ("dir" if stat.S_ISDIR(st.st_mode) else "file" if stat.S_ISREG(st.st_mode)
            else "symlink" if stat.S_ISLNK(st.st_mode) else "other")
    return f"{kind} {name_of(st.st_uid, st.st_gid)} {stat.S_IMODE(st.st_mode):04o}"


def key_names(path: Path) -> list[str]:
    """Names only: top-level JSON keys, or the KEY of each KEY=value line."""
    data = path.read_bytes()[:1 << 20]
    if path.name.endswith(".json"):
        try:
            parsed = json.loads(data)
        except ValueError:
            return ["<not json>"]
        return sorted(parsed) if isinstance(parsed, dict) else [f"<{type(parsed).__name__}>"]
    return [m[1] for m in re.finditer(r"(?m)^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=", data.decode("utf-8", "replace"))]


def sudo_rules(text: str) -> list[tuple[str, str, list[str]]]:
    rules = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") and not line.startswith("#include"):
            continue
        match = RULE_LINE.fullmatch(line)
        if not match or line.startswith(("Defaults", "#include", "@include")):
            rules.append((line.split()[0], "-", ["<not a user rule>"]))
            continue
        commands = [c.strip() for c in match[4].split(",") if c.strip()]
        rules.append((match[1], match[2] or "root", commands))
    return rules


def command_shape(command: str) -> str:
    path, _, args = command.partition(" ")
    return f"{path}(any args)" if not args else f"{path}(fixed args)"


def kakao_commands(source: bytes) -> set[tuple[str, ...]]:
    """The subcommands kakao.py lets through: ALLOWED pairs, ALONE words, and its upload-tar branch."""
    tree = ast.parse(source)
    names: dict[str, object] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            try:
                names[node.targets[0].id] = ast.literal_eval(node.value)
            except ValueError:
                continue
    commands = {tuple(pair) for pair in names.get("ALLOWED", set())}
    commands |= {(word,) for word in names.get("ALONE", set())}
    if b'("message", "upload-tar")' in source:
        commands.add(("message", "upload-tar"))
    return commands


def shape(root: Path, say: Callable[[str], None]) -> None:
    etc = root / ETC
    say(f"SHAPE /{ETC} {describe(etc)}")
    for path in sorted(etc.iterdir()):
        line = f"  {path.name} {describe(path)}"
        if stat.S_ISREG(path.lstat().st_mode):
            line += " keys=" + (",".join(key_names(path)) or "-")
        say(line)
    for sudo in (OKDORI_SUDO, SUDO):
        path = root / sudo
        if not os.path.lexists(path):
            say(f"SHAPE /{sudo} absent")
            continue
        say(f"SHAPE /{sudo} {describe(path)}")
        for subject, runas, commands in sudo_rules(path.read_text()):
            say(f"  rule subject={subject} runas={runas} commands={','.join(command_shape(c) for c in commands)}")


def parity(root: Path, say: Callable[[str], None]) -> None:
    """okdori's line must reach exactly what PARITY gives the lead, through kakao's own allow-list."""
    rules = sudo_rules((root / OKDORI_SUDO).read_text())
    allowed = kakao_commands((root / KAKAO).read_bytes())
    say("PARITY kakao subcommands: " + ", ".join(" ".join(c) for c in sorted(allowed)))
    expected = [("okdori", ACCOUNT, [KAKAO_BIN])]
    problems = []
    if rules != expected:
        problems.append(f"sudo rules are {[(s, r, [command_shape(c) for c in cs]) for s, r, cs in rules]}, "
                        f"expected okdori runas {ACCOUNT} {KAKAO_BIN}(any args)")
    if extra := allowed - set(PARITY) - USAGE_ONLY:
        problems.append("the line permits more than the vault requests: " + ", ".join(" ".join(c) for c in sorted(extra)))
    if missing := set(PARITY) - allowed:
        problems.append("the vault requests give more than the line: " + ", ".join(" ".join(c) for c in sorted(missing)))
    for problem in problems:
        say("REFUSE parity: " + problem)
    need(not problems, "okdori's command set differs from the vault requests; nothing installed")
    for command, name in sorted(PARITY.items()):
        say(f"PASS parity {' '.join(command)} -> {name}")


def regular(path: Path, uid: int) -> bytes:
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_uid == uid and not st.st_mode & 0o022 and st.st_nlink == 1,
         f"/{path} is not a plain file owned by {uid}")
    return path.read_bytes()


def put(path: Path, data: bytes, mode: int, uid: int, gid: int) -> None:
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".")
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            os.fchown(out.fileno(), uid, gid)
            os.fchmod(out.fileno(), mode)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
    finally:
        Path(temp).unlink(missing_ok=True)


def directory(path: Path, mode: int, uid: int, gid: int) -> None:
    if not os.path.lexists(path):
        path.mkdir(mode=mode)
        os.chown(path, uid, gid)
        path.chmod(mode)
    st = path.lstat()
    need(stat.S_ISDIR(st.st_mode) and (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (uid, gid, mode),
         f"/{path} exists with another owner or mode")


def keep_file(path: Path, uid: int, gid: int) -> None:
    """Ledgers and logs: created empty once, never reset."""
    if not os.path.lexists(path):
        put(path, b"", 0o600, uid, gid)
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_uid == uid and stat.S_IMODE(st.st_mode) == 0o600,
         f"/{path} exists with another owner or mode")


def ask_ids(ask: Callable[[str], str], prompt: str) -> list[str]:
    answer = ask(prompt).strip()
    ids = [part.strip() for part in answer.split(",") if part.strip()]
    need(all(re.fullmatch(r"[0-9]{1,20}", i) for i in ids), "ids are digits only")
    return ids


def yes(ask: Callable[[str], str], prompt: str) -> bool:
    return ask(prompt).strip().lower() in ("", "y", "yes")


def known_rooms(root: Path) -> dict[str, dict]:
    """The watcher's room list (name -> id, type); root reads it, only names reach the screen."""
    try:
        known = json.loads((root / WATCH_ROOMS).read_bytes())
    except (OSError, ValueError):
        return {}
    if not isinstance(known, dict):
        return {}
    return {n: v for n, v in known.items() if isinstance(v, dict) and re.fullmatch(r"[0-9]{1,20}", str(v.get("id")))}


def label(name: str | None) -> str:
    """A room as the screen may show it: the watcher names a room without a display name by its chat id."""
    return name if name and not re.fullmatch(r"[0-9]+", name) else "(no name on record)"


def picker(known: dict[str, dict], ask: Callable[[str], str], say: Callable[[str], None]) -> Callable[[str], str | None]:
    names = sorted(known)
    say(f"rooms the watcher knows: {len(names)}")
    for i, name in enumerate(names, 1):
        say(f"  [{i}] {label(name)}")

    def pick(prompt: str) -> str | None:
        answer = ask(prompt).strip()
        if not answer:
            return None
        need(answer.isdigit() and 1 <= int(answer) <= len(names), "pick a listed number")
        return str(known[names[int(answer) - 1]]["id"])
    return pick


def owner_self(root: Path, ask: Callable[[str], str], say: Callable[[str], None]) -> dict:
    """D-K3: the owner's self chat, found by KakaoTalk's own name or memo-chat type; Y keeps it, n picks by number."""
    known = known_rooms(root)
    found = [n for n, v in known.items() if n == SELF_CHAT_NAME or v.get("type") == SELF_CHAT_TYPE]
    if len(found) == 1:
        say(f"owner-self = {label(found[0])} (standing)")
        if yes(ask, "이대로? [Y/n] "):
            return {"owner-self": {"chat": str(known[found[0]]["id"]), "class": "standing"}}
    chat = picker(known, ask, say)("number of the owner's own chat (나와의 채팅) for owner-self [Enter = none]: ")
    return {} if chat is None else {"owner-self": {"chat": chat, "class": "standing"}}


def ask_rooms(root: Path, ask: Callable[[str], str], say: Callable[[str], None]) -> dict:
    """--rooms (D-K1): owner-self, then further rooms by number; names are shown, ids never."""
    rooms = owner_self(root, ask, say)
    pick = picker(known_rooms(root), ask, say)
    while (chat := pick("another room number to allow [Enter = done]: ")) is not None:
        alias = ask("  alias (a-z 0-9 -): ").strip()
        need(re.fullmatch(ALIAS["pattern"], alias) is not None and alias not in rooms and not alias.startswith("zz-probe"),
             "alias must be new and match [a-z0-9][a-z0-9-]{0,31}")
        kind = ask("  class standing|confirm (confirm = spouse rule, owner card or owner reply): ").strip()
        need(kind in ("standing", "confirm"), "class is standing or confirm")
        rooms[alias] = {"chat": chat, "class": kind}
    asked = []
    while (chat := pick("room number read only on the owner's ask (D-K5) [Enter = done]: ")) is not None:
        asked.append(chat)
    authors = ask_ids(ask, "KakaoTalk user ids under the spouse-confirm rule, comma-separated [Enter = none]: ")
    listed = ", ".join(alias + "=" + entry["class"] for alias, entry in rooms.items()) or "none: every send refused"
    say(f"allow-list: {len(rooms)} rooms ({listed}), {len(asked)} ask-only rooms, {len(authors)} confirm authors")
    return {"rooms": rooms, "confirm_authors": authors, "ask_rooms": asked}


def env_values(text: str, key: str) -> list[str]:
    return [m[2] for m in re.finditer(rf"(?m)^[ \t]*(?:export[ \t]+)?{key}[ \t]*=[ \t]*([\"']?)([A-Za-z0-9_.,-]+)\1[ \t]*$", text)]


def vault_card(root: Path) -> tuple[dict, str, str] | None:
    """The vault's own card bot (dori-vault.json discord_card) and its reader token, read as root and never shown."""
    try:
        card = json.loads((root / LEAD_CFG).read_bytes())["discord_card"]
        settings = {"owner_id": str(card["owner_id"]), "card_bot_id": str(card["card_bot_id"]),
                    "allowed_channel_ids": [str(c) for c in card["allowed_channel_ids"]]}
        source = "/" + str(card["token_env"]).lstrip("/")
        st = (root / source[1:]).lstat()
        need(stat.S_ISREG(st.st_mode) and not st.st_mode & 0o077 and st.st_nlink == 1, f"{source} is not a private file")
        tokens = env_values((root / source[1:]).read_text(), "DISCORD_BOT_TOKEN")
        need(len(tokens) == 1 and re.fullmatch(r"[A-Za-z0-9_.-]{20,200}", tokens[0]) is not None, f"{source} holds no token")
        need(all(SNOWFLAKE.fullmatch(i) for i in [settings["owner_id"], settings["card_bot_id"], *settings["allowed_channel_ids"]])
             and bool(settings["allowed_channel_ids"]), "dori-vault.json discord_card ids are not Discord ids")
        return settings, tokens[0], source
    except (OSError, ValueError, KeyError, TypeError, AttributeError, Stop):
        return None


def lead_owners(root: Path, ids: Ids) -> list[str]:
    """Only DORI_DISCORD_OWNER of the lead's env file, to cross-check the owner id; nothing else of it is read."""
    try:
        text = regular(root / LANE_ENV, ids.lead_uid).decode("utf-8", "replace")
    except (OSError, Stop):
        return []
    return [o for v in env_values(text, OWNER_KEY) for o in v.split(",") if o]


def discord_settings(root: Path, ids: Ids, ask: Callable[[str], str],
                     say: Callable[[str], None]) -> tuple[dict | None, dict | None, str]:
    """D-K4: cards and owner replies are read with the vault's own card bot, never the lead's; one Y accepts it."""
    vault = vault_card(root)
    if vault and vault[0]["owner_id"] in lead_owners(root, ids):
        card, token, source = vault
        say(f"Discord checks: owner {card['owner_id']} (dori-vault.json, same as {OWNER_KEY}), card bot "
            f"{card['card_bot_id']} (the vault's own), card channels {','.join(card['allowed_channel_ids'])}; owner replies "
            f"answer the lead bot {ZZANG_BOT}'s confirm in {CONFIRM_CHANNEL}")
        say(f"reader token: the vault card bot's ({source}) copied to /{VAULT}/discord.env (dori-kakao 0600, never shown)")
        reply = {"channel_id": CONFIRM_CHANNEL, "bot_id": ZZANG_BOT}
    else:
        card, reply, token = None, None, ""
        say("Discord checks: no vault card bot with a matching owner in /etc/dori-vault/dori-vault.json (discord_card); "
            "cards and owner replies stay refused until there is one (then --token); name-calls work")
    need(yes(ask, "이대로? [Y/n] "), "not confirmed; nothing installed")
    return card, reply, token


def token_env(token: str) -> bytes:
    if not token:
        return b"# empty: Discord cards and owner replies are refused until the vault card bot is set (--token)\n"
    need(re.fullmatch(r"[A-Za-z0-9_.-]{20,200}", token) is not None, "that is not a bot token")
    return f"DISCORD_BOT_TOKEN={token}\n".encode()


def vault_config(card: dict | None, reply: dict | None) -> dict:
    home = "/" + str(VAULT)
    config = {"redact_from": [f"{home}/discord.env"], "card_checker": [VAULT_BIN, "--check"], "requests": REQUESTS}
    if card is not None and reply is not None:
        config["discord_card"] = {**card, "token_env": f"{home}/discord.env", "replay_ledger": f"{home}/discord-replay.log"}
        config["owner_reply"] = reply
    return config


def apply(root: Path, ids: Ids, helper: bytes, wrapper: bytes, rooms: dict, card: dict | None, reply: dict | None,
          token: str, run: Callable[..., subprocess.CompletedProcess]) -> None:
    created: list[Path] = []
    wrapper_before = None
    try:
        current = sha(regular(root / WRAPPER, ids.root_uid))
        need(current in (PINS["vault-request.before"], PINS["vault-request"]),
             "/usr/local/bin/vault-request is neither the pinned release nor this one")
        if current != PINS["vault-request"]:
            # Optional per-request bounds only; every existing account config runs unchanged on it.
            wrapper_before = (root / WRAPPER).read_bytes()
            put(root / WRAPPER, wrapper, 0o755, ids.root_uid, ids.root_gid)
            # The rollback puts the earlier wrapper back only when this mark says this install swapped it.
            put(root / WRAPPER_MARK, f"{PINS['vault-request.before']}\n".encode(), 0o640, ids.root_uid, ids.root_gid)
            created.append(root / WRAPPER_MARK)
        directory(root / VAULT, 0o700, ids.kakao_uid, ids.kakao_gid)
        put(root / VAULT / "discord.env", token_env(token), 0o600, ids.kakao_uid, ids.kakao_gid)
        created.append(root / VAULT / "discord.env")
        for ledger in ("discord-replay.log", "kakao-replay.log"):
            keep_file(root / VAULT / ledger, ids.kakao_uid, ids.kakao_gid)
        for spool in SPOOLS:
            # The lead may create files there but not list them; sticky: it cannot remove another's.
            directory(root / spool, 0o1730, ids.kakao_uid, ids.lead_gid)
        directory(root / LOGS, 0o750, ids.root_uid, ids.kakao_gid)
        for log in ("requests.jsonl", "reply.jsonl"):
            keep_file(root / LOGS / log, ids.kakao_uid, ids.kakao_gid)
        for path, data, mode, gid in (
                (HELPER, helper, 0o755, ids.root_gid),
                (ROOMS, json.dumps(rooms, indent=2, ensure_ascii=False).encode() + b"\n", 0o640, ids.kakao_gid),
                (VAULT_CFG, json.dumps(vault_config(card, reply), indent=2).encode() + b"\n", 0o644, ids.root_gid)):
            put(root / path, data, mode, ids.root_uid, gid)
            created.append(root / path)
        staged = root / SUDO.parent / ".dori-kakao-oriclaw.new"
        put(staged, RULE.encode(), 0o440, ids.root_uid, ids.root_gid)
        created.append(staged)
        need(run(["/usr/sbin/visudo", "-cqf", str(staged)]).returncode == 0, "visudo refused the drop-in")
        os.replace(staged, root / SUDO)
        created.append(root / SUDO)
        need(run(["/usr/sbin/visudo", "-cq"]).returncode == 0, "visudo refused the whole sudoers after the drop-in")
    except BaseException:
        for path in reversed(created):
            path.unlink(missing_ok=True)
        if wrapper_before is not None:
            put(root / WRAPPER, wrapper_before, 0o755, ids.root_uid, ids.root_gid)
        raise


def verify(root: Path, ids: Ids, helper_sha: str, run: Callable[..., subprocess.CompletedProcess],
           say: Callable[[str], None]) -> None:
    expected = [(HELPER, ids.root_uid, ids.root_gid, 0o755), (ROOMS, ids.root_uid, ids.kakao_gid, 0o640),
                (VAULT_CFG, ids.root_uid, ids.root_gid, 0o644), (SUDO, ids.root_uid, ids.root_gid, 0o440),
                (VAULT / "discord.env", ids.kakao_uid, ids.kakao_gid, 0o600),
                (VAULT / "discord-replay.log", ids.kakao_uid, ids.kakao_gid, 0o600),
                (VAULT / "kakao-replay.log", ids.kakao_uid, ids.kakao_gid, 0o600),
                (LOGS / "requests.jsonl", ids.kakao_uid, ids.kakao_gid, 0o600),
                (LOGS / "reply.jsonl", ids.kakao_uid, ids.kakao_gid, 0o600),
                (VAULT, ids.kakao_uid, ids.kakao_gid, 0o700), (LOGS, ids.root_uid, ids.kakao_gid, 0o750),
                *[(spool, ids.kakao_uid, ids.lead_gid, 0o1730) for spool in SPOOLS]]
    for path, uid, gid, mode in expected:
        st = (root / path).lstat()
        ok = (st.st_uid, st.st_gid, stat.S_IMODE(st.st_mode)) == (uid, gid, mode)
        digest = f" sha256:{sha((root / path).read_bytes())[:12]}" if stat.S_ISREG(st.st_mode) and path not in (
            VAULT / "discord.env",) else ""
        say(f"{'PASS' if ok else 'REFUSE'} /{path} {name_of(st.st_uid, st.st_gid)} {stat.S_IMODE(st.st_mode):04o}{digest}")
        need(ok, f"/{path} has the wrong owner or mode")
    need(sha((root / HELPER).read_bytes()) == helper_sha, "installed kakao-vault is not the pinned file")
    say(f"PASS kakao-vault sha256 {helper_sha}")
    need(sha(regular(root / WRAPPER, ids.root_uid)) == PINS["vault-request"], "installed vault-request is not the pinned file")
    say(f"PASS /{WRAPPER} sha256 {PINS['vault-request']} (per-request bounds)")
    probe = run(["/" + str(WRAPPER), "kakao.reply", "zz-probe-unlisted", "0" * 64, "--card", "kakao:1/1"],
                as_kakao=True)
    last = json.loads((root / LOGS / "reply.jsonl").read_text().splitlines()[-1])
    ok = probe.returncode == 2 and probe.stderr.strip() == b"card" and last["result"] == "room-not-allowed"
    say(f"{'PASS' if ok else 'REFUSE'} probe through vault-request: rc {probe.returncode}, "
        f"checker result {last['result']} (unlisted room, nothing sent)")
    need(ok, "the wrapper probe did not refuse as expected")


def test_send(root: Path, ids: Ids, basis: str, run: Callable[..., subprocess.CompletedProcess],
              say: Callable[[str], None]) -> None:
    """D-K3: the owner's answer message is the one-use basis, consumed in the card ledger so no card can reuse it."""
    need(SNOWFLAKE.fullmatch(basis) is not None, "the basis is a Discord message id")
    rooms = json.loads(regular(root / ROOMS, ids.root_uid))
    need("owner-self" in rooms.get("rooms", {}), "owner-self is not in the allow-list (run --rooms)")
    data = TEST_TEXT.encode()
    digest = sha(data)
    args = json.dumps(["owner-self", digest], ensure_ascii=False, separators=(",", ":")).encode()
    line = f"vault: {ACCOUNT} kakao.reply {sha(args)}"
    ledger = root / VAULT / "discord-replay.log"
    fd = os.open(ledger, os.O_RDWR | os.O_APPEND | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as file:
        fcntl.flock(fd, fcntl.LOCK_EX)
        need(not any(row.split(b" ", 1)[0] == basis.encode() for row in file.read().splitlines()),
             f"basis {basis} was already used; nothing sent")
        row = f"{basis} {sha(line.encode())}\n".encode()
        need(os.write(fd, row) == len(row), "ledger write failed; nothing sent")
        os.fsync(fd)
    draft = root / SPOOLS[0] / f"{digest}.txt"
    draft.unlink(missing_ok=True)
    put(draft, data, 0o600, ids.kakao_uid, ids.kakao_gid)
    result = run([VAULT_BIN if root == Path("/") else str(root / HELPER), "--send", "owner-self", digest], as_kakao=True)
    say(f"{'PASS' if result.returncode == 0 else 'REFUSE'} test send rc {result.returncode} alias owner-self "
        f"chars {len(TEST_TEXT)} (basis {basis} now used)")
    need(result.returncode == 0, "the test send did not succeed; the basis stays used, confirm on the phone first")


def watcher_up(root: Path, ids: Ids, run: Callable[..., subprocess.CompletedProcess], since: int) -> bool:
    """Restart only dori-kakao-watch; up = active and a KAKAO_PROOF_READY written after `since` bytes of its log."""
    if run(["/usr/bin/systemctl", "restart", WATCH_UNIT]).returncode != 0:
        return False
    end = time.monotonic() + 60
    while time.monotonic() < end:
        with open(root / WATCH_LOG, "rb") as log:
            log.seek(since)
            ready = b"KAKAO_PROOF_READY" in log.read()
        if ready and run(["/usr/bin/systemctl", "is-active", "--quiet", WATCH_UNIT]).returncode == 0:
            return True
        time.sleep(1)
    return False


def reports_name_calls(ids: Ids, run: Callable[..., subprocess.CompletedProcess]) -> bool:
    """The installed proof code on a fake event (a row the watcher marked as a name-call), then the live socket."""
    script = ('import { handleKakaoProofRequest } from "/opt/dori-kakao/src/setups/discord-aoe/kakao-proof.ts";'
              'const row = { channel_id: "1", id: "2", author_id: "3", author_kind: "member",'
              ' sent_at: Date.now() / 1000, content: "x", mentions_self: true };'
              'console.log(JSON.stringify(handleKakaoProofRequest(\'{"chat":"1","log":"2","text":""}\', new Map([["1/2", row]]))));')
    fake = run([BUN, "-e", script], as_kakao=True)
    try:
        if fake.returncode != 0 or json.loads(fake.stdout).get("mentions_self") is not True:
            return False
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
            peer.settimeout(5)
            peer.connect("\0" + PROOF_SOCKET)
            _, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            peer.sendall(b'{"chat":"0","log":"0","text":""}\n')
            answer = json.loads(peer.recv(16384))
        return uid == ids.kakao_uid and answer.get("found") is False
    except (OSError, ValueError, AttributeError):
        return False


def redeploy_watcher(root: Path, ids: Ids, stage: Path, run: Callable[..., subprocess.CompletedProcess],
                     say: Callable[[str], None]) -> None:
    src, new, backup = root / WATCH_SRC, root / WATCH_NEW, root / WATCH_BACKUP
    need(not os.path.lexists(backup), f"/{WATCH_BACKUP} exists: an earlier redeploy was not rolled back")
    st = src.lstat()
    need(stat.S_ISDIR(st.st_mode) and st.st_uid == ids.root_uid, f"/{WATCH_SRC} is not root's directory")
    old = tree(src)
    shutil.rmtree(new, ignore_errors=True)
    new.mkdir(mode=0o755)
    with tarfile.open(stage / "dori-mode-src.tar") as archive:
        archive.extractall(new, filter="data")
    for path in [new, *new.rglob("*")]:
        os.lchown(path, ids.root_uid, ids.root_gid)
        path.chmod(0o755 if path.is_dir() or path.stat().st_mode & 0o111 else 0o644)
    need(tree(new) == SRC_TREE, "the staged watcher tree is not the pinned one")
    since = (root / WATCH_LOG).stat().st_size
    os.rename(src, backup)
    os.rename(new, src)
    if watcher_up(root, ids, run, since) and reports_name_calls(ids, run):
        say(f"PASS watcher on this tree (tree sha256 {SRC_TREE[:12]}, was {old[:12]}): only {WATCH_UNIT} restarted, "
            f"active, proof socket answers, mentions_self on a fake name-call; old tree kept at /{WATCH_BACKUP}")
        return
    shutil.rmtree(src)
    os.rename(backup, src)
    back = "restored and running" if watcher_up(root, ids, run, (root / WATCH_LOG).stat().st_size) else (
        f"restored but NOT running: systemctl restart {WATCH_UNIT}")
    raise Stop(f"the new watcher did not come up or report name-calls; old tree {back}")


def rollback(root: Path, ids: Ids, stage: Path, run: Callable[..., subprocess.CompletedProcess],
             say: Callable[[str], None]) -> None:
    for path in (SUDO, VAULT_CFG, ROOMS, HELPER, VAULT / "discord.env"):
        existed = os.path.lexists(root / path)
        (root / path).unlink(missing_ok=True)
        say(f"PASS /{path} {'removed' if existed else 'already absent'}")
    need(run(["/usr/sbin/visudo", "-cq"]).returncode == 0, "visudo refused the sudoers after removal")
    if os.path.lexists(root / WRAPPER_MARK):
        before = regular(stage / "vault-request.before", ids.root_uid)
        need(sha(before) == PINS["vault-request.before"], "staged earlier vault-request is not the pinned file")
        put(root / WRAPPER, before, 0o755, ids.root_uid, ids.root_gid)
        (root / WRAPPER_MARK).unlink()
        say(f"PASS /{WRAPPER} back to the earlier release (sha256 {sha(before)[:12]})")
    else:
        say(f"PASS /{WRAPPER} left as it was: this install did not swap it")
    if os.path.lexists(root / WATCH_BACKUP):
        shutil.rmtree(root / WATCH_SRC)
        os.rename(root / WATCH_BACKUP, root / WATCH_SRC)
        need(watcher_up(root, ids, run, (root / WATCH_LOG).stat().st_size),
             f"earlier watcher tree is back but not running: systemctl restart {WATCH_UNIT}")
        say(f"PASS watcher back on the earlier tree (sha256 {tree(root / WATCH_SRC)[:12]}), running")
    else:
        say("PASS watcher: no redeploy to undo")
    say(f"PASS kept: /{VAULT} (ledgers), /{LOGS}, {', '.join('/' + str(s) for s in SPOOLS)}; /{OKDORI_SUDO} untouched")


def runner(ids: Ids) -> Callable[..., subprocess.CompletedProcess]:
    def run(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
        if not as_kakao:
            return subprocess.run(argv, capture_output=True, timeout=60, check=False)
        return subprocess.run(argv, user=ids.kakao_uid, group=ids.kakao_gid, extra_groups=[], cwd="/",
                              env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": "/var/lib/dori-kakao",
                                   "SUDO_UID": str(ids.lead_uid)},
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=60, check=False)
    return run


def install(root: Path, ids: Ids, stage: Path, ask: Callable[[str], str], say: Callable[[str], None],
            run: Callable[..., subprocess.CompletedProcess]) -> None:
    shape(root, say)
    parity(root, say)
    for path, pin in LIVE_PINS.items():
        need(sha(regular(root / path, ids.root_uid)) == pin, f"/{path} is not the pinned release")
    helper, wrapper = regular(stage / "kakao-vault", ids.root_uid), regular(stage / "vault-request", ids.root_uid)
    need(sha(helper) == PINS["kakao-vault"], "staged kakao-vault is not the pinned file")
    need(sha(wrapper) == PINS["vault-request"], "staged vault-request is not the pinned file")
    need(sha(regular(stage / "vault-request.before", ids.root_uid)) == PINS["vault-request.before"],
         "staged earlier vault-request (for rollback) is not the pinned file")
    for path in (HELPER, VAULT_CFG, ROOMS, SUDO):
        need(not os.path.lexists(root / path), f"/{path} exists: already installed (rollback line first)")
    card, reply, token = discord_settings(root, ids, ask, say)
    rooms = {"rooms": owner_self(root, ask, say), "confirm_authors": [], "ask_rooms": []}
    say(f"allow-list: {', '.join(rooms['rooms']) or 'empty: every send refused'}; more rooms later with --rooms")
    apply(root, ids, helper, wrapper, rooms, card, reply, token.strip(), run)
    say("PASS installed")
    try:
        verify(root, ids, PINS["kakao-vault"], run, say)
        redeploy_watcher(root, ids, stage, run, say)
    except Exception as error:
        # Nothing of a half-verified install stays live: the same steps as the rollback line.
        say(f"REFUSE {error if isinstance(error, Stop) else type(error).__name__}; rolling back")
        rollback(root, ids, stage, run, say)
        raise Stop("install did not verify; rolled back, nothing of this line stays installed") from None


def main(argv: list[str]) -> None:
    need(os.geteuid() == 0, "run as root")
    stage = Path.cwd()
    st = stage.stat()
    need(stage.parent == Path("/root") and st.st_uid == 0 and stat.S_IMODE(st.st_mode) == 0o700,
         "run from a fresh 0700 stage under /root")
    kakao, lead = pwd.getpwnam(ACCOUNT), pwd.getpwnam(LEAD)
    need(kakao.pw_uid == ACCOUNT_UID and kakao.pw_dir == "/var/lib/dori-kakao", "dori-kakao is not UID 995")
    ids = Ids(kakao.pw_uid, kakao.pw_gid, lead.pw_uid, lead.pw_gid)
    root, run = Path("/"), runner(ids)
    match argv:
        case ["--install"]:
            install(root, ids, stage, input, lambda line: print(line, flush=True), run)
        case ["--rooms"]:
            regular(root / ROOMS, 0)
            put(root / ROOMS, json.dumps(ask_rooms(root, input, print), indent=2, ensure_ascii=False).encode() + b"\n",
                0o640, 0, ids.kakao_gid)
            print("PASS allow-list replaced")
        case ["--token"]:
            regular(root / VAULT_CFG, 0)
            card, reply, token = discord_settings(root, ids, input, print)
            need(card is not None, "no vault card bot yet; nothing changed")
            config = {**json.loads((root / VAULT_CFG).read_bytes()), **vault_config(card, reply)}
            put(root / VAULT / "discord.env", token_env(token), 0o600, ids.kakao_uid, ids.kakao_gid)
            put(root / VAULT_CFG, json.dumps(config, indent=2).encode() + b"\n", 0o644, 0, 0)
            print("PASS vault card bot settings and reader token replaced")
        case ["--test-send", basis]:
            test_send(root, ids, basis, run, print)
        case ["--rollback"]:
            rollback(root, ids, stage, run, print)
        case _:
            raise Stop("usage: --install | --rooms | --token | --test-send ID | --rollback")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main(sys.argv[1:])
    except Stop as stop:
        print(f"REFUSE {stop}", flush=True)
        raise SystemExit(3) from None
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"REFUSE stopped: {type(error).__name__}", flush=True)
        raise SystemExit(1) from None
