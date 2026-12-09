"""Offline authorization and separate scratch-root publication tests."""
import datetime as dt
import hashlib
import json
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
OWNER = runpy.run_path(str(HERE / "mis-owner-read"))
INSTALL = runpy.run_path(str(HERE / "root-vault-mis-status-v1.py"))


class MisStatus(unittest.TestCase):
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
            # CI may use a group-writable umask; the staged deployment must not.
            for f in [root, *root.rglob("*"), *stage.iterdir()]:
                f.chmod(0o700 if f.is_dir() else 0o600)
            apply = INSTALL["apply"]
            with self.assertRaises(ValueError):
                apply(root, stage, os.geteuid())
            self.assertEqual(json.loads(cfg.read_text()), existing)
            with patch.dict(apply.__globals__, OLD_KEEP=hashlib.sha256(old).hexdigest()):
                apply(root, stage, os.geteuid())
                with self.assertRaises(ValueError):
                    apply(root, stage, os.geteuid())
            conf = json.loads(cfg.read_text())
            self.assertEqual(conf["requests"].pop("portal.mis.status")["kind"], "read")
            self.assertEqual(conf, existing)
            self.assertEqual((stage / "before-mis-status/keep.ts").read_bytes(), old)
            self.assertEqual((keep / "keep.ts").read_bytes(), (src / "keep.ts").read_bytes())
            self.assertEqual((lib / "mis-owner-read").stat().st_mode & 0o777, 0o755)
