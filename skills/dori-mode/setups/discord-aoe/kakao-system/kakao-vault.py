#!/usr/bin/python3 -I
"""The KakaoTalk watcher account's fixed vault requests (vault-request, /etc/dori-vault/dori-kakao.json) for the lead.

    kakao-vault --check                 card_checker: one JSON request on stdin, exit 0 approves
    kakao-vault --send ALIAS SHA256     kakao.reply: the draft <SHA256>.txt from the drafts directory
    kakao-vault --send-file ALIAS FILE  kakao.send-file: FILE = <sha256>.<ext> from the outbox
    kakao-vault --leave ALIAS           kakao.leave
    kakao-vault --read CHAT COUNT       kakao.read: refuses a room the owner keeps for his ask (ask_rooms)
    kakao-vault --read-asked CHAT COUNT kakao.read-asked: that read, after an owner card
    kakao-vault --members[-asked] CHAT  kakao.members[-asked]; --mark-read[-asked] CHAT LOG  kakao.mark-read[-asked]
kakao.rooms and kakao.whoami run /opt/dori-kakao/bin/kakao directly. Together they
are OkDori's kakao command set and no more, with no count limits (owner 1580208472912568363: OkDori's level).

Rooms to send to or leave are aliases in the root-owned allow-list (reply-rooms.json: rooms alias -> chat id and
class standing|confirm, confirm_authors, ask_rooms). An empty allow-list refuses every send. Bodies and files never
travel in argv up to here: the lead writes them under their own sha256, which the operation, and so any card, binds.

Basis (--card), OkDori's rule for every room (owner D-K1, Q847): the owner named the room, or someone called this
Dori by name there.
  owner card   a one-use owner Discord card (check-card-discord: owner ✅, ⛔ wins, 24 h, unedited)
  owner reply  reply:<message id>: the owner's ok-type Discord reply, at most 30 minutes old, to the lead bot's
               unedited confirm posted before it in the confirm channel, also at most 30 minutes old: first line
               "<alias> 에 이렇게 보낼게: <summary>", last line the body's full sha256 as inline code. The lead
               writes that text, so the owner approves the lead's summary; the hash binds the exact body. One use,
               ⛔ on either message or any other reply refuses, and the whole check has one 8-second deadline
  name-call    kakao:<chat>/<log>: a message in that same room, at most 30 minutes old, that the watcher's proof
               socket says called this Dori by name; one send per message
kakao.leave and kakao.read-asked take the owner card only. The spouse-confirm rule: a `confirm` room, or a name-call
by an author in confirm_authors, takes the owner card or the owner reply.

Refusals exit 2 with `KAKAO_VAULT_REFUSED <code>`. The wrapper reports any checker refusal as `card`; the exact code
is in reply.jsonl, which holds alias, sha256 prefix, size, evidence kind and result only: never a body, file, chat id
or card link."""
from __future__ import annotations

import datetime as dt
import errno
import fcntl
import hashlib
import http.client
import json
import os
import pwd
import re
import runpy
import signal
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
from typing import BinaryIO, Callable

ROOMS = Path("/etc/dori-kakao/reply-rooms.json")
DRAFTS = Path("/var/lib/dori-kakao-drafts")
OUTBOX = Path("/var/lib/dori-kakao-outbox")
SCRATCH = Path("/var/lib/dori-kakao/state")
TRIGGERS = Path("/var/lib/dori-kakao/vault/kakao-replay.log")
LOG = Path("/var/log/dori-vault/dori-kakao/reply.jsonl")
KAKAO = ["/opt/dori-kakao/bin/kakao"]
DISCORD_CHECKER = ["/usr/local/libexec/dori-vault/check-card-discord"]
CARD_LIB = Path("/usr/local/libexec/dori-vault/check-card-discord")
VAULT_CONFIG = Path("/etc/dori-vault/dori-kakao.json")
PROOF_SOCKET = "dori-kakao-proof"
# The allow-list is root's; the watcher (proof socket server) is this same account. Tests substitute both.
CONFIG_OWNER = 0
WATCHER_UID: int | None = None

ALIAS = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")
SHA = re.compile(r"[0-9a-f]{64}")
FILE = re.compile(r"([0-9a-f]{64})\.[a-z0-9]{1,8}")
CHAT = re.compile(r"[0-9]{1,20}")
COUNT = re.compile(r"[1-9][0-9]{0,2}")
TRIGGER = re.compile(r"kakao:([0-9]{1,20})/([0-9]{1,20})")
TRIGGER_ROW = re.compile(rb"[0-9]{1,20}/[0-9]{1,20}\n")
REPLY = re.compile(r"reply:([1-9][0-9]{0,19})")
# The lead's confirm: first line `<alias> 에 이렇게 보낼게: <summary>`, last line the body's sha256 as inline code.
CONFIRM_FIRST = re.compile(r"([a-z0-9][a-z0-9-]{0,31}) 에 이렇게 보낼게: \S.*")
CONFIRM_LAST = re.compile(r"`([0-9a-f]{64})`")
YES = frozenset({"ok", "okay", "ㅇㅋ", "오케이", "ㅇㅇ", "응", "어", "네", "예", "좋아", "그래", "보내", "보내줘",
                 "ㄱㄱ", "고", "yes", "y", "✅", "👍"})
MAX_CHARS = 2000
MAX_BYTES = 4 * MAX_CHARS
MAX_UPLOAD = 300 * 1024 * 1024
MAX_FILE = 64 * 1024
MAX_REPLY = 16384
MAX_OUTPUT = 1024 * 1024
TRIGGER_AGE = 30 * 60
REPLY_AGE = 30 * 60
# All Discord reads of one owner-reply check, under the wrapper's 10-second checker bound.
REPLY_DEADLINE = 8
CHECK_TIMEOUT = 9
# Each stays under its request's wrapper bound (dori-kakao.json: 30 s default, 120 s reads, 600 s send-file).
KAKAO_TIMEOUT = 25
READ_TIMEOUT = 110
UPLOAD_TIMEOUT = 590


class Refused(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class Late(Exception):
    """The owner-reply deadline passed during a Discord read."""


def late(_signum: int, _frame: object) -> None:
    raise Late


@dataclass(frozen=True, slots=True)
class AllowList:
    rooms: dict[str, tuple[str, bool]]
    confirm_authors: frozenset[str]
    ask_rooms: frozenset[str]


@dataclass(frozen=True, slots=True)
class Room:
    chat: str
    confirm: bool
    confirm_authors: frozenset[str]


def owned(fd: int, owner: int, forbidden: int) -> int:
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_mode & forbidden or info.st_nlink != 1:
        os.close(fd)
        raise Refused("config")
    return fd


def allow_list() -> AllowList:
    try:
        fd = owned(os.open(ROOMS, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), CONFIG_OWNER, 0o022)
        with os.fdopen(fd, "rb") as file:
            data = file.read(MAX_FILE + 1)
        config = json.loads(data) if len(data) <= MAX_FILE else None
    except (OSError, ValueError, RecursionError):
        raise Refused("config") from None
    match config:
        case {"rooms": dict(rooms), "confirm_authors": list(authors), "ask_rooms": list(asked)} if all(
                isinstance(i, str) and CHAT.fullmatch(i) for i in [*authors, *asked]):
            pass
        case _:
            raise Refused("config")
    entries = {}
    for name, entry in rooms.items():
        match entry:
            case {"chat": str(chat), "class": "standing" | "confirm" as kind} if (
                    ALIAS.fullmatch(name) and CHAT.fullmatch(chat)):
                entries[name] = (chat, kind == "confirm")
            case _:
                raise Refused("config")
    return AllowList(entries, frozenset(authors), frozenset(asked))


def room(alias: str) -> Room:
    allowed = allow_list()
    if alias not in allowed.rooms:
        raise Refused("room-not-allowed")
    chat, confirm = allowed.rooms[alias]
    return Room(chat, confirm, allowed.confirm_authors)


def draft(sha: str) -> str:
    if not SHA.fullmatch(sha):
        raise Refused("draft-hash")
    try:
        fd = os.open(DRAFTS / f"{sha}.txt", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        raise Refused("draft-hash" if error.errno == errno.ELOOP else "draft-missing") from None
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise Refused("draft-hash")
        data = file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise Refused("draft-size")
    if hashlib.sha256(data).hexdigest() != sha:
        raise Refused("draft-hash")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("draft-encoding") from None
    if "\0" in text:
        raise Refused("draft-encoding")
    if not text.strip() or len(text) > MAX_CHARS:
        raise Refused("draft-size")
    return text


def outbox(name: str) -> tuple[int, int]:
    if not FILE.fullmatch(name):
        raise Refused("file-hash")
    try:
        fd = os.open(OUTBOX / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        raise Refused("file-hash" if error.errno == errno.ELOOP else "file-missing") from None
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        os.close(fd)
        raise Refused("file-hash")
    if not 0 < info.st_size <= MAX_UPLOAD:
        os.close(fd)
        raise Refused("file-size")
    return fd, info.st_size


def ask_watcher(chat: str, log: str) -> dict:
    expected = os.geteuid() if WATCHER_UID is None else WATCHER_UID
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
            peer.settimeout(3)
            peer.connect("\0" + PROOF_SOCKET)
            # An abstract name is first come, first served: only the watcher's own account is believed.
            _, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != expected:
                raise Refused("watcher")
            peer.sendall(json.dumps({"chat": chat, "log": log, "text": ""}).encode() + b"\n")
            data = b""
            while not data.endswith(b"\n"):
                chunk = peer.recv(MAX_REPLY)
                if not chunk or len(data) + len(chunk) > MAX_REPLY:
                    raise Refused("watcher")
                data += chunk
        reply = json.loads(data)
    except (OSError, ValueError, RecursionError):
        raise Refused("watcher") from None
    return reply if isinstance(reply, dict) else {}


def name_call(target: Room, proof: str, now: float) -> None:
    if target.confirm:
        raise Refused("spouse-confirm-required")
    match = TRIGGER.fullmatch(proof)
    if not match or match[1] != target.chat:
        raise Refused("trigger-not-found")
    chat, log = match.groups()
    reply = ask_watcher(chat, log)
    sent = reply.get("sent_at")
    if (reply.get("found") is not True or reply.get("chat") != chat or reply.get("log") != log
            or type(sent) not in (int, float)):
        raise Refused("trigger-not-found")
    # A watcher from before this field answers without it: refused, never taken as a name-call.
    if reply.get("mentions_self") is not True:
        raise Refused("trigger-not-mention")
    if str(reply.get("author_id")) in target.confirm_authors:
        raise Refused("spouse-confirm-required")
    if not 0 <= now - sent <= TRIGGER_AGE:
        raise Refused("trigger-stale")
    key = f"{chat}/{log}\n".encode()
    try:
        fd = owned(os.open(TRIGGERS, os.O_RDWR | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK), os.geteuid(), 0o077)
    except OSError:
        raise Refused("config") from None
    with os.fdopen(fd, "rb") as ledger:
        fcntl.flock(fd, fcntl.LOCK_EX)
        while row := ledger.readline(64):
            if not TRIGGER_ROW.fullmatch(row):
                raise Refused("config")
            if row == key:
                raise Refused("trigger-used")
        if os.write(fd, key) != len(key):
            raise Refused("config")
        os.fsync(fd)


def owner_card(payload: bytes) -> None:
    try:
        result = subprocess.run(DISCORD_CHECKER, input=payload, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, cwd="/", timeout=CHECK_TIMEOUT, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise Refused("card") from None
    if result.returncode != 0:
        raise Refused("card")


def owner_reply(name: str, alias: str, digest: str, proof: str, now: float) -> None:
    match = REPLY.fullmatch(proof)
    if not match:
        raise Refused("owner-reply")
    try:
        # check-card-discord's own Discord reader and one-use ledger: one client, one ledger for every owner basis.
        lib = runpy.run_path(str(CARD_LIB))
        fd = owned(os.open(VAULT_CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), CONFIG_OWNER, 0o022)
        with os.fdopen(fd, "rb") as file:
            config = json.loads(file.read(MAX_FILE + 1))
        card, confirm = config["discord_card"], config["owner_reply"]
        owner, channel, bot = card["owner_id"], confirm["channel_id"], confirm["bot_id"]
        discord = lib["Discord"](lib["read_token"](Path(card["token_env"])))
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        raise Refused("owner-reply") from None
    errors = (lib["Refused"], OSError, ValueError, KeyError, TypeError, http.client.HTTPException)
    reply_path = f"/channels/{channel}/messages/{match[1]}"
    deadline = time.monotonic() + REPLY_DEADLINE
    previous = signal.signal(signal.SIGALRM, late)
    signal.setitimer(signal.ITIMER_REAL, REPLY_DEADLINE)
    try:
        reply = discord.get(reply_path)
        match reply:
            case {"id": str(rid), "channel_id": str(cid), "type": 19, "author": {"id": str(author)} as who,
                  "content": str(text), "timestamp": str(stamp), "edited_timestamp": None,
                  "message_reference": {"message_id": str(ref)} as reference} if (
                    (rid, cid, author) == (match[1], channel, owner) and who.get("bot") is not True
                    and reply.get("webhook_id") is None and reference.get("channel_id", channel) == channel):
                pass
            case _:
                raise Refused("owner-reply")
        replied = dt.datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
        if not 0 <= now - replied <= REPLY_AGE:
            raise Refused("owner-reply-stale")
        if text.strip().lower().rstrip(".!~ ") not in YES:
            raise Refused("owner-reply-negative")
        confirm_path = f"/channels/{channel}/messages/{ref}"
        # The confirm comes from the lead's own bot: an edit after the owner's answer must not re-aim it.
        match discord.get(confirm_path):
            case {"id": str(cid), "channel_id": str(where), "author": {"id": str(poster), "bot": True},
                  "content": str(content), "timestamp": str(posted_at), "edited_timestamp": None} as posted if (
                    (cid, where, poster) == (ref, channel, bot) and posted.get("webhook_id") is None):
                lines = [line.strip() for line in content.strip().splitlines()]
                first = CONFIRM_FIRST.fullmatch(lines[0]) if len(lines) >= 2 else None
                last = CONFIRM_LAST.fullmatch(lines[-1]) if len(lines) >= 2 else None
                asked = dt.datetime.fromisoformat(posted_at.replace("Z", "+00:00")).timestamp()
            case _:
                raise Refused("owner-reply-mismatch")
        if not first or not last or first[1] != alias or last[1] != digest:
            raise Refused("owner-reply-mismatch")
        if not asked <= replied or not 0 <= now - asked <= REPLY_AGE:
            raise Refused("owner-reply-stale")
        for path in (reply_path, confirm_path):
            if discord.owner_reacted(path, "⛔", owner, 0) or discord.owner_reacted(path, "⛔", owner, 1):
                raise Refused("owner-reply-negative")
    except Late:
        raise Refused("owner-reply-late") from None
    except errors:
        raise Refused("owner-reply") from None
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
    # Spent only when every read finished in time, so the wrapper still runs the send after this.
    if time.monotonic() > deadline:
        raise Refused("owner-reply-late")
    try:
        lib["consume"](Path(card["replay_ledger"]), match[1], f"reply: {name} {alias} {digest}")
    except errors:
        raise Refused("owner-reply-used") from None


def basis(target: Room | None, proof: str, payload: bytes, now: float, record: dict,
          name: str = "", alias: str = "", digest: str = "") -> None:
    if proof.startswith("kakao:"):
        record["evidence"] = "kakao"
        if target is None:
            raise Refused("owner-card-required")
        name_call(target, proof, now)
    elif proof.startswith("reply:"):
        record["evidence"] = "owner-reply"
        if target is None:
            raise Refused("owner-card-required")
        owner_reply(name, alias, digest, proof, now)
    else:
        record["evidence"] = "card"
        owner_card(payload)


def check(stdin: BinaryIO, now: float, record: dict) -> None:
    raw = stdin.read(MAX_FILE + 1)
    try:
        request = json.loads(raw) if len(raw) <= MAX_FILE else None
    except (ValueError, RecursionError):
        request = None
    match request:
        case {"account": str(account), "name": str(name), "args": list(args), "caller_uid": int(),
              "proof": str(proof)} if all(isinstance(arg, str) for arg in args):
            pass
        case _:
            raise Refused("config")
    if account != pwd.getpwuid(os.geteuid()).pw_name:
        raise Refused("config")
    record["step"] = f"check {name}"
    match name, args:
        case "kakao.reply", [alias, sha]:
            record.update(alias=alias, sha=sha[:12])
            target = room(alias)
            record["chars"] = len(draft(sha))
            basis(target, proof, raw, now, record, name, alias, sha)
        case "kakao.send-file", [alias, file]:
            record.update(alias=alias, sha=file[:12])
            target = room(alias)
            fd, record["bytes"] = outbox(file)
            os.close(fd)
            basis(target, proof, raw, now, record, name, alias, file[:64])
        case "kakao.leave", [alias]:
            record["alias"] = alias
            room(alias)
            basis(None, proof, raw, now, record)
        case ("kakao.read-asked", [chat, count]) if CHAT.fullmatch(chat) and COUNT.fullmatch(count):
            basis(None, proof, raw, now, record)
        case ("kakao.members-asked", [chat]) | ("kakao.mark-read-asked", [chat, _]) if CHAT.fullmatch(chat):
            basis(None, proof, raw, now, record)
        case _:
            raise Refused("config")


def kakao(args: list[str], stdin: BinaryIO | None = None, timeout: int = KAKAO_TIMEOUT) -> tuple[int, bytes]:
    with subprocess.Popen([*KAKAO, *args], stdin=stdin if stdin is not None else subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd="/",
                          start_new_session=True) as child:
        try:
            out, _ = child.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.communicate()
            return -1, b""
    return child.returncode, out[:MAX_OUTPUT]


def send(alias: str, sha: str, record: dict) -> int:
    record.update(alias=alias, sha=sha[:12])
    try:
        target = room(alias)
        text = draft(sha)
        record["chars"] = len(text)
        # `--` keeps a body that starts with `-` an operand of agent-messenger, never an option.
        return kakao(["message", "send", "--", target.chat, text])[0]
    finally:
        if SHA.fullmatch(sha):
            (DRAFTS / f"{sha}.txt").unlink(missing_ok=True)


class Hashing:
    def __init__(self, source: BinaryIO) -> None:
        self.source = source
        self.digest = hashlib.sha256()

    def read(self, size: int = -1) -> bytes:
        data = self.source.read(size)
        self.digest.update(data)
        return data


def send_file(alias: str, name: str, record: dict) -> int:
    record.update(alias=alias, sha=name[:12])
    try:
        target = room(alias)
        fd, size = outbox(name)
        record["bytes"] = size
        # One private copy, hashed as it is taken: the lead's file cannot change between the check and the upload.
        with os.fdopen(fd, "rb") as source, tempfile.TemporaryFile(dir=SCRATCH) as tar:
            hashing = Hashing(source)
            member = tarfile.TarInfo(name)
            member.size, member.mode = size, 0o600
            try:
                with tarfile.open(fileobj=tar, mode="w") as archive:
                    archive.addfile(member, hashing)
            except (OSError, tarfile.TarError):
                raise Refused("file-hash") from None
            if hashing.digest.hexdigest() != name[:64] or source.read(1):
                raise Refused("file-hash")
            tar.seek(0)
            return kakao(["message", "upload-tar", target.chat], tar, UPLOAD_TIMEOUT)[0]
    finally:
        if FILE.fullmatch(name):
            (OUTBOX / name).unlink(missing_ok=True)


def in_room(how: str, args: list[str], out: BinaryIO) -> int:
    """A read, member list or read mark in one chat; a room kept for the owner's ask needs the -asked (card) form."""
    chat = args[0]
    if not CHAT.fullmatch(chat) or not all(COUNT.fullmatch(a) if how.startswith("--read") else CHAT.fullmatch(a)
                                           for a in args[1:]):
        raise Refused("config")
    if not how.endswith("-asked") and chat in allow_list().ask_rooms:
        raise Refused("owner-ask-required")
    match how.removesuffix("-asked"):
        case "--read":
            rc, output = kakao(["message", "list", chat, "-n", args[1]], timeout=READ_TIMEOUT)
        case "--members":
            rc, output = kakao(["member", "list", chat])
        case _:
            rc, output = kakao(["message", "mark-read", chat, args[1]])
    out.write(output)
    return rc


def main(words: list[str], stdin: BinaryIO, out: BinaryIO, err: BinaryIO,
         clock: Callable[[], float] = time.time) -> int:
    now = clock()
    record: dict = {"step": words[0].removeprefix("--") if words else "-", "alias": "-"}
    try:
        log = owned(os.open(LOG, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK), os.geteuid(), 0o077)
    except (OSError, Refused):
        err.write(b"KAKAO_VAULT_REFUSED audit\n")
        return 2
    rc, line = 2, ""
    with os.fdopen(log, "ab", buffering=0) as audit:
        try:
            match words:
                case ["--check"]:
                    check(stdin, now, record)
                    rc = 0
                case ["--send", alias, sha]:
                    rc = send(alias, sha, record)
                case ["--send-file", alias, name]:
                    rc = send_file(alias, name, record)
                case ["--leave", alias]:
                    record["alias"] = alias
                    rc = kakao(["chat", "leave", room(alias).chat])[0]
                case ["--read" | "--read-asked" | "--mark-read" | "--mark-read-asked" as how, chat, other]:
                    rc = in_room(how, [chat, other], out)
                case ["--members" | "--members-asked" as how, chat]:
                    rc = in_room(how, [chat], out)
                case _:
                    raise Refused("config")
            record["result"] = "ok" if rc == 0 else "failed"
            if words[0] in ("--send", "--send-file", "--leave"):
                line = f"KAKAO_VAULT_{'DONE' if rc == 0 else 'FAILED'} {record['step']} {record['alias']}\n"
            rc = 0 if rc == 0 else 1
        except Refused as refusal:
            rc, record["result"] = 2, refusal.code
            line = f"KAKAO_VAULT_REFUSED {refusal.code}\n"
        entry = json.dumps({"time": dt.datetime.now(dt.timezone.utc).isoformat(), **record}).encode() + b"\n"
        if audit.write(entry) != len(entry):
            rc, line = 2, "KAKAO_VAULT_REFUSED audit\n"
    (err if rc == 2 else out).write(line.encode())
    return rc


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main(sys.argv[1:], sys.stdin.buffer, sys.stdout.buffer, sys.stderr.buffer))
