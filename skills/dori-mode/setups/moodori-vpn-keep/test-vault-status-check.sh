#!/bin/bash
# Protocol tests. Only --verify consumes fixture bytes; nothing invokes SSH.
set -eu
cd -- "$(dirname -- "$0")"
start=2026-12-09T01:00:00.0000000Z
end=2026-12-09T01:00:02Z
fresh=2026-12-09T01:00:00.0000001Z
up="STATUS tunnel=UP last=COMPLETED last_utc=$fresh secuway=1 port443=open"
probe() {
    local rc=0 result
    result=$(printf '%b' "$3" | /usr/bin/python3 -I vault_status_check.py --verify "$2" "$start" "$end") || rc=$?
    [[ "$rc:$result" = "$1" ]] || { printf 'FAIL expected %s, got %s:%s\n' "$1" "$rc" "$result"; exit 1; }
    printf '%s\n' "PASS $1"
}
probe 0:VERIFIED_UP 0 "$up\r\n"
probe 1:EXISTING_UP_NO_LOGIN 0 "${up/$fresh/$start}\n"
probe 1:DOWN 1 "STATUS tunnel=DOWN last=SIGTERM last_utc=$fresh secuway=1 port443=open\n"
probe 1:NOLOG 1 'STATUS tunnel=NOLOG last=NONE last_utc=- secuway=0 port443=closed\n'
probe 2:STATUS_ERROR 1 "$up\n"
probe 2:STATUS_ERROR 255 "$up\n"
probe 2:STATUS_ERROR 0 "${up/open/closed}\n"
probe 2:STATUS_ERROR 0 "${up/secuway=1/secuway=0}\n"
probe 2:STATUS_ERROR 0 "${up/01:00:00/01:00:03}\n"
probe 2:STATUS_ERROR 0 "${up/12-09/02-31}\n"
probe 2:STATUS_ERROR 0 "$up\n\n"
probe 2:STATUS_ERROR 0 "$up\x00\n"
probe 2:STATUS_ERROR 0 "RELOGIN OK\n$up\n"
probe 2:STATUS_ERROR 0 "$up\n$(printf '%0513d' 0)"
