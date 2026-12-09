"""kakao-vault with fakes only: a recording kakao, a stand-in Discord checker and an abstract proof socket."""
from __future__ import annotations

import datetime as dt
import hashlib
import http.client
import importlib.util
import io
import json
import os
import pwd
import socket
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("kakao_vault", HERE / "kakao-vault.py")
assert spec and spec.loader
vault = sys.modules["kakao_vault"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vault)

NOW = 1_796_000_000.0
FAMILY, SPOUSE, OTHER, ASKED = "918273645", "564738291", "102938475", "675849302"
MARKER = "MARKER-본문-7f3a"
LINK = "https://discord.com/channels/1/2/3"
KAKAO = """import hashlib, json, sys, tarfile
from pathlib import Path
log, args = sys.argv[1], sys.argv[2:]
entry = {"argv": args}
if args[:2] == ["message", "upload-tar"]:
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        entry["files"] = [[m.name, hashlib.sha256(archive.extractfile(m).read()).hexdigest()] for m in archive]
with open(log, "a") as f:
    f.write(json.dumps(entry) + "\\n")
if args[:2] == ["message", "list"]:
    print("fake list of", args[2])
sys.exit(1 if Path(log + ".fail").exists() else 0)
"""
CHECKER = "import sys\nfrom pathlib import Path\nPath(sys.argv[1]).write_bytes(sys.stdin.buffer.read())\nsys.exit(0 if Path(sys.argv[1] + '.ok').exists() else 2)\n"


class Watcher:
    """The watcher's proof socket: answers {chat, log, text} with the row it holds."""

    def __init__(self, name: str) -> None:
        self.rows: dict[str, dict] = {}
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind("\0" + name)
        self.server.listen(8)
        self.thread = threading.Thread(target=self.serve)
        self.thread.start()

    def serve(self) -> None:
        while True:
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            with conn:
                data = b""
                while not data.endswith(b"\n"):
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                if not data:
                    continue  # a client that refused this peer hangs up without asking
                request = json.loads(data)
                conn.sendall(json.dumps(self.rows.get(f"{request['chat']}/{request['log']}", {"found": False})).encode() + b"\n")

    def close(self) -> None:
        self.server.shutdown(socket.SHUT_RDWR)
        self.server.close()
        self.thread.join(timeout=5)


class VaultFixture(unittest.TestCase):
    def setUp(self) -> None:
        self.root = root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("drafts", "outbox", "state"):
            (root / name).mkdir()
        self.sent = root / "sent.jsonl"
        self.card = root / "card.json"
        (root / "kakao.py").write_text(KAKAO)
        (root / "checker.py").write_text(CHECKER)
        self.triggers = root / "kakao-replay.log"
        self.log = root / "reply.jsonl"
        for path in (self.triggers, self.log):
            path.touch(mode=0o600)
        socket_name = f"kakao-vault-test-{os.getpid()}-{id(self)}"
        self.patch(ROOMS=root / "reply-rooms.json", DRAFTS=root / "drafts", OUTBOX=root / "outbox",
                   SCRATCH=root / "state", TRIGGERS=self.triggers, LOG=self.log, PROOF_SOCKET=socket_name,
                   CONFIG_OWNER=os.getuid(), WATCHER_UID=None,
                   KAKAO=[sys.executable, "-I", str(root / "kakao.py"), str(self.sent)],
                   DISCORD_CHECKER=[sys.executable, "-I", str(root / "checker.py"), str(self.card)])
        # D-K1: a former family room is a standing room now; the spouse rule is a confirm room or author.
        self.allow({"family": {"chat": FAMILY, "class": "standing"}, "spouse": {"chat": SPOUSE, "class": "confirm"},
                    "other": {"chat": OTHER, "class": "standing"}}, ["77"], [ASKED])
        self.watcher = Watcher(socket_name)
        self.addCleanup(self.watcher.close)

    def patch(self, **values: object) -> None:
        for key, value in values.items():
            self.addCleanup(setattr, vault, key, getattr(vault, key))
            setattr(vault, key, value)

    def allow(self, rooms: dict, authors: list[str] | None = None, asked: list[str] | None = None) -> None:
        path = self.root / "reply-rooms.json"
        path.write_text(json.dumps({"rooms": rooms, "confirm_authors": authors or [], "ask_rooms": asked or []}))
        path.chmod(0o640)

    def approve_cards(self) -> None:
        Path(str(self.card) + ".ok").touch()

    def draft(self, text: str | bytes) -> str:
        data = text.encode() if isinstance(text, str) else text
        sha = hashlib.sha256(data).hexdigest()
        (self.root / "drafts" / f"{sha}.txt").write_bytes(data)
        return sha

    def file(self, data: bytes, ext: str = "jpg") -> str:
        name = f"{hashlib.sha256(data).hexdigest()}.{ext}"
        (self.root / "outbox" / name).write_bytes(data)
        return name

    def name_call(self, chat: str, log: str, *, age: float = 60, mention: bool | None = True, author: str = "55") -> str:
        row = {"found": True, "chat": chat, "log": log, "author_id": author, "author_kind": "member",
               "sent_at": NOW - age, "quoted": False}
        if mention is not None:
            row["mentions_self"] = mention
        self.watcher.rows[f"{chat}/{log}"] = row
        return f"kakao:{chat}/{log}"

    def call(self, *words: str, stdin: bytes = b"", now: float = NOW) -> tuple[int, str]:
        out, err = io.BytesIO(), io.BytesIO()
        rc = vault.main(list(words), io.BytesIO(stdin), out, err, clock=lambda: now)
        return rc, (out.getvalue() + err.getvalue()).decode().strip()

    def check(self, name: str, args: list[str], proof: str) -> tuple[int, str]:
        request = {"account": pwd.getpwuid(os.geteuid()).pw_name, "caller_uid": 1001, "name": name,
                   "args": args, "proof": proof}
        return self.call("--check", stdin=json.dumps(request).encode())

    def reply(self, alias: str, text: str, proof: str) -> tuple[int, str]:
        """The wrapper's order: the checker approves, then the helper runs."""
        sha = self.draft(text)
        rc, line = self.check("kakao.reply", [alias, sha], proof)
        return (rc, line) if rc else self.call("--send", alias, sha)

    def sends(self) -> list[dict]:
        return [json.loads(line) for line in self.sent.read_text().splitlines()] if self.sent.exists() else []


class KakaoVaultTests(VaultFixture):
    def test_empty_allow_list_refuses_every_send(self) -> None:
        self.allow({})
        self.approve_cards()
        sha, name = self.draft("hi"), self.file(b"photo")
        for request, args in (("kakao.reply", ["family", sha]), ("kakao.send-file", ["family", name]),
                              ("kakao.leave", ["family"])):
            with self.subTest(request=request):
                self.assertEqual(self.check(request, args, LINK), (2, "KAKAO_VAULT_REFUSED room-not-allowed"))
        for words in (("--send", "family", sha), ("--send-file", "family", name), ("--leave", "family")):
            self.assertEqual(self.call(*words), (2, "KAKAO_VAULT_REFUSED room-not-allowed"))
        self.assertEqual((self.sends(), self.card.exists()), ([], False))

    def test_name_call_in_a_former_family_room_sends_once(self) -> None:
        proof = self.name_call(FAMILY, "41")
        sha = self.draft("-n 밥 먹었어")
        self.assertEqual(self.check("kakao.reply", ["family", sha], proof), (0, ""))
        self.assertEqual(self.call("--send", "family", sha), (0, "KAKAO_VAULT_DONE send family"))
        # The body is an operand after `--`, even when it looks like an option.
        self.assertEqual(self.sends(), [{"argv": ["message", "send", "--", FAMILY, "-n 밥 먹었어"]}])
        self.assertFalse((self.root / "drafts" / f"{sha}.txt").exists())
        self.assertEqual(self.reply("family", "again", proof), (2, "KAKAO_VAULT_REFUSED trigger-used"))
        self.assertEqual((len(self.sends()), self.triggers.read_text()), (1, f"{FAMILY}/41\n"))

    def test_replies_have_no_count_limit(self) -> None:
        for i in range(40):
            self.assertEqual(self.reply("family", f"답 {i}", self.name_call(FAMILY, str(100 + i)))[0], 0, i)
        self.assertEqual(len(self.sends()), 40)

    def test_spouse_confirm_room_takes_only_an_owner_card(self) -> None:
        proof = self.name_call(SPOUSE, "42")
        self.assertEqual(self.reply("spouse", "네", proof), (2, "KAKAO_VAULT_REFUSED spouse-confirm-required"))
        self.assertEqual((self.sends(), self.card.exists(), self.triggers.read_text()), ([], False, ""))
        self.approve_cards()
        self.assertEqual(self.reply("spouse", "네", LINK)[0], 0)
        self.assertEqual(self.sends(), [{"argv": ["message", "send", "--", SPOUSE, "네"]}])

    def test_name_call_by_a_confirm_author_takes_only_an_owner_card(self) -> None:
        proof = self.name_call(FAMILY, "43", author="77")
        self.assertEqual(self.reply("family", "네", proof), (2, "KAKAO_VAULT_REFUSED spouse-confirm-required"))
        self.assertEqual((self.sends(), self.triggers.read_text()), ([], ""))

    def test_owner_card_gets_the_exact_request_and_its_refusal_stops_the_send(self) -> None:
        sha = self.draft("카드 답")
        self.assertEqual(self.check("kakao.reply", ["other", sha], LINK), (2, "KAKAO_VAULT_REFUSED card"))
        self.assertEqual(json.loads(self.card.read_bytes())["args"], ["other", sha])
        self.approve_cards()
        self.assertEqual(self.check("kakao.reply", ["other", sha], LINK), (0, ""))
        self.assertEqual(json.loads(self.card.read_bytes())["proof"], LINK)
        self.assertEqual(self.sends(), [])

    def test_bad_name_calls_are_refused_without_spending_anything(self) -> None:
        cases = [
            (self.name_call(FAMILY, "51", age=vault.TRIGGER_AGE + 1), "trigger-stale"),
            (self.name_call(FAMILY, "52", mention=False), "trigger-not-mention"),
            (self.name_call(FAMILY, "53", mention=None), "trigger-not-mention"),  # a watcher from before the field
            (f"kakao:{FAMILY}/54", "trigger-not-found"),
            (self.name_call(OTHER, "55"), "trigger-not-found"),  # a name-call in another room
            ("kakao:x/1", "trigger-not-found"),
        ]
        for proof, code in cases:
            with self.subTest(code=code, proof=proof):
                self.assertEqual(self.reply("family", "hi", proof), (2, f"KAKAO_VAULT_REFUSED {code}"))
        self.patch(WATCHER_UID=os.geteuid() + 1)
        self.assertEqual(self.reply("family", "hi", self.name_call(FAMILY, "56")), (2, "KAKAO_VAULT_REFUSED watcher"))
        self.patch(WATCHER_UID=None, PROOF_SOCKET="kakao-vault-test-nobody")
        self.assertEqual(self.reply("family", "hi", self.name_call(FAMILY, "57")), (2, "KAKAO_VAULT_REFUSED watcher"))
        self.assertEqual((self.sends(), self.triggers.read_text(), self.card.exists()), ([], "", False))

    def test_drafts_must_be_the_named_plain_text(self) -> None:
        proof = self.name_call(FAMILY, "61")

        def checked(sha: str) -> tuple[int, str]:
            return self.check("kakao.reply", ["family", sha], proof)

        self.assertEqual(checked("0" * 64), (2, "KAKAO_VAULT_REFUSED draft-missing"))
        sha = self.draft("원래 글")
        (self.root / "drafts" / f"{sha}.txt").write_text("바꾼 글")
        self.assertEqual(checked(sha), (2, "KAKAO_VAULT_REFUSED draft-hash"))
        target = self.root / "elsewhere.txt"
        target.write_text("링크")
        link_sha = hashlib.sha256(target.read_bytes()).hexdigest()
        (self.root / "drafts" / f"{link_sha}.txt").symlink_to(target)
        self.assertEqual(checked(link_sha), (2, "KAKAO_VAULT_REFUSED draft-hash"))
        self.assertEqual(checked(self.draft("가" * 2001)), (2, "KAKAO_VAULT_REFUSED draft-size"))
        self.assertEqual(checked(self.draft(" \n")), (2, "KAKAO_VAULT_REFUSED draft-size"))
        self.assertEqual(checked(self.draft(b"\xff\xfe")), (2, "KAKAO_VAULT_REFUSED draft-encoding"))
        self.assertEqual(self.call("--send", "family", sha), (2, "KAKAO_VAULT_REFUSED draft-hash"))
        self.assertFalse((self.root / "drafts" / f"{sha}.txt").exists())  # a refused draft is removed too
        self.assertEqual((self.sends(), self.triggers.read_text()), ([], ""))

    def test_send_file_uploads_the_hashed_copy_once(self) -> None:
        data = b"\x89PNG fake photo bytes"
        name = self.file(data, "png")
        proof = self.name_call(FAMILY, "62")
        self.assertEqual(self.check("kakao.send-file", ["family", name], proof), (0, ""))
        self.assertEqual(self.call("--send-file", "family", name), (0, "KAKAO_VAULT_DONE send-file family"))
        self.assertEqual(self.sends(), [{"argv": ["message", "upload-tar", FAMILY],
                                         "files": [[name, hashlib.sha256(data).hexdigest()]]}])
        self.assertEqual(list((self.root / "outbox").iterdir()), [])
        self.assertEqual(list((self.root / "state").iterdir()), [])
        again = self.file(b"another photo")
        self.assertEqual(self.check("kakao.send-file", ["family", again], proof), (2, "KAKAO_VAULT_REFUSED trigger-used"))

    def test_send_file_refuses_a_swapped_missing_or_linked_file(self) -> None:
        name = self.file(b"approved bytes")
        (self.root / "outbox" / name).write_bytes(b"swapped after approval")
        self.assertEqual(self.call("--send-file", "family", name), (2, "KAKAO_VAULT_REFUSED file-hash"))
        self.assertEqual(self.call("--send-file", "family", "0" * 64 + ".jpg"), (2, "KAKAO_VAULT_REFUSED file-missing"))
        target = self.root / "secret.jpg"
        target.write_bytes(b"not in the outbox")
        linked = hashlib.sha256(target.read_bytes()).hexdigest() + ".jpg"
        (self.root / "outbox" / linked).symlink_to(target)
        self.assertEqual(self.call("--send-file", "family", linked), (2, "KAKAO_VAULT_REFUSED file-hash"))
        self.assertEqual(self.call("--send-file", "family", self.file(b"")), (2, "KAKAO_VAULT_REFUSED file-size"))
        self.assertEqual(self.sends(), [])

    def test_leave_takes_only_an_owner_card(self) -> None:
        self.assertEqual(self.check("kakao.leave", ["family"], self.name_call(FAMILY, "63")),
                         (2, "KAKAO_VAULT_REFUSED owner-card-required"))
        self.approve_cards()
        self.assertEqual(self.check("kakao.leave", ["family"], LINK), (0, ""))
        self.assertEqual(self.call("--leave", "family"), (0, "KAKAO_VAULT_DONE leave family"))
        self.assertEqual(self.sends(), [{"argv": ["chat", "leave", FAMILY]}])

    def test_reads_keep_the_owners_ask_rooms_for_an_owner_card(self) -> None:
        self.assertEqual(self.call("--read", FAMILY, "20"), (0, f"fake list of {FAMILY}"))
        self.assertEqual(self.call("--read", ASKED, "20"), (2, "KAKAO_VAULT_REFUSED owner-ask-required"))
        self.assertEqual(self.check("kakao.read-asked", [ASKED, "20"], self.name_call(ASKED, "64")),
                         (2, "KAKAO_VAULT_REFUSED owner-card-required"))
        self.approve_cards()
        self.assertEqual(self.check("kakao.read-asked", [ASKED, "20"], LINK), (0, ""))
        self.assertEqual(self.call("--read-asked", ASKED, "20"), (0, f"fake list of {ASKED}"))
        self.assertEqual([entry["argv"] for entry in self.sends()],
                         [["message", "list", FAMILY, "-n", "20"], ["message", "list", ASKED, "-n", "20"]])

    def test_members_and_read_marks_keep_the_owners_ask_rooms_for_an_owner_card(self) -> None:
        self.assertEqual(self.call("--members", FAMILY)[0], 0)
        self.assertEqual(self.call("--mark-read", FAMILY, "7")[0], 0)
        for words in (("--members", ASKED), ("--mark-read", ASKED, "7")):
            with self.subTest(words=words):
                self.assertEqual(self.call(*words), (2, "KAKAO_VAULT_REFUSED owner-ask-required"))
        for name, args in (("kakao.members-asked", [ASKED]), ("kakao.mark-read-asked", [ASKED, "7"])):
            with self.subTest(name=name):
                self.assertEqual(self.check(name, args, LINK), (2, "KAKAO_VAULT_REFUSED card"))
        self.approve_cards()
        self.assertEqual(self.check("kakao.members-asked", [ASKED], LINK), (0, ""))
        self.assertEqual(self.call("--members-asked", ASKED)[0], 0)
        self.assertEqual(self.call("--mark-read-asked", ASKED, "7")[0], 0)
        self.assertEqual([entry["argv"] for entry in self.sends()],
                         [["member", "list", FAMILY], ["message", "mark-read", FAMILY, "7"],
                          ["member", "list", ASKED], ["message", "mark-read", ASKED, "7"]])

    def test_failed_kakao_call_is_reported(self) -> None:
        Path(str(self.sent) + ".fail").touch()
        self.assertEqual(self.call("--send", "family", self.draft("x")), (1, "KAKAO_VAULT_FAILED send family"))
        self.assertEqual(json.loads(self.log.read_text().splitlines()[-1])["result"], "failed")

    def test_log_holds_no_body_chat_id_or_link(self) -> None:
        self.approve_cards()
        self.reply("family", MARKER, self.name_call(FAMILY, "81"))
        self.reply("spouse", MARKER + " 2", LINK)
        self.reply("spouse", MARKER + " 3", self.name_call(SPOUSE, "82"))
        name = self.file(MARKER.encode())
        self.check("kakao.send-file", ["other", name], LINK)
        self.call("--send-file", "other", name)
        self.call("--read", FAMILY, "5")
        text = self.log.read_text()
        self.assertEqual(len(self.sends()), 4)
        for secret in (MARKER, FAMILY, SPOUSE, OTHER, LINK, "kakao:"):
            self.assertNotIn(secret, text)
        rows = [json.loads(line) for line in text.splitlines()]
        self.assertLessEqual({key for row in rows for key in row},
                             {"time", "step", "alias", "sha", "chars", "bytes", "evidence", "result"})

    def test_unwritable_audit_log_refuses_before_anything(self) -> None:
        self.log.chmod(0o644)
        self.assertEqual(self.reply("family", "x", self.name_call(FAMILY, "91")), (2, "KAKAO_VAULT_REFUSED audit"))
        self.assertEqual((self.sends(), self.triggers.read_text()), ([], ""))

    def test_allow_list_must_be_root_owned_and_well_formed(self) -> None:
        sha = self.draft("x")
        for bad in ({"rooms": {"family": {"chat": FAMILY, "class": "family"}}, "confirm_authors": [], "ask_rooms": []},
                    {"rooms": {}}, {"rooms": {"Bad Alias": {"chat": "1", "class": "standing"}},
                                    "confirm_authors": [], "ask_rooms": []}):
            with self.subTest(bad=bad):
                (self.root / "reply-rooms.json").write_text(json.dumps(bad))
                self.assertEqual(self.call("--send", "family", sha), (2, "KAKAO_VAULT_REFUSED config"))
        self.allow({"family": {"chat": FAMILY, "class": "standing"}})
        self.patch(CONFIG_OWNER=os.getuid() + 1)
        self.assertEqual(self.call("--send", "family", self.draft("y")), (2, "KAKAO_VAULT_REFUSED config"))
        self.assertEqual(self.sends(), [])


CARD_LIB = HERE.parents[4] / "setups/vault-request/check-card-discord"
OWNER, BOT, CONFIRM_CHANNEL, TOKEN = "205", "204", "1555211347338199112", "synthetic.reader.token"


class OwnerReplyTests(VaultFixture):
    """The spouse rule's second basis: the owner's Discord reply to the lead bot's confirm message (loopback Discord)."""

    def setUp(self) -> None:
        super().setUp()
        token = self.root / "discord.env"
        token.write_text(f"DISCORD_BOT_TOKEN={TOKEN}\n")
        token.chmod(0o600)
        self.ledger = self.root / "discord-replay.log"
        self.ledger.touch(mode=0o600)
        config = self.root / "dori-kakao.json"
        config.write_text(json.dumps({
            "discord_card": {"owner_id": OWNER, "card_bot_id": "999", "allowed_channel_ids": ["1"],
                             "token_env": str(token), "replay_ledger": str(self.ledger)},
            "owner_reply": {"channel_id": CONFIRM_CHANNEL, "bot_id": BOT}}))
        config.chmod(0o644)
        self.patch(CARD_LIB=CARD_LIB, VAULT_CONFIG=config)
        self.messages: dict[str, dict] = {}
        self.cancels: set[str] = set()
        self.slow = threading.Event()
        self.stall = False
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if fixture.stall:
                    fixture.slow.wait(5)  # Discord not answering: only the deadline can end the check
                path, query = urlsplit(self.path).path, parse_qs(urlsplit(self.path).query)
                prefix = f"/api/v10/channels/{CONFIRM_CHANNEL}/messages/"
                status, body = 404, {}
                if self.headers.get("Authorization") == f"Bot {TOKEN}" and path.startswith(prefix):
                    message, _, rest = path.removeprefix(prefix).partition("/")
                    if not rest and message in fixture.messages:
                        status, body = 200, fixture.messages[message]
                    elif rest == f"reactions/{quote('⛔')}" and query.get("type") in (["0"], ["1"]):
                        status, body = 200, [{"id": OWNER}] if message in fixture.cancels and query["type"] == ["0"] else []
                data = json.dumps(body).encode()
                try:
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    return  # the checker gave up on a stalled answer

            def log_message(self, *_args: object) -> None:
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.slow.set)  # first: frees a stalled handler before the server closes
        port = server.server_port
        self.enterContext(unittest.mock.patch("http.client.HTTPSConnection",
                                              lambda host, timeout: http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)))

    def confirm(self, alias: str, sha: str, *, reply: str = "ㅇㅋ", age: float = 60, author: str = OWNER,
                reply_to: bool = True, poster: str = BOT, ids: tuple[str, str] = ("301", "302"), kind: int = 19,
                asked_age: float | None = None, edited: bool = False, content: str | None = None) -> str:
        confirm_id, reply_id = ids
        when = lambda ago: dt.datetime.fromtimestamp(NOW - ago, dt.timezone.utc).isoformat()
        stamp = when(age)
        text = content if content is not None else f"{alias} 에 이렇게 보낼게: 형수님께 저녁 (7시) 답\n\n`{sha}`"
        self.messages[confirm_id] = {"id": confirm_id, "channel_id": CONFIRM_CHANNEL, "author": {"id": poster, "bot": True},
                                     "content": text,
                                     "timestamp": when(age + 30 if asked_age is None else asked_age),
                                     "edited_timestamp": when(age - 10) if edited else None}
        message = {"id": reply_id, "channel_id": CONFIRM_CHANNEL, "type": kind if reply_to else 0, "author": {"id": author},
                   "content": reply, "timestamp": stamp, "edited_timestamp": None}
        if reply_to:
            message["message_reference"] = {"message_id": confirm_id, "channel_id": CONFIRM_CHANNEL}
        self.messages[reply_id] = message
        return f"reply:{reply_id}"

    def test_owner_reply_lets_a_spouse_room_send_once(self) -> None:
        sha = self.draft("형수님 저녁 7시 괜찮대요")
        proof = self.confirm("spouse", sha)
        self.assertEqual(self.check("kakao.reply", ["spouse", sha], proof), (0, ""))
        self.assertEqual(self.call("--send", "spouse", sha)[0], 0)
        self.assertEqual(self.sends(), [{"argv": ["message", "send", "--", SPOUSE, "형수님 저녁 7시 괜찮대요"]}])
        again = self.draft("형수님 저녁 7시 괜찮대요")
        self.assertEqual(self.check("kakao.reply", ["spouse", again], proof), (2, "KAKAO_VAULT_REFUSED owner-reply-used"))
        self.assertEqual(len(self.ledger.read_text().splitlines()), 1)
        self.assertEqual(json.loads(self.log.read_text().splitlines()[0])["evidence"], "owner-reply")

    def test_owner_reply_is_a_basis_in_a_standing_room_too(self) -> None:
        sha = self.draft("네")
        self.assertEqual(self.check("kakao.reply", ["family", sha], self.confirm("family", sha)), (0, ""))

    def test_owner_reply_must_match_owner_reply_room_hash_time_and_be_ok(self) -> None:
        sha = self.draft("형수님께 답")
        other = hashlib.sha256(b"another body").hexdigest()
        cases = [
            ("wrong alias", dict(alias="family"), "owner-reply-mismatch"),
            ("wrong hash", dict(sha=other), "owner-reply-mismatch"),
            ("not the owner", dict(author="206"), "owner-reply"),
            ("not a reply", dict(reply_to=False), "owner-reply"),
            ("a forward of the confirm, not a reply", dict(kind=0), "owner-reply"),
            ("stale", dict(age=vault.REPLY_AGE + 1), "owner-reply-stale"),
            ("negative words", dict(reply="아니 보내지 마"), "owner-reply-negative"),
            ("confirm by another poster", dict(poster="207"), "owner-reply-mismatch"),
            ("confirm edited after posting", dict(edited=True), "owner-reply-mismatch"),
            ("confirm posted after the reply", dict(asked_age=30), "owner-reply-stale"),
            ("confirm older than the window", dict(asked_age=vault.REPLY_AGE + 1), "owner-reply-stale"),
            ("hash agrees in its first 16 hex only", dict(sha=sha[:16] + "0" * 48), "owner-reply-mismatch"),
            ("hash on the first line, not the last",
             dict(content=f"spouse 에 이렇게 보낼게: `{sha}`\n저녁 답"), "owner-reply-mismatch"),
            ("alias not on the first line", dict(content=f"확인\nspouse 에 이렇게 보낼게: 저녁 답\n`{sha}`"),
             "owner-reply-mismatch"),
            ("hash not inline code", dict(content=f"spouse 에 이렇게 보낼게: 저녁 답\n{sha}"), "owner-reply-mismatch"),
        ]
        for label, change, code in cases:
            with self.subTest(label):
                args = {"alias": "spouse", "sha": sha, **change}
                proof = self.confirm(args.pop("alias"), args.pop("sha"), **args)
                self.assertEqual(self.check("kakao.reply", ["spouse", sha], proof), (2, f"KAKAO_VAULT_REFUSED {code}"))
        self.cancels.add("301")
        self.assertEqual(self.check("kakao.reply", ["spouse", sha], self.confirm("spouse", sha)),
                         (2, "KAKAO_VAULT_REFUSED owner-reply-negative"))
        self.assertEqual((self.ledger.read_text(), self.sends()), ("", []))

    def test_a_slow_discord_hits_the_deadline_and_spends_nothing(self) -> None:
        # Time is the behaviour under test: one bound over every read of the check.
        self.patch(REPLY_DEADLINE=1)
        sha = self.draft("늦은 답")
        proof = self.confirm("spouse", sha)
        self.stall = True
        started = time.monotonic()
        self.assertEqual(self.check("kakao.reply", ["spouse", sha], proof), (2, "KAKAO_VAULT_REFUSED owner-reply-late"))
        # Ended by the deadline, not by Discord answering (the stalled answer comes after 5 s).
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual((self.ledger.read_text(), self.sends()), ("", []))

    def test_owner_reply_sends_a_file_too(self) -> None:
        data = b"\x89PNG " + "형수님께 보낼 사진".encode()
        name = self.file(data, "png")
        self.assertEqual(self.check("kakao.send-file", ["spouse", name], self.confirm("spouse", name[:64])), (0, ""))
        self.assertEqual(self.call("--send-file", "spouse", name)[0], 0)
        self.assertEqual(self.sends(), [{"argv": ["message", "upload-tar", SPOUSE],
                                         "files": [[name, hashlib.sha256(data).hexdigest()]]}])

    def test_owner_reply_is_not_a_basis_for_leave_or_reads(self) -> None:
        cases = [("kakao.leave", ["spouse"]), ("kakao.read-asked", [ASKED, "20"]), ("kakao.members-asked", [ASKED]),
                 ("kakao.mark-read-asked", [ASKED, "7"])]
        for i, (name, args) in enumerate(cases):
            with self.subTest(name=name):
                proof = self.confirm("spouse", "0" * 64, ids=(str(401 + 2 * i), str(402 + 2 * i)))
                self.assertEqual(self.check(name, args, proof), (2, "KAKAO_VAULT_REFUSED owner-card-required"))
        self.assertEqual(self.ledger.read_text(), "")


if __name__ == "__main__":
    unittest.main()
