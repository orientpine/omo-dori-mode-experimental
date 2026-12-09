"""Status-only Linux client. No service control, login, or recovery fallback."""

import datetime as dt
import json
import os
import re
import selectors
import subprocess
import sys
import time
from pathlib import Path

STAMP = rb"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z"
LINE = re.compile(
    rb"STATUS tunnel=(UP|DOWN|NOLOG) last=(COMPLETED|SIGTERM|NONE) last_utc=("
    + STAMP
    + rb"|-) secuway=([0-9]{1,10}) port443=(open|closed)\r?\n"
)
ERROR = (2, "STATUS_ERROR")


def utc_ns(value: bytes) -> int:
    """Parse Windows timestamps without discarding sub-microsecond precision."""
    if re.fullmatch(STAMP, value) is None:
        raise ValueError
    whole, _, digits = value[:-1].partition(b".")
    instant = dt.datetime.fromisoformat(whole.decode("ascii")).replace(tzinfo=dt.timezone.utc)
    epoch = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)
    return (instant - epoch) // dt.timedelta(seconds=1) * 10**9 + int(digits.ljust(9, b"0"))


def verdict(payload: bytes, rc: int, window: tuple[int, int]) -> tuple[int, str]:
    match = LINE.fullmatch(payload)
    if match is None or rc not in (0, 1) or window[0] > window[1]:
        return ERROR
    tunnel, last, timestamp, process_count, port = match.groups()
    if (last == b"NONE") != (timestamp == b"-"):
        return ERROR
    try:
        event = None if timestamp == b"-" else utc_ns(timestamp)
    except ValueError:
        return ERROR
    if event is not None and event > window[1]:
        return ERROR
    healthy = last == b"COMPLETED" and int(process_count) > 0 and port == b"open"
    if (tunnel == b"UP") != healthy or (rc == 0) != healthy:
        return ERROR
    if tunnel == b"NOLOG" and last != b"NONE":
        return ERROR
    if not healthy:
        return 1, tunnel.decode("ascii")
    if event is None or event <= window[0]:
        return 1, "EXISTING_UP_NO_LOGIN"
    return 0, "VERIFIED_UP"


def receive(destination: str) -> tuple[int, bytes]:
    """Read at most one bounded reply, without persisting remote diagnostics."""
    if re.fullmatch(r"(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*", destination) is None:
        raise ValueError
    keys = "/var/lib/dori-vault/keys/moodori/"
    argv = [
        "/usr/bin/ssh", "-F", "/dev/null", "-nT", "-a", "-x",
        "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "-o", "Tunnel=no",
        "-o", "ControlPath=none", "-o", "IdentityAgent=none", "-o", "IdentitiesOnly=yes",
        "-o", "PreferredAuthentications=publickey", "-o", "StrictHostKeyChecking=yes",
        "-o", "GlobalKnownHostsFile=/dev/null", "-o", "UserKnownHostsFile=" + keys + "known_hosts",
        "-o", "UpdateHostKeys=no", "-o", "ConnectTimeout=5", "-i", keys + "win_reconnect",
        "--", destination, "status",
    ]
    deadline = time.monotonic() + 15
    data = bytearray()
    with subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, env={"LC_ALL": "C", "PATH": "/usr/bin:/bin"}) as child:
        try:
            assert child.stdout is not None
            with selectors.DefaultSelector() as ready:
                ready.register(child.stdout, selectors.EVENT_READ)
                while time.monotonic() < deadline:
                    if not ready.select(max(0, deadline - time.monotonic())):
                        break
                    part = os.read(child.stdout.fileno(), 513 - len(data))
                    if not part:
                        return child.wait(timeout=max(0, deadline - time.monotonic())), bytes(data)
                    data.extend(part)
                    if len(data) > 512:
                        break
            raise ValueError
        finally:
            if child.poll() is None:
                child.kill()


def main(args: list[str]) -> tuple[int, str]:
    if args == ["--dry-run"]:
        return 0, "DRY_RUN_NO_CONNECTION"
    if args == ["--check"] and os.getuid() == os.geteuid() == 994:
        destination = json.loads(Path("/etc/dori-vault/vpn-keep.json").read_bytes())["pcSsh"]
        if not isinstance(destination, str):
            return ERROR
        start = time.time_ns()
        rc, data = receive(destination)
        return verdict(data, rc, (start, time.time_ns()))
    if len(args) == 4 and args[0] == "--verify" and args[1] in ("0", "1", "2", "255"):
        bounds = utc_ns(args[2].encode("ascii")), utc_ns(args[3].encode("ascii"))
        return verdict(sys.stdin.buffer.read(513), int(args[1]), bounds)
    return ERROR


if __name__ == "__main__":
    try:
        code, marker = main(sys.argv[1:])
    except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired, OverflowError):
        code, marker = ERROR
    print(marker)
    sys.exit(code)
