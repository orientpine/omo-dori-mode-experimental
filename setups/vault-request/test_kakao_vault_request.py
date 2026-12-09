"""kakao.* vault requests: parity with okdori's line, the root installer, and the wrapper -> kakao-vault -> Discord
card chain, all with fakes (loopback Discord, a recording kakao, temporary roots)."""

import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import unittest.mock

import test_check_card_discord
import test_vault_request

HERE = Path(__file__).resolve().parent
KAKAO_SYSTEM = HERE.parents[1] / "skills/dori-mode/setups/discord-aoe/kakao-system"
spec = importlib.util.spec_from_file_location("root_vault_kakao_reply", HERE / "root-vault-kakao-reply.py")
assert spec and spec.loader
installer = sys.modules["root_vault_kakao_reply"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)

FAMILY = "918273645"
SENDER = """import json, sys
with open(sys.argv[1], "a") as f:
    f.write(json.dumps(sys.argv[2:]) + "\\n")
if sys.argv[2:4] == ["message", "list"]:
    print("fake list of", sys.argv[4])
"""
BOOT = """
import json, runpy, sys
from pathlib import Path
script, settings, *words = sys.argv[1:]
main = runpy.run_path(script, run_name="kakao_vault")["main"]
values = json.loads(Path(settings).read_text())
main.__globals__.update({k: Path(v) if isinstance(v, str) and v.startswith("/") else v for k, v in values.items()})
raise SystemExit(main(words, sys.stdin.buffer, sys.stdout.buffer, sys.stderr.buffer))
"""


class ParityTests(unittest.TestCase):
    def test_every_kakao_subcommand_okdori_reaches_is_one_vault_request(self) -> None:
        allowed = installer.kakao_commands((KAKAO_SYSTEM / "kakao.py").read_bytes())
        self.assertEqual(allowed, set(installer.PARITY) | installer.USAGE_ONLY)
        self.assertEqual(set(installer.REQUESTS), set(installer.PARITY.values()) | {"kakao.read-asked"})
        helper_flag = {"kakao.read": "--read", "kakao.reply": "--send", "kakao.send-file": "--send-file",
                       "kakao.leave": "--leave"}
        for command, name in installer.PARITY.items():
            with self.subTest(name=name):
                argv = installer.REQUESTS[name]["argv"]
                if argv[0] == installer.KAKAO_BIN:
                    self.assertEqual(tuple(argv[1:1 + len(command)]), command)
                else:
                    self.assertEqual(argv[:2], [installer.VAULT_BIN, helper_flag[name]])

    def test_sends_need_a_card_and_reads_do_not(self) -> None:
        kinds = {name: entry["kind"] for name, entry in installer.REQUESTS.items()}
        self.assertEqual({name for name, kind in kinds.items() if kind == "write-outside"},
                         {"kakao.reply", "kakao.send-file", "kakao.leave", "kakao.read-asked"})

    def test_a_subcommand_added_to_kakao_shows_as_a_parity_gap(self) -> None:
        source = (KAKAO_SYSTEM / "kakao.py").read_bytes().replace(b'("member", "list")}', b'("member", "list"), ("message", "delete")}')
        self.assertIn(("message", "delete"), installer.kakao_commands(source) - set(installer.PARITY))


class InstallerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        uid, gid = os.getuid(), os.getgid()
        self.ids = installer.Ids(uid, gid, uid, gid, uid, gid)
        for path in ("etc/dori-kakao", "etc/sudoers.d", "etc/dori-vault", "opt/dori-kakao/bin", "usr/local/bin",
                     "var/lib/dori-kakao/state", "var/log/dori-vault", "var/lib/dori-kakao-out",
                     "opt/dori-kakao/src/setups/discord-aoe"):
            (self.root / path).mkdir(parents=True)
        (self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").write_text("// old watcher\n")
        (self.root / installer.WATCH_LOG).write_text("KAKAO_PROOF_READY dori-kakao-proof\n")
        (self.root / installer.WRAPPER).write_bytes(b"old wrapper")
        (self.root / installer.WRAPPER).chmod(0o755)
        self.stage = self.root / "stage"
        self.stage.mkdir()
        (self.stage / "vault-request.before").write_bytes(b"old wrapper")
        (self.stage / "vault-request.before").chmod(0o644)
        new_tree = self.root / "new-tree"
        (new_tree / "setups/discord-aoe").mkdir(parents=True)
        (new_tree / "setups/discord-aoe/kakao-proof.ts").write_text("// new watcher\n")
        with tarfile.open(self.stage / "dori-mode-src.tar", "w") as archive:
            archive.add(new_tree / "setups", arcname="setups")
        self.enterContext(unittest.mock.patch.dict(installer.PINS, {
            "vault-request.before": hashlib.sha256(b"old wrapper").hexdigest(),
            "vault-request": hashlib.sha256(b"new wrapper").hexdigest()}))
        self.enterContext(unittest.mock.patch.object(installer, "SRC_TREE", installer.tree(new_tree)))
        self.reports = True
        (self.root / "etc/dori-kakao/dori.env").write_text("DORI_KAKAO_SELF_ID=secret-self-4242\nDORI_KAKAO_MENTION=짱도리\n")
        (self.root / "etc/dori-kakao/config.json").write_text(json.dumps({"rooms": {"a": "secret-room-9191"}}))
        (self.root / installer.OKDORI_SUDO).write_text("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao\n")
        (self.root / installer.KAKAO).write_bytes((KAKAO_SYSTEM / "kakao.py").read_bytes())
        self.visudo: list[list[str]] = []
        self.lines: list[str] = []

    def run_fake(self, argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
        """visudo, systemctl and the watcher's bun, as root runs them; a restart logs the proof socket coming up."""
        self.visudo.append(argv)
        if argv[:2] == ["/usr/bin/systemctl", "restart"]:
            with open(self.root / installer.WATCH_LOG, "a") as log:
                log.write("KAKAO_PROOF_READY dori-kakao-proof\n")
        if argv[0] == installer.BUN:
            self.assertTrue(as_kakao)
            return subprocess.CompletedProcess(argv, 0, json.dumps({"found": True, "mentions_self": self.reports}).encode(), b"")
        return subprocess.CompletedProcess(argv, 0, b"", b"")

    def proof_socket(self) -> None:
        """A stand-in for the watcher's socket under a test-only name (never the live dori-kakao-proof)."""
        name = f"kakao-installer-test-{os.getpid()}"
        self.enterContext(unittest.mock.patch.object(installer, "PROOF_SOCKET", name))
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind("\0" + name)
        server.listen(4)

        def serve() -> None:
            while True:
                try:
                    conn, _ = server.accept()
                except OSError:
                    return
                with conn:
                    conn.recv(4096)
                    conn.sendall(b'{"found": false}\n')

        thread = threading.Thread(target=serve)
        thread.start()
        self.addCleanup(thread.join, 5)
        self.addCleanup(server.close)
        self.addCleanup(server.shutdown, socket.SHUT_RDWR)

    def test_shape_shows_names_owner_mode_and_commands_never_values(self) -> None:
        installer.shape(self.root, self.lines.append)
        text = "\n".join(self.lines)
        self.assertIn("keys=DORI_KAKAO_SELF_ID,DORI_KAKAO_MENTION", text)
        self.assertIn("config.json file", text)
        self.assertIn("rule subject=okdori runas=dori-kakao commands=/opt/dori-kakao/bin/kakao(any args)", text)
        for value in ("secret-self-4242", "짱도리", "secret-room-9191"):
            self.assertNotIn(value, text)

    def test_parity_passes_for_okdoris_line_and_refuses_any_difference(self) -> None:
        installer.parity(self.root, self.lines.append)
        self.assertIn("PASS parity message send -> kakao.reply", self.lines)
        sudo = self.root / installer.OKDORI_SUDO
        for line, problem in (
                ("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao, /bin/sh\n", "sudo rules are"),
                ("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao message list\n", "fixed args")):
            with self.subTest(line=line):
                sudo.write_text(line)
                self.lines.clear()
                with self.assertRaises(installer.Stop):
                    installer.parity(self.root, self.lines.append)
                self.assertTrue(any(problem in l for l in self.lines if l.startswith("REFUSE parity")), self.lines)
        sudo.write_text("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao\n")
        kakao = self.root / installer.KAKAO
        kakao.write_bytes(kakao.read_bytes().replace(b'("member", "list")}', b'("member", "list"), ("message", "delete")}'))
        self.lines.clear()
        with self.assertRaises(installer.Stop):
            installer.parity(self.root, self.lines.append)
        self.assertIn("REFUSE parity: the line permits more than the vault requests: message delete", self.lines)

    def install(self, rooms: dict | None = None) -> None:
        card = {"owner_id": "111111111111111111", "card_bot_id": "222222222222222222",
                "allowed_channel_ids": ["333333333333333333"]}
        installer.apply(self.root, self.ids, b"helper", b"new wrapper",
                        rooms or {"rooms": {}, "confirm_authors": [], "ask_rooms": []}, card,
                        {"channel_id": installer.CONFIRM_CHANNEL, "bot_id": "222222222222222222"}, "", self.run_fake)

    def test_apply_writes_every_piece_with_its_mode_and_no_token_value(self) -> None:
        self.install()
        modes = {path: oct((self.root / path).stat().st_mode & 0o7777) for path in (
            installer.HELPER, installer.ROOMS, installer.VAULT_CFG, installer.SUDO, installer.VAULT,
            installer.VAULT / "discord.env", installer.LOGS / "reply.jsonl", *installer.SPOOLS)}
        self.assertEqual(modes[installer.SUDO], "0o440")
        self.assertEqual(modes[installer.ROOMS], "0o640")
        self.assertEqual(modes[installer.VAULT / "discord.env"], "0o600")
        self.assertEqual({modes[spool] for spool in installer.SPOOLS}, {"0o1730"})
        self.assertEqual((self.root / installer.SUDO).read_text(), installer.RULE)
        self.assertEqual(json.loads((self.root / installer.ROOMS).read_text())["rooms"], {})
        config = json.loads((self.root / installer.VAULT_CFG).read_text())
        self.assertEqual(config["requests"], installer.REQUESTS)
        self.assertEqual(config["card_checker"], [installer.VAULT_BIN, "--check"])
        self.assertEqual(config["owner_reply"], {"channel_id": "1555211347338199112", "bot_id": "222222222222222222"})
        self.assertEqual({n: e.get("timeout") for n, e in config["requests"].items() if "timeout" in e},
                         {"kakao.rooms": 120, "kakao.read": 120, "kakao.read-asked": 120, "kakao.send-file": 600})
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"new wrapper")
        self.assertNotIn("DISCORD_BOT_TOKEN=", (self.root / installer.VAULT / "discord.env").read_text())
        self.assertEqual([argv[1] for argv in self.visudo], ["-cqf", "-cq"])
        self.assertFalse(list((self.root / "etc/sudoers.d").glob(".*")))

    def test_a_refused_drop_in_leaves_nothing_enabling(self) -> None:
        def refuse(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
            return subprocess.CompletedProcess(argv, 1, b"", b"")
        with self.assertRaises(installer.Stop):
            installer.apply(self.root, self.ids, b"helper", b"new wrapper", {"rooms": {}, "confirm_authors": [], "ask_rooms": []},
                            {"owner_id": "1", "card_bot_id": "2", "allowed_channel_ids": []}, {}, "", refuse)
        for path in (installer.HELPER, installer.ROOMS, installer.VAULT_CFG, installer.SUDO):
            self.assertFalse((self.root / path).exists(), path)
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"old wrapper")
        self.assertFalse(list((self.root / "etc/sudoers.d").glob(".*")))

    def test_an_unknown_wrapper_is_never_replaced(self) -> None:
        (self.root / installer.WRAPPER).write_bytes(b"someone else's wrapper")
        with self.assertRaisesRegex(installer.Stop, "neither the pinned release"):
            self.install()
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"someone else's wrapper")

    def test_watcher_redeploy_swaps_the_tree_restarts_only_the_watcher_and_keeps_a_backup(self) -> None:
        self.proof_socket()
        installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// new watcher\n")
        self.assertEqual((self.root / installer.WATCH_BACKUP / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")
        systemctl = [argv for argv in self.visudo if argv[0] == "/usr/bin/systemctl"]
        self.assertEqual({argv[-1] for argv in systemctl}, {"dori-kakao-watch.service"})
        self.assertIn(["/usr/bin/systemctl", "restart", "dori-kakao-watch.service"], systemctl)
        self.assertTrue(self.lines[-1].startswith("PASS watcher on this tree"), self.lines)
        with self.assertRaisesRegex(installer.Stop, "not rolled back"):
            installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)

    def test_a_watcher_that_does_not_report_name_calls_is_replaced_by_the_old_tree(self) -> None:
        self.proof_socket()
        self.reports = False
        with self.assertRaisesRegex(installer.Stop, "old tree restored and running"):
            installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")
        self.assertFalse((self.root / installer.WATCH_BACKUP).exists())
        restarts = [argv for argv in self.visudo if argv[:2] == ["/usr/bin/systemctl", "restart"]]
        self.assertEqual(len(restarts), 2)

    def test_rollback_removes_the_pieces_and_puts_back_wrapper_and_watcher(self) -> None:
        self.proof_socket()
        self.install()
        installer.redeploy_watcher(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        installer.rollback(self.root, self.ids, self.stage, self.run_fake, self.lines.append)
        for path in (installer.HELPER, installer.ROOMS, installer.VAULT_CFG, installer.SUDO, installer.WATCH_BACKUP):
            self.assertFalse((self.root / path).exists(), path)
        for kept in (installer.VAULT / "discord-replay.log", installer.LOGS / "reply.jsonl", installer.OKDORI_SUDO):
            self.assertTrue((self.root / kept).exists(), kept)
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"old wrapper")
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")
        self.assertIn("PASS watcher back on the earlier tree", "\n".join(self.lines))

    def test_rooms_are_picked_by_number_and_shown_without_ids(self) -> None:
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"나와의 채팅": {"id": "4401"}, "가족방": {"id": "4402"},
                                                                     "새 방": {"id": "4403"}}))
        answers = iter(["y", "1", "family", "standing", "", "3", "", "77"])  # listed by name: 가족방, 나와의 채팅, 새 방
        rooms = installer.ask_rooms(self.root, lambda _prompt: next(answers), self.lines.append)
        self.assertEqual(rooms, {"rooms": {"owner-self": {"chat": "4401", "class": "standing"},
                                           "family": {"chat": "4402", "class": "standing"}},
                                 "confirm_authors": ["77"], "ask_rooms": ["4403"]})
        self.assertFalse(any(i in line for line in self.lines for i in ("4401", "4402", "4403")))

    def lane_env(self, bot: str = installer.ZZANG_BOT, owner: str = "111111111111111111") -> str:
        token = base64.urlsafe_b64encode(bot.encode()).decode().rstrip("=") + ".synthetic." + "t" * 27
        env = self.root / installer.LANE_ENV
        env.parent.mkdir(parents=True)
        env.write_text(f"DORI_DISCORD_GUILD=1\nDORI_DISCORD_TOKEN={token}\nDORI_DISCORD_OWNER={owner}\n")
        env.chmod(0o600)
        (self.root / installer.LEAD_CFG).write_text(json.dumps({"discord_card": {
            "owner_id": "111111111111111111", "card_bot_id": "222222222222222222", "allowed_channel_ids": ["333333333333333333"]}}))
        return token

    def test_discord_settings_are_derived_and_taken_with_one_y(self) -> None:
        token = self.lane_env()
        prompts: list[str] = []
        card, reply, got = installer.discord_settings(self.root, self.ids, lambda p: prompts.append(p) or "",
                                                      self.lines.append, lambda _p: self.fail("no token typing"))
        self.assertEqual(prompts, ["이대로? [Y/n] "])
        self.assertEqual(card, {"owner_id": "111111111111111111", "card_bot_id": installer.ZZANG_BOT,
                                "allowed_channel_ids": ["333333333333333333"]})
        self.assertEqual((reply, got), ({"channel_id": installer.CONFIRM_CHANNEL, "bot_id": installer.ZZANG_BOT}, token))
        self.assertNotIn(token, "\n".join(self.lines + prompts))
        self.assertNotIn(token.split(".")[0], "\n".join(self.lines + prompts))

    def test_another_bot_or_owner_falls_back_to_typing(self) -> None:
        for bot, owner in (("1555209184281100321", "111111111111111111"), (installer.ZZANG_BOT, "444444444444444444")):
            with self.subTest(bot=bot, owner=owner):
                shutil.rmtree(self.root / installer.LANE_ENV.parent, ignore_errors=True)
                self.lane_env(bot, owner)
                typed = iter(["111111111111111111", "555555555555555555", "333333333333333333"])
                card, reply, token = installer.discord_settings(self.root, self.ids, lambda _p: next(typed),
                                                                self.lines.append, lambda _p: "")
                self.assertEqual((card["card_bot_id"], reply["bot_id"], token), ("555555555555555555",) * 2 + ("",))

    def test_owner_self_is_the_self_chat_with_one_y(self) -> None:
        rooms = self.root / installer.WATCH_ROOMS
        for known, answers, expected in (
                ({"나와의 채팅": {"id": "4401"}, "가족방": {"id": "4402"}}, [""], "4401"),
                ({"홍길동": {"id": "4409", "type": "MemoChat"}, "가족방": {"id": "4402"}}, ["y"], "4409"),
                ({"나와의 채팅": {"id": "4401"}, "가족방": {"id": "4402"}}, ["n", "1"], "4402"),
                ({"가족방": {"id": "4402"}}, ["1"], "4402")):
            with self.subTest(answers=answers, known=list(known)):
                rooms.write_text(json.dumps(known, ensure_ascii=False))
                given = iter(answers)
                self.lines.clear()
                got = installer.owner_self(self.root, lambda _p: next(given), self.lines.append)
                self.assertEqual(got, {"owner-self": {"chat": expected, "class": "standing"}})
                self.assertIsNone(next(given, None))
                self.assertFalse(any(i in line for line in self.lines for i in ("4401", "4402", "4409")))

    def test_an_install_that_does_not_verify_rolls_itself_back(self) -> None:
        self.lane_env()
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"나와의 채팅": {"id": "4401"}}, ensure_ascii=False))
        for path, source in ((installer.CARD_CHECKER, HERE / "check-card-discord"), (installer.KAKAO, KAKAO_SYSTEM / "kakao.py")):
            (self.root / path).parent.mkdir(parents=True, exist_ok=True)
            (self.root / path).write_bytes(source.read_bytes())
            (self.root / path).chmod(0o755)
        for name, data in (("kakao-vault", b"helper"), ("vault-request", b"new wrapper")):
            (self.stage / name).write_bytes(data)
            (self.stage / name).chmod(0o644)
        self.enterContext(unittest.mock.patch.dict(installer.PINS, {"kakao-vault": hashlib.sha256(b"helper").hexdigest()}))
        prompts: list[str] = []
        # The wrapper probe answers rc 0 and logs nothing: verify cannot pass.
        with self.assertRaisesRegex(installer.Stop, "rolled back"):
            installer.install(self.root, self.ids, self.stage, lambda p: prompts.append(p) or "", self.lines.append,
                              lambda _p: self.fail("no typing"), self.run_fake)
        self.assertEqual(prompts, ["이대로? [Y/n] "] * 2)
        self.assertIn("PASS installed", self.lines)
        self.assertTrue(any(l.startswith("REFUSE") and l.endswith("rolling back") for l in self.lines), self.lines)
        for path in (installer.HELPER, installer.ROOMS, installer.VAULT_CFG, installer.SUDO, installer.WATCH_BACKUP):
            self.assertFalse((self.root / path).exists(), path)
        self.assertEqual((self.root / installer.WRAPPER).read_bytes(), b"old wrapper")
        self.assertEqual((self.root / installer.WATCH_SRC / "setups/discord-aoe/kakao-proof.ts").read_text(), "// old watcher\n")

    def test_test_send_spends_the_owner_basis_once(self) -> None:
        self.install({"rooms": {"owner-self": {"chat": "4401", "class": "standing"}}, "confirm_authors": [], "ask_rooms": []})
        sent: list[list[str]] = []

        def helper(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
            self.assertTrue(as_kakao)
            sent.append(argv)
            return subprocess.CompletedProcess(argv, 0, b"", b"")

        basis = "1580206354134601759"
        installer.test_send(self.root, self.ids, basis, helper, self.lines.append)
        digest = hashlib.sha256(installer.TEST_TEXT.encode()).hexdigest()
        self.assertEqual(sent, [[str(self.root / installer.HELPER), "--send", "owner-self", digest]])
        self.assertEqual((self.root / installer.SPOOLS[0] / f"{digest}.txt").read_text(), installer.TEST_TEXT)
        self.assertEqual(self.lines[-1], f"PASS test send rc 0 alias owner-self chars {len(installer.TEST_TEXT)} "
                                         f"(basis {basis} now used)")
        with self.assertRaisesRegex(installer.Stop, "already used"):
            installer.test_send(self.root, self.ids, basis, helper, self.lines.append)
        self.assertEqual(len(sent), 1)
        self.assertNotIn(installer.TEST_TEXT, "\n".join(self.lines))


class WrapperChainTests(unittest.TestCase):
    """vault-request -> kakao-vault --check -> check-card-discord (loopback Discord) -> kakao-vault --send."""

    def setUp(self) -> None:
        self.discord = test_check_card_discord.DiscordCardTests()
        self.addCleanup(self.discord.doCleanups)
        self.discord.setUp()
        self.wrapper = test_vault_request.VaultRequestTests()
        self.addCleanup(self.wrapper.doCleanups)
        self.wrapper.setUp()
        root = self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("drafts", "outbox", "state"):
            (root / name).mkdir()
        for name in ("kakao-replay.log", "reply.jsonl"):
            (root / name).touch(mode=0o600)
        (root / "reply-rooms.json").write_text(json.dumps({"rooms": {"family": {"chat": FAMILY, "class": "standing"}},
                                                           "confirm_authors": [], "ask_rooms": []}))
        (root / "reply-rooms.json").chmod(0o640)
        (root / "kakao.py").write_text(SENDER)
        self.sent = root / "sent.jsonl"
        settings = root / "settings.json"
        settings.write_text(json.dumps({
            "ROOMS": str(root / "reply-rooms.json"), "DRAFTS": str(root / "drafts"), "OUTBOX": str(root / "outbox"),
            "SCRATCH": str(root / "state"), "TRIGGERS": str(root / "kakao-replay.log"), "LOG": str(root / "reply.jsonl"),
            "PROOF_SOCKET": f"kakao-vault-chain-{os.getpid()}", "CONFIG_OWNER": os.getuid(),
            "KAKAO": [sys.executable, "-I", str(root / "kakao.py"), str(self.sent)],
            "DISCORD_CHECKER": self.discord.command()}))
        vault = [sys.executable, "-IB", "-c", BOOT, str(KAKAO_SYSTEM / "kakao-vault.py"), str(settings)]
        requests = {name: {**entry, "argv": [*vault, *entry["argv"][1:]]} for name, entry in installer.REQUESTS.items()
                    if entry["argv"][0] == installer.VAULT_BIN}
        self.wrapper.config.update(self.discord.config, card_checker=[*vault, "--check"], requests=requests)
        self.discord.name = "kakao.reply"

    def card_for(self, *args: str) -> None:
        canonical = json.dumps(list(args), ensure_ascii=False, separators=(",", ":")).encode()
        self.discord.card["content"] = (f"짱돌이 가족방에 답장\n{self.discord.card_line(canonical)}\n✅ 실행 · ⛔ 취소")

    def draft(self, text: str) -> str:
        digest = hashlib.sha256(text.encode()).hexdigest()
        (self.root / "drafts" / f"{digest}.txt").write_text(text)
        return digest

    def sends(self) -> list[list[str]]:
        return [json.loads(line) for line in self.sent.read_text().splitlines()] if self.sent.exists() else []

    def test_one_approved_card_sends_once(self) -> None:
        digest = self.draft("가족방 답장")
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", digest), "card")
        self.card_for("family", digest)
        result = self.wrapper.invoke("kakao.reply", "family", digest, "--card", self.discord.proof)
        self.assertEqual((result.returncode, result.stdout), (0, b"KAKAO_VAULT_DONE send family\n"))
        self.assertEqual(self.sends(), [["message", "send", "--", FAMILY, "가족방 답장"]])
        self.draft("가족방 답장")
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", digest, "--card", self.discord.proof), "card")
        self.assertEqual(len(self.sends()), 1)

    def test_owner_cancel_or_another_body_sends_nothing(self) -> None:
        digest = self.draft("원래 글")
        self.card_for("family", digest)
        other = self.draft("다른 글")
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", other, "--card", self.discord.proof), "card")
        self.discord.votes[("⛔", 0)] = [{"id": test_check_card_discord.OWNER}]
        self.wrapper.assert_refused(self.wrapper.invoke("kakao.reply", "family", digest, "--card", self.discord.proof), "card")
        self.assertEqual(self.sends(), [])

    def test_read_passes_kakao_output_through(self) -> None:
        result = self.wrapper.invoke("kakao.read", FAMILY, "20")
        self.assertEqual((result.returncode, result.stdout), (0, f"fake list of {FAMILY}\n".encode()))
        self.assertEqual(self.sends(), [["message", "list", FAMILY, "-n", "20"]])


if __name__ == "__main__":
    unittest.main()
