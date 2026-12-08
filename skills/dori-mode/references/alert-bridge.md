# Read-only alert bridge

The lead Dori can opt in to collecting alerts from other OS accounts on the
same host. It runs with `dori freshness` (including the existing `--loop`).
`bridges: []` is the default: no reads and no bridge state on disk.

Configure only the receiving lead. Example for a host with a `node-dori-do`
account wrapper:

```json
{
  "bridgeCommandPrefix": ["node-dori-do", "{account}"],
  "bridges": [
    {
      "name": "vault-mail",
      "account": "vaultmail",
      "stateDir": "/home/vaultmail/.dori/state",
      "files": ["lead-inbox.json", "reports.jsonl", "lanes/example-lane/reports.jsonl"]
    }
  ]
}
```

The default prefix is `["sudo", "-n", "-u", "{account}"]`. The bridge
substitutes the account as a separate argument and runs `tail -c +<byte> --
<absolute file>` without a shell. Use trusted source accounts and a trusted
prefix. Scope the OS permission to these reads where possible; the bridge
doesn't grant permissions or read account configs. `stateDir` is the source's
absolute, normalized path, not a `~` expansion. List only the files that exist
or are expected on each source. Lane journals must be listed explicitly; they
are not discovered automatically.

Both file formats are newline-delimited JSON, even `lead-inbox.json`.
Rows need a `kind`, an opaque `id` or `ref`, and an ISO time (`ts`, `at`, or
`time`). Native lane reports without an explicit ID use `key@time:kind`;
activity rows are ignored. The receiving `<stateDir>/lead-inbox.json` gets:

```json
{"source":"vault-mail","kind":"mail","ref":"mail-123","ts":"2026-01-01T12:00:00.000Z"}
```

`ref` is deliberately not `id`: a bridged dashboard order is informational,
not an owner order the backlog can execute. Bodies, subjects, and other
payload fields are not written to the lead inbox or log. The bridge only reads
the source files; the receiving lead's inbox is the only alert destination.

The first tick takes all complete rows already in the selected files. Each
subsequent tick tails from a byte cursor, rereading the last complete line to
detect replacement or truncation and leaving unfinished lines for the next
tick. Keep `<stateDir>/alert-bridge.json` on the receiving lead across
restarts: it holds cursors per file and delivered references deduplicated
across files by `(source name, ref)`. Keep source names stable. Removing the
checkpoint loses cursor and deduplication history beyond the current lead
inbox. Read failures and recovery are logged once per transition in the
freshness process; failed reads leave the cursor in place.
