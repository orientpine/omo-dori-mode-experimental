#!/usr/bin/python3 -I
"""Owner card and owner reply reads for kakao-vault, run as dori-vault so the vault card bot's token never leaves
/var/lib/dori-vault (kakao-vault reaches it only as `sudo -n -u dori-vault -- <this> ...`).

    kakao-card-check card NAME LINK [ARG...]      an owner card for dori-kakao's NAME ARG... (vault: dori-kakao ...)
    kakao-card-check reply REPLY_ID ALIAS SHA256  the owner's ok-type reply to the lead bot's confirm of ALIAS, SHA256
The card bot, owner, channels, token and ledger are dori-vault.json's discord_card; the confirm channel and the bot that
posts confirms are owner_reply of dori-kakao.json. Exit 0 approves and spends the card, or the reply and its confirm,
in that ledger. Otherwise exit 2 with one refusal code on stdout: never a token, body, response or link."""
from __future__ import annotations

import datetime as dt
import fcntl
import hashlib
import http.client
import json
import os
import re
import runpy
import signal
import sys
import time
from pathlib import Path
from typing import BinaryIO, Callable

CARD_LIB = Path("/usr/local/libexec/dori-vault/check-card-discord")
VAULT_CONFIG = Path("/etc/dori-vault/dori-vault.json")
KAKAO_CONFIG = Path("/etc/dori-vault/dori-kakao.json")
# Both configs are root's; tests substitute the owner.
CONFIG_OWNER = 0
ACCOUNT = "dori-kakao"
NAMES = frozenset({"kakao.reply", "kakao.send-file", "kakao.leave", "kakao.read-asked", "kakao.members-asked",
                   "kakao.mark-read-asked"})
ARG = re.compile(r"[a-z0-9][a-z0-9.-]{0,79}")
ID = re.compile(r"[1-9][0-9]{0,19}")
ALIAS = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")
SHA = re.compile(r"[0-9a-f]{64}")
# The lead's confirm: first line `<alias> 에 이렇게 보낼게: <summary>`, last line the body's sha256 as inline code.
CONFIRM_FIRST = re.compile(r"([a-z0-9][a-z0-9-]{0,31}) 에 이렇게 보낼게: \S.*")
CONFIRM_LAST = re.compile(r"`([0-9a-f]{64})`")
YES = frozenset({"ok", "okay", "ㅇㅋ", "오케이", "ㅇㅇ", "응", "어", "네", "예", "좋아", "그래", "보내", "보내줘",
                 "ㄱㄱ", "고", "yes", "y", "✅", "👍"})
REPLY_AGE = 30 * 60
# Every Discord read of one check, under kakao-vault's 9 s and the wrapper's 10 s checker bounds.
DEADLINE = 8


class Refused(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class Late(Exception):
    """The deadline passed during a Discord read."""


def late(_signum: int, _frame: object) -> None:
    raise Late


def settings(lib: dict) -> tuple[dict, dict]:
    def load(path: Path) -> dict:
        with os.fdopen(lib["open_file"](path, CONFIG_OWNER, 0o022), "rb") as file:
            return json.loads(lib["read_bounded"](file, lib["MAX_FILE"]))
    match load(VAULT_CONFIG).get("discord_card"), load(KAKAO_CONFIG).get("owner_reply"):
        case ({"owner_id": str(owner), "card_bot_id": str(bot), "allowed_channel_ids": list(channels),
               "token_env": str(token), "replay_ledger": str(ledger)} as card,
              {"channel_id": str(confirm_channel), "bot_id": str(confirm_bot)} as reply) if (
                # No card channel yet refuses every card; owner replies are read all the same.
                all(isinstance(i, str) and ID.fullmatch(i) for i in [owner, bot, confirm_channel, confirm_bot, *channels])
                and Path(token).is_absolute() and Path(ledger).is_absolute()):
            return card, reply
    raise Refused("no-vault-card-bot")


def consume(lib: dict, path: Path, rows: list[tuple[str, str]]) -> None:
    """check-card-discord's ledger, several keys under one lock: all are spent or none."""
    keys = [key.encode("ascii") for key, _ in rows]
    fd = lib["open_file"](path, os.geteuid(), 0o077, os.O_RDWR | os.O_APPEND)
    with os.fdopen(fd, "rb") as ledger:
        fcntl.flock(fd, fcntl.LOCK_EX)
        while row := ledger.readline(87):
            match = lib["LEDGER_ROW"].fullmatch(row)
            if not match:
                raise Refused("ledger")
            if match[1] in keys:
                raise Refused("used")
        record = b"".join(key.encode("ascii") + b" " + hashlib.sha256(line.encode()).hexdigest().encode() + b"\n"
                          for key, line in rows)
        if os.write(fd, record) != len(record):
            raise Refused("ledger")
        os.fsync(fd)


def owner_card(lib: dict, card: dict, name: str, link: str, args: list[str]) -> list[tuple[str, str]]:
    if name not in NAMES or len(args) > 3 or not all(ARG.fullmatch(a) for a in args):
        raise Refused("card")
    expected = lib["Operation"](ACCOUNT, name, args).card_line()
    match = lib["LINK"].fullmatch(link)
    if not match or match[2] not in card["allowed_channel_ids"]:
        raise Refused("card")
    guild, channel, message = match.groups()
    discord = lib["Discord"](lib["read_token"](Path(card["token_env"])))
    match discord.get(f"/channels/{channel}"):
        case {"id": channel_id, "guild_id": guild_id} if (channel_id, guild_id) == (channel, guild):
            pass
        case _:
            raise Refused("card")
    path, location, bot, owner = f"/channels/{channel}/messages/{message}", (channel, message), card["card_bot_id"], card["owner_id"]
    content = lib["card_content"](discord.get(path), bot, location)
    if [line for line in content.splitlines() if line.startswith("vault:")] != [expected]:
        raise Refused("card")
    if (not (discord.owner_reacted(path, "✅", owner, 0) or discord.owner_reacted(path, "✅", owner, 1))
            or discord.owner_reacted(path, "⛔", owner, 0) or discord.owner_reacted(path, "⛔", owner, 1)):
        raise Refused("card")
    if lib["card_content"](discord.get(path), bot, location) != content:
        raise Refused("card")
    return [(message, expected)]


def owner_reply(lib: dict, card: dict, reply_cfg: dict, reply_id: str, alias: str, digest: str,
                now: float) -> list[tuple[str, str]]:
    if not (ID.fullmatch(reply_id) and ALIAS.fullmatch(alias) and SHA.fullmatch(digest)):
        raise Refused("owner-reply")
    owner, channel, bot = card["owner_id"], reply_cfg["channel_id"], reply_cfg["bot_id"]
    discord = lib["Discord"](lib["read_token"](Path(card["token_env"])))
    reply_path = f"/channels/{channel}/messages/{reply_id}"
    reply = discord.get(reply_path)
    match reply:
        case {"id": str(rid), "channel_id": str(cid), "type": 19, "author": {"id": str(author)} as who,
              "content": str(text), "timestamp": str(stamp), "edited_timestamp": None,
              "message_reference": {"message_id": str(ref)} as reference} if (
                (rid, cid, author) == (reply_id, channel, owner) and who.get("bot") is not True
                and reply.get("webhook_id") is None and reference.get("channel_id", channel) == channel
                and ID.fullmatch(ref)):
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
    # The reply and the confirm it answers are both spent: one confirm authorizes one send.
    return [(reply_id, f"kakao reply: {alias} {digest}"), (ref, f"kakao confirm: {alias} {digest}")]


def main(words: list[str], out: BinaryIO, clock: Callable[[], float] = time.time) -> int:
    now, deadline = clock(), time.monotonic() + DEADLINE
    previous = signal.signal(signal.SIGALRM, late)
    signal.setitimer(signal.ITIMER_REAL, DEADLINE)
    code, used = "config", "used"
    try:
        lib = runpy.run_path(str(CARD_LIB))
        errors = (lib["Refused"], OSError, ValueError, KeyError, TypeError, RecursionError, http.client.HTTPException)
        try:
            card, reply_cfg = settings(lib)
            match words:
                case ["card", name, link, *args]:
                    code, used = "card", "card"
                    rows = owner_card(lib, card, name, link, args)
                case ["reply", reply_id, alias, digest]:
                    code, used = "owner-reply", "owner-reply-used"
                    rows = owner_reply(lib, card, reply_cfg, reply_id, alias, digest, now)
                case _:
                    raise Refused("config")
        except errors:
            raise Refused(code) from None
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)
        # Spent only when every read finished in time, so the wrapper still runs the send after this.
        if time.monotonic() > deadline:
            raise Refused(f"{code}-late" if code == "owner-reply" else code)
        try:
            consume(lib, Path(card["replay_ledger"]), rows)
        except Refused as refusal:
            raise Refused(used if refusal.code == "used" else code) from None
        except errors:
            raise Refused(code) from None
        return 0
    except Late:
        out.write(f"{code}-late\n".encode() if code == "owner-reply" else f"{code}\n".encode())
        return 2
    except Refused as refusal:
        out.write(f"{refusal.code}\n".encode())
        return 2
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        out.write(f"{code}\n".encode())
        return 2


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main(sys.argv[1:], sys.stdout.buffer))
