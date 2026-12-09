"""Offline authorization and separate scratch-root publication tests."""
import datetime as dt
import hashlib
import json
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
OWNER = runpy.run_path(str(HERE / "mis-owner-read"))
INSTALL = runpy.run_path(str(HERE / "root-vault-mis-status-v1.py"))


class MisStatus(unittest.TestCase):
    def test_verified_message_is_consumed_before_a_second_read(self):
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            ledger = d / "replay"
            ledger.touch(mode=0o600)
            ch, mid, ref = "1" * 18, "2" * 18, "a" * 32
            profile = d / "site.json"
            profile.write_text(json.dumps({"guild": "g", "queries": {ref: {"owner_text": "status only"}}}))
            policy = SimpleNamespace(owner_id="own", channel_ids={ch}, replay_ledger=ledger, token_env=None)
            msg = dict(id=mid, channel_id=ch, author={"id": "own"}, timestamp=dt.datetime.now(dt.timezone.utc).isoformat(),
                       edited_timestamp=None, content="status only")
            api = runpy.run_path(str(HERE / "check-card-discord"))
            real_consume = api["consume"]
            client = Mock()
            client.get.side_effect = lambda path: msg if "/messages/" in path else {"guild_id": "g"}
            api.update(Policy=Mock(load=lambda _: policy), open_file=lambda *args: os.open(profile, os.O_RDONLY),
                       Discord=lambda _: client, read_token=lambda _: None)
            args = [ref, ch + "/" + mid, hashlib.sha256(profile.read_bytes()).hexdigest()]
            with patch.object(runpy, "run_path", return_value=api):
                msg["content"] = "different"
                self.assertFalse(OWNER["main"](args))
                self.assertEqual(ledger.read_bytes(), b"")
                msg["content"] = "status only"
                self.assertTrue(OWNER["main"](args))
                with self.assertRaises(api["Refused"]):
                    OWNER["main"](args)
            self.assertRegex(ledger.read_text(), "^" + mid + " [a-f0-9]{64}\n$")
            with self.assertRaises(api["Refused"]):
                real_consume(ledger, mid, "other operation")

    def test_direct_message(self):
        now = dt.datetime.now(dt.timezone.utc)
        m = dict(id="2", channel_id="1", author={"id": "owner"}, timestamp=now.isoformat(),
                 edited_timestamp=None, content="fixture status please")

        def check(**change):
            return OWNER["matches"](dict(m, **change), "owner", "1", "2", m["content"], now)

        self.assertTrue(check())
        for change in [{"author": {"id": "other"}}, {"author": {"id": "owner", "bot": True}},
                       {"webhook_id": "x"}, {"edited_timestamp": now.isoformat()}, {"content": "different"},
                       {"channel_id": "3"}, {"timestamp": (now - dt.timedelta(minutes=16)).isoformat()}]:
            self.assertFalse(check(**change))

    def test_scratch_install_keeps_existing_requests_and_refuses_wrong_pin(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "root"
            stage = Path(temp) / "stage"
            stage.mkdir()
            keep = root / INSTALL["KEEP"]
            lib = root / INSTALL["LIB"]
            cfg = root / INSTALL["CFG"]
            for d in (keep, lib, cfg.parent):
                d.mkdir(parents=True)
            existing = {"requests": {"old.read": {"kind": "read"}}, "extra": "retained"}
            cfg.write_text(json.dumps(existing))
            (lib / "check-card-discord").write_bytes((HERE / "check-card-discord").read_bytes())
            old = b"synthetic previous keeper"
            (keep / "keep.ts").write_bytes(old)
            src = HERE.parents[1] / "skills/dori-mode/setups/moodori-vpn-keep"
            for n in INSTALL["FILES"]:
                (stage / n).write_bytes(((HERE if n == "mis-owner-read" else src) / n).read_bytes())
            (stage / "mis-request.json").write_bytes((HERE / "mis-request.json").read_bytes())
            state = root / "var/lib/dori-vault/state/vpn-keep"
            state.mkdir(parents=True)
            # CI may use a group-writable umask; the staged deployment must not.
            for f in [root, *root.rglob("*"), *stage.iterdir()]:
                f.chmod(0o700 if f.is_dir() else 0o600)
            apply = INSTALL["apply"]
            with self.assertRaises(ValueError):
                apply(root, stage, os.geteuid(), os.geteuid())
            self.assertEqual(json.loads(cfg.read_text()), existing)
            with patch.dict(apply.__globals__, OLD_KEEP=hashlib.sha256(old).hexdigest()):
                def install():
                    apply(root, stage, os.geteuid(), os.geteuid())

                def refused_before_writes():
                    with self.assertRaises((OSError, ValueError)):
                        install()
                    self.assertFalse((stage / "before-mis-status").exists())
                    self.assertEqual(json.loads(cfg.read_text()), existing)
                    self.assertEqual((keep / "keep.ts").read_bytes(), old)
                    self.assertFalse((lib / "mis-owner-read").exists())

                state.rmdir()
                refused_before_writes()
                state.mkdir(mode=0o700)
                state.chmod(0o750)
                refused_before_writes()
                state.chmod(0o700)
                for name in (*INSTALL["FILES"], "mis-request.json"):
                    f = stage / name
                    blob = f.read_bytes()
                    f.write_bytes(blob + b" ")
                    refused_before_writes()
                    f.write_bytes(blob)
                install()
                with self.assertRaises(ValueError):
                    install()
            conf = json.loads(cfg.read_text())
            self.assertEqual(conf["requests"].pop("portal.mis.status")["kind"], "read")
            self.assertEqual(conf, existing)
            self.assertEqual((stage / "before-mis-status/keep.ts").read_bytes(), old)
            self.assertEqual((keep / "keep.ts").read_bytes(), (src / "keep.ts").read_bytes())
            self.assertEqual((lib / "mis-owner-read").stat().st_mode & 0o777, 0o755)
