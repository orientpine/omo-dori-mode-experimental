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
INSTALL = runpy.run_path(str(HERE / "root-vault-mis-status-v2.py"))
PROBE = {
    "datasets": [{"path": ["mainframe", "form", "ds_list"], "rows": 2, "columns": [
        {"id": c, "type": "STRING", "size": 32, "first": {"t": "string", "len": 8}} for c in ("OWNER", "DOC", "STAT", "DAY")]}],
    "grids": [{"path": ["mainframe", "form", "grid"], "binds": "ds_list"}],
    "totals": [{"path": ["mainframe", "form", "cnt"], "rows_of": [0]}],
}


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
            uid = os.geteuid()
            with self.assertRaisesRegex(RuntimeError, "not the #605 tree"):
                apply(root, stage, uid, uid)
            with patch.dict(apply.__globals__, PRE_COMBINED_KEEP=hashlib.sha256(old).hexdigest()), \
                    self.assertRaisesRegex(RuntimeError, "run the combined owner line"):
                apply(root, stage, uid, uid)
            pinned = dict(OLD_KEEP=hashlib.sha256(old).hexdigest(), OLD_TREE=INSTALL["tree"](root / INSTALL["SRC"], uid))
            (keep / "stray.ts").write_bytes(b"not in the #605 tree")
            (keep / "stray.ts").chmod(0o600)
            with patch.dict(apply.__globals__, pinned), self.assertRaisesRegex(RuntimeError, "not the #605 tree"):
                apply(root, stage, uid, uid)
            (keep / "stray.ts").unlink()
            self.assertEqual(json.loads(cfg.read_text()), existing)
            self.assertFalse((stage / "before-mis-status").exists())
            with patch.dict(apply.__globals__, pinned):
                def install():
                    apply(root, stage, os.geteuid(), os.geteuid())

                def refused_before_writes():
                    with self.assertRaises((OSError, ValueError, RuntimeError)):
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
                with self.assertRaisesRegex(RuntimeError, "not the #605 tree"):
                    install()
            conf = json.loads(cfg.read_text())
            self.assertEqual(conf["requests"].pop("portal.mis.status")["kind"], "read")
            self.assertEqual(conf, existing)
            self.assertEqual((stage / "before-mis-status/keep.ts").read_bytes(), old)
            self.assertEqual((keep / "keep.ts").read_bytes(), (src / "keep.ts").read_bytes())
            self.assertEqual((lib / "mis-owner-read").stat().st_mode & 0o777, 0o755)
            INSTALL["undo"](root, stage)
            self.assertEqual(json.loads(cfg.read_text()), existing)
            self.assertEqual((keep / "keep.ts").read_bytes(), old)
            self.assertEqual(sorted(p.name for p in keep.iterdir()), ["keep.ts"])
            self.assertFalse((lib / "mis-owner-read").exists())

    def test_policy_is_written_only_from_confirmed_probe_columns(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "mis-status.json"
            target.write_text(json.dumps({"guild": "1" * 18, "target": "old", "stamp": ["x"], "queries": {"a" * 32: {"kind": "count"}}}))
            shown = []

            def run(answers, owner="self-value"):
                replies = iter(answers)
                return INSTALL["write_policy"](PROBE, "https://example.invalid/list", target, lambda _: next(replies),
                                               lambda _: owner, shown.append, os.getgid())

            before = target.read_bytes()
            self.assertFalse(run(["0", "0", "OWNER", "DOC", "STAT", "DAY", "done", "completed", "", "n"]))
            self.assertEqual(target.read_bytes(), before)
            with self.assertRaises(ValueError):
                run(["0", "0", "OWNER", "NOPE"])
            with self.assertRaises(ValueError):
                run(["0", "0", "OWNER", "DOC", "STAT", "DAY", "done", "approved"])
            self.assertEqual(target.read_bytes(), before)
            self.assertTrue(run(["0", "0", "OWNER", "DOC", "STAT", "DAY", "done", "completed", "", "y"]))
            self.assertEqual(target.stat().st_mode & 0o777, 0o640)
            self.assertEqual(json.loads(target.read_text()), {
                "guild": "1" * 18, "url": "https://example.invalid/list", "dataset": ["mainframe", "form", "ds_list"],
                "total": ["mainframe", "form", "cnt"], "ownerColumn": "OWNER", "idColumn": "DOC", "stateColumn": "STAT",
                "dateColumn": "DAY", "ownerValue": "self-value", "mapping": {"done": "completed"},
                "queries": {"a" * 32: {"kind": "count"}}})
            self.assertFalse(any("self-value" in line for line in shown))
