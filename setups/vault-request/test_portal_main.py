"""portal.main: its vault-request entries and the scratch-root install."""
import json
import os
import runpy
import stat
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
KEEP_SRC = HERE.parents[1] / "skills/dori-mode/setups/moodori-vpn-keep"
MAIN = runpy.run_path(str(HERE / "root-vault-portal-main.py"))
V2 = runpy.run_path(str(HERE / MAIN["V2_NAME"]))
WRAPPER = runpy.run_path(str(HERE / "vault-request"))
SPEC = json.loads((HERE / "portal-main-request.json").read_text())
READ = "/opt/dori-vault-keeper/src/skills/dori-mode/setups/moodori-vpn-keep/portal-main.ts"


class PortalMain(unittest.TestCase):
    def test_request_args_admit_only_a_board_key_page_post_id_and_attachment_number(self):
        for name, op, words in [("portal.main", "list", ["kimmon", "2"]), ("portal.main.find", "find", ["kimmon", "AX-MVP 발표"]),
                                ("portal.main.post", "post", ["kimmon", "2", "BM2002"]),
                                ("portal.main.attach", "attach", ["kimmon", "2", "BM2002", "1"])]:
            self.assertEqual(WRAPPER["prepare"](SPEC[name], words).argv[1:], [READ, op, *words])
        for name, words in [("portal.main", ["Kimmon", "1"]), ("portal.main", ["kimmon", "0"]), ("portal.main", ["kimmon", "1000"]),
                            ("portal.main", ["../x", "1"]), ("portal.main.find", ["kimmon", "a\nb"]), ("portal.main.find", ["kimmon", "-x"]),
                            ("portal.main.post", ["kimmon", "1", "../etc"]), ("portal.main.attach", ["kimmon", "1", "BM1", "0"])]:
            with self.assertRaises(WRAPPER["Refusal"]):
                WRAPPER["prepare"](SPEC[name], words)

    def test_scratch_install_writes_the_read_out_folder_and_board_list_and_keeps_every_request(self):
        with tempfile.TemporaryDirectory() as temp:
            root, stage = Path(temp) / "root", Path(temp) / "stage"
            stage.mkdir()
            cfg = root / V2["CFG"]
            for d in (root / V2["KEEP"], root / V2["LIB"], cfg.parent, root / "var/lib"):
                d.mkdir(parents=True)
            for n, p in V2["paths"](root).items():
                p.write_bytes(((HERE if n == "mis-owner-read" else KEEP_SRC) / n).read_bytes())
            existing = {"requests": {"old.read": {"kind": "read"}}, "extra": 1}
            cfg.write_text(json.dumps(existing))
            for n in (*MAIN["PINS"], MAIN["V2_NAME"]):
                (stage / n).write_bytes(((KEEP_SRC if n.endswith(".ts") else HERE) / n).read_bytes())
            for f in [root, *root.rglob("*"), *stage.iterdir()]:
                f.chmod(0o755 if f.is_dir() else 0o600)
            uid, gid = os.geteuid(), os.getegid()
            base = MAIN["v2"](stage, uid)
            files, owners = MAIN["staged"](stage, uid, base), (uid, gid, gid)
            target, policy, out = MAIN["read_path"](root, base), root / MAIN["POLICY"], root / MAIN["OUT"] / "portal-main"

            def refused_before_writes():
                with self.assertRaises((OSError, ValueError)):
                    MAIN["apply"](root, stage, uid, base, files, owners)
                self.assertEqual(json.loads(cfg.read_text()), existing)
                self.assertFalse(target.exists() or policy.exists() or out.exists())

            installed = base["paths"](root)["vault-edge.ts"]
            good = installed.read_bytes()
            installed.write_bytes(good + b"// drift")
            refused_before_writes()
            installed.write_bytes(good)
            for name in MAIN["PINS"]:
                b = (stage / name).read_bytes()
                (stage / name).write_bytes(b + b" ")
                with self.assertRaises(ValueError):
                    MAIN["staged"](stage, uid, base)
                (stage / name).write_bytes(b)
            # a failure after the read file is published puts everything back: an out-folder parent that is a file
            (root / MAIN["OUT"]).write_text("")
            refused_before_writes()
            (root / MAIN["OUT"]).unlink()
            (stage / MAIN["BACKUP"] / "requests.json").unlink()
            (stage / MAIN["BACKUP"]).rmdir()
            MAIN["apply"](root, stage, uid, base, files, owners)
            conf = json.loads(cfg.read_text())
            self.assertEqual({n: conf["requests"].pop(n) for n in MAIN["NAMES"]}, SPEC)
            self.assertEqual(conf, existing)
            self.assertEqual(target.read_bytes(), (KEEP_SRC / "portal-main.ts").read_bytes())
            self.assertEqual(json.loads(policy.read_text()), json.loads((HERE / "portal-main-defaults.json").read_text()))
            modes = [stat.S_IMODE(p.stat().st_mode) for p in (target, policy, out, out.parent)]
            self.assertEqual(modes, [0o644, 0o640, 0o2750, 0o755])
            with self.assertRaises(ValueError):
                MAIN["apply"](root, stage, uid, base, files, owners)

    def test_shipped_board_list_starts_with_kimmon_and_pins_match(self):
        self.assertEqual(json.loads((HERE / "portal-main-defaults.json").read_text())["boards"], {"kimmon": {"path": ["KIMM:ON"], "attach": ["AttView.jsp"]}})
        listed = {n: h for h, n in (line.split("  ") for line in (HERE / "portal-main.sha256").read_text().splitlines())}
        for name, pin in MAIN["PINS"].items():
            self.assertEqual((V2["digest"](((KEEP_SRC if name.endswith(".ts") else HERE) / name).read_bytes()), listed[name]), (pin, pin), name)
        self.assertEqual(listed[MAIN["V2_NAME"]], MAIN["V2_PIN"])
        self.assertEqual(listed["root-vault-portal-main.py"], V2["digest"]((HERE / "root-vault-portal-main.py").read_bytes()))


if __name__ == "__main__":
    unittest.main()
