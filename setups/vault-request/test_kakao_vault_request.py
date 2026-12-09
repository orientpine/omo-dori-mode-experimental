"""kakao.* vault requests: parity with okdori's line, the root installer, and the wrapper -> kakao-vault -> Discord
card chain, all with fakes (loopback Discord, a recording kakao, temporary roots)."""

import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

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
        for path in ("etc/dori-kakao", "etc/sudoers.d", "etc/dori-vault", "opt/dori-kakao/bin",
                     "var/lib/dori-kakao/state", "var/log/dori-vault"):
            (self.root / path).mkdir(parents=True)
        (self.root / "etc/dori-kakao/dori.env").write_text("DORI_KAKAO_SELF_ID=secret-self-4242\nDORI_KAKAO_MENTION=짱도리\n")
        (self.root / "etc/dori-kakao/config.json").write_text(json.dumps({"rooms": {"a": "secret-room-9191"}}))
        (self.root / installer.OKDORI_SUDO).write_text("okdori ALL=(dori-kakao) NOPASSWD: /opt/dori-kakao/bin/kakao\n")
        (self.root / installer.KAKAO).write_bytes((KAKAO_SYSTEM / "kakao.py").read_bytes())
        self.visudo: list[list[str]] = []
        self.lines: list[str] = []

    def run_fake(self, argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
        self.assertFalse(as_kakao)
        self.visudo.append(argv)
        return subprocess.CompletedProcess(argv, 0, b"", b"")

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
        installer.apply(self.root, self.ids, b"helper", rooms or {"rooms": {}, "confirm_authors": [], "ask_rooms": []},
                        card, "", self.run_fake)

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
        self.assertNotIn("DISCORD_BOT_TOKEN=", (self.root / installer.VAULT / "discord.env").read_text())
        self.assertEqual([argv[1] for argv in self.visudo], ["-cqf", "-cq"])
        self.assertFalse(list((self.root / "etc/sudoers.d").glob(".*")))

    def test_a_refused_drop_in_leaves_nothing_enabling(self) -> None:
        def refuse(argv: list[str], as_kakao: bool = False) -> subprocess.CompletedProcess:
            return subprocess.CompletedProcess(argv, 1, b"", b"")
        with self.assertRaises(installer.Stop):
            installer.apply(self.root, self.ids, b"helper", {"rooms": {}, "confirm_authors": [], "ask_rooms": []},
                            {"owner_id": "1", "card_bot_id": "2", "allowed_channel_ids": []}, "", refuse)
        for path in (installer.HELPER, installer.ROOMS, installer.VAULT_CFG, installer.SUDO):
            self.assertFalse((self.root / path).exists(), path)
        self.assertFalse(list((self.root / "etc/sudoers.d").glob(".*")))

    def test_rollback_removes_the_four_pieces_and_keeps_ledgers(self) -> None:
        self.install()
        installer.rollback(self.root, self.run_fake, self.lines.append)
        for path in (installer.HELPER, installer.ROOMS, installer.VAULT_CFG, installer.SUDO):
            self.assertFalse((self.root / path).exists(), path)
        for kept in (installer.VAULT / "discord-replay.log", installer.LOGS / "reply.jsonl", installer.OKDORI_SUDO):
            self.assertTrue((self.root / kept).exists(), kept)

    def test_rooms_are_picked_by_number_and_shown_without_ids(self) -> None:
        (self.root / installer.WATCH_ROOMS).write_text(json.dumps({"나와의 채팅": {"id": "4401"}, "가족방": {"id": "4402"},
                                                                     "새 방": {"id": "4403"}}))
        answers = iter(["2", "1", "family", "standing", "", "3", "", "77"])  # listed by name: 가족방, 나와의 채팅, 새 방
        rooms = installer.ask_rooms(self.root, lambda _prompt: next(answers), self.lines.append)
        self.assertEqual(rooms, {"rooms": {"owner-self": {"chat": "4401", "class": "standing"},
                                           "family": {"chat": "4402", "class": "standing"}},
                                 "confirm_authors": ["77"], "ask_rooms": ["4403"]})
        self.assertFalse(any(i in line for line in self.lines for i in ("4401", "4402", "4403")))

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
