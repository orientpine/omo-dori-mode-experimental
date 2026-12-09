#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
qa=/home/oriclaw/.dori/qa/dori-one-lead-migrate
src=$qa/gate-src/skills/dori-mode/setups/egress-gate
base=/var/backups/dori-gate-picks
gate_sha=22638f7fd47fbf6e69218cf4ae61aea64e5a5e26849cdf0525a5fe96641c270c
test_sha=16524d1131b5fec2bff4ffc3c6cd3497b0d6b14ca47368d243ecca4950c4c4bb
undo_sha=b668fb30d52008fa409835e845d14d46c3a0d3e71ac948a47a1ccc512227e0f8
check() { printf '%s  %s\n' "$1" "$2" | sha256sum --check --status; }
case "${1:---dry-run}" in
  --dry-run)
    check "$gate_sha" "$src/gate.py"; check "$test_sha" "$src/test_gate.py"
    check "$undo_sha" "$qa/root-gate-rollback.sh"
    echo 'APPLY: 3 payload pins OK. Check live baseline, custody, client UID and listener.'
    echo 'Back up /etc/dori-gate and /opt/dori-gate; install gate.py; enable intake_picks; add client 1001, retain 1005.'
    echo 'No firewall or admin changes. Restart gate; verify READY, gatectl, UID 1001 HTTP denial reason and offline proof; rollback on failure.'
    exit 0;;
  --apply) ;;
  *) exit 2;;
esac
[[ $EUID == 0 && $# == 1 ]]
cd /
exec 9>/run/dori-gate-picks.lock
flock -n 9
[[ $(id -u oriclaw) == 1001 && $(id -u yoodori) == 1005 && $(systemctl show dori-gate -p User --value) == dori-gate ]]
systemctl is-active --quiet dori-gate
check 4a278db9410344228afcf705e2e8c608a59257def3edcd35e5fb1ed15b61e48d /opt/dori-gate/gate.py
check 1aebac59669c4d67a648c31eb01a55c871ef30cc34d3d31f478fa0e6dcc80bd0 /opt/dori-gate/gatectl.py
stage=$(mktemp -d /run/gate-picks.XXXXXXXX)
armed=0
finish() {
  rc=$?
  trap - EXIT HUP INT TERM
  if ((armed)); then
    echo 'VERIFY FAILED: rolling back.' >&2
    /bin/bash "$base/rollback.sh" --locked || echo "ROLLBACK FAILED: inspect $base." >&2
    rc=1
  fi
  rm -rf -- "$stage"
  exit "$rc"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
# Root never executes or hashes twice-opened lane-owned code. Read once AS the lane, verify the private copies.
as_lane=(setpriv --reuid=oriclaw --regid="$(id -g oriclaw)" --init-groups --no-new-privs)
stage_file() {
  "${as_lane[@]}" /usr/bin/cat -- "$1" >"$stage/$2"
  check "$3" "$stage/$2"
}
stage_file "$src/gate.py" gate.py "$gate_sha"
stage_file "$src/test_gate.py" test_gate.py "$test_sha"
stage_file "$qa/root-gate-rollback.sh" rollback.sh "$undo_sha"
cfg=/etc/dori-gate/config.json
[[ ! -L $cfg && $(stat -c %u "$cfg") == 0 ]]
cp --preserve=all "$cfg" "$stage/config.json"
/usr/bin/python3 -I - "$stage/config.json" "$stage/status" <<'PY'
import json, os, pathlib, sys
from pwd import getpwnam, getpwuid
p, status = map(pathlib.Path, sys.argv[1:])
c = json.loads(p.read_bytes())
proof = c["owner_proof"]
def require(ok):
    if not ok:
        raise SystemExit("Unsafe or unexpected gate configuration; no live change.")
require(isinstance(c["clients"], list) and all(type(u) is int for u in c["clients"]) and 1005 in c["clients"])
require(c["listen"]["google"] == 3129 and c["listen"]["discord"] == 3130 and c["admins"])
require(proof.get("card_answers", True) is not False and proof.get("card_answer_words", [1]))
require(c.get("discord_api_base", "https://discord.com/api/v10") == "https://discord.com/api/v10")
require(proof.get("gateway_url", "wss://gateway.discord.gg/?v=10&encoding=json")
        == "wss://gateway.discord.gg/?v=10&encoding=json")
state = pathlib.Path(c["state"])
require(state.is_absolute() and state.is_dir())
token = pathlib.Path(proof["token_file"])
require(token.is_absolute() and token.is_file())
protected = [state, state/"card-receipts.jsonl", token, pathlib.Path("/etc/dori-gate/config.json"),
             pathlib.Path("/opt/dori-gate/gate.py"), pathlib.Path("/opt/dori-gate/gatectl.py")]
# Check effective access (including ACLs and replaceable parents), not just mode bits.
pid = os.fork()
if not pid:
    account = getpwnam("oriclaw")
    os.initgroups(account.pw_name, account.pw_gid)
    os.setgid(account.pw_gid); os.setuid(account.pw_uid)
    os._exit(int(any(os.access(x, os.W_OK) for f in protected for x in (f, *f.parents))))
require(os.waitpid(pid, 0)[1] == 0)
require(all(not x.is_symlink() for f in protected for x in (f, *f.parents)))
custodians = {0, getpwnam("dori-gate").pw_uid}
require(all(x.stat().st_uid in custodians for f in protected for x in (f, *f.parents) if x.exists()))
proof["intake_picks"] = True
if 1001 not in c["clients"]:
    c["clients"].append(1001)
p.write_text(json.dumps(c, indent=2, ensure_ascii=False) + "\n")
admin = 0 if 0 in c["admins"] else c["admins"][0]
status.write_text(f'{int(admin)} {getpwuid(admin).pw_gid} {int(c["listen"]["google"])}\n')
PY
read -r admin gid port <"$stage/status"
# Never put configuration or secrets in the publicly traversable fixture directory.
mkdir -m 700 "$base" # existing backup is never overwritten
mkdir "$base/etc" "$base/opt" "$base/new"
cp -a /etc/dori-gate "$base/etc/"
cp -a /opt/dori-gate "$base/opt/"
install -m 700 "$stage/rollback.sh" "$base/rollback.sh"
cp -a "$stage/config.json" "$base/new/config.json"
install -m 644 "$stage/gate.py" "$base/new/gate.py"
cmp -s "$cfg" "$base$cfg"
touch "$base/ready"
armed=1
for file in /opt/dori-gate/gate.py "$cfg"; do
  tmp=$(mktemp "${file%/*}/.gate-apply.XXXXXXXX")
  cp --preserve=all "$base/new/${file##*/}" "$tmp"
  mv -Tf "$tmp" "$file"
done
systemctl restart dori-gate
invocation=$(systemctl show -p InvocationID --value dori-gate)
[[ $invocation =~ ^[a-f0-9]{32}$ ]]
ready=0
for ((i=0; i<30; i++)); do
  if journalctl -q -o cat "_SYSTEMD_INVOCATION_ID=$invocation" MESSAGE=GATE_GATEWAY_READY | grep -Fx GATE_GATEWAY_READY >/dev/null; then ready=1; break; fi
  sleep 1
done
[[ $ready == 1 ]]
setpriv --reuid="$admin" --regid="$gid" --clear-groups /usr/bin/python3 -I /opt/dori-gate/gatectl.py --port "$port" status >/dev/null 2>&1
# A real non-admin route, not /_gate/changes (which admins may read without being clients).
# This nonexistent Google host is denied locally before the gate opens an upstream connection.
"${as_lane[@]}" /usr/bin/curl -q --noproxy '*' --silent --show-error --max-time 5 \
  --write-out '\n%{http_code}' "http://127.0.0.1:$port/invalid.invalid/client-probe" |
  /usr/bin/python3 -I -c 'import json, sys; body, status = sys.stdin.read().rsplit("\n", 1)
sys.exit(0 if status == "403" and json.loads(body) == {"error": "google-host-denied"} else 1)'
mkdir "$stage/fixture"
install -m 644 /opt/dori-gate/gate.py "$stage/fixture/gate.py"
install -m 644 "$stage/test_gate.py" "$stage/fixture/test_gate.py"
rm "$stage/config.json" "$stage/status"
chmod 711 "$stage" "$stage/fixture"
unshare --net /bin/bash -ec '
  ip link set lo up
  exec setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups --no-new-privs \
    /usr/bin/python3 -IB "$1/test_gate.py" GateTests.test_intake_pick_basis \
      GateTests.test_the_gateway_session_identifies_and_records_each_tap GateTests.test_calendar_insert_from_legacy_owner_card_receipt
' fixture "$stage/fixture" >/dev/null 2>&1
systemctl is-active --quiet dori-gate
[[ $(systemctl show -p InvocationID --value dori-gate) == "$invocation" ]]
armed=0
echo "VERIFIED: gateway ready, gatectl OK, UID 1001 reached host policy, isolated forged file denied and observed pick accepted. Backup: $base"
