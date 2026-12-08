# Vault requests

The lead calls one operation as a non-root vault account:

```sh
sudo -n -u vault-portal -- /usr/local/bin/vault-request portal.fetch 'https://portal.example.invalid/status'
sudo -n -u vault-portal -- /usr/local/bin/vault-request portal.publish report-1 --card '<proof>'
```

The wrapper selects `/etc/dori-vault/<vault-account>.json` using its effective
UID, never an account or config path provided by the caller. `requests` maps
names to `read` or `write-outside` operations. Each has an absolute executable
and fixed argv. `{0}`, `{1}`, etc. are whole-argument slots; each requires its
own positional `args` entry with a regex (full match, even without `^`/`$`)
and a maximum character length. Empty, nonprintable and option-like arguments
are refused even if they match the regex. There is no shell expansion.

For `write-outside`, the last two CLI words must be `--card <proof>`. The
configured absolute `card_checker` command gets one JSON object on stdin with
`account`, `caller_uid`, `name`, validated `args`, and `proof`. Only exit 0
authorizes execution. Its output is always discarded and its time is limited
to 10 seconds. The checker must validate approval for exactly that account,
caller and operation, including arguments, expiration and replay policy. The
wrapper does not implement an approval service. Use a proof reference safe
for command-line visibility and sudo logging, not a reusable credential.

The wrapper captures combined stdout/stderr (at most 1 MiB and 30 seconds)
and filters it before writing to stdout. `redact_from` lists absolute paths
to regular, non-symlink env files. Use one `KEY=value` per line (optional
`export`, whole-line comments, and literal single/double quotes supported;
no variable expansion, escapes, inline comments, or multiline values).
Values are matched as literal bytes, along with common bearer, GitHub, Slack,
API-key and JWT shapes. Files must be readable and valid before a request can
run; drain running requests before rotating them. Direct operands referring
to a listed secret (including path aliases, `@path`, `file://` and `key=path`
forms) are refused.

Refusals print a single reason on stderr and exit 2: `unknown`, `argument`,
`config`, `secret`, `card`, `execution`, or `audit`. Otherwise the wrapper
returns the helper's exit status. It appends one JSON line per call to
`/var/log/dori-vault/<vault-account>/requests.jsonl` with UTC time, caller UID
(sudo's `SUDO_UID`, or the vault UID for direct calls), allow-listed name
(`-` if not resolved), and exit status. It never logs arguments or proof.
Failure to open a private audit file prevents execution. An append failure
suppresses the response but cannot undo a side effect already made by a helper.
On SIGINT, SIGTERM or SIGHUP the wrapper stops the active helper or checker
group, records `outcome: "interrupted"`, and exits with `128 + signal`.
A checker timeout stops its process group and refuses the request.

## Installation notes (for the host administrator)

- Provision a dedicated vault account. Keep credential directories and files
  accessible only to that account and root (e.g. modes `0700` and `0600`).
- Install `vault-request` at `/usr/local/bin/vault-request` as `root:root`
  mode `0755`. Provision `/etc/dori-vault` as `root:root` mode `0755` and the
  account JSON as `root:root` mode `0644`. Configure only audited helpers and
  checkers kept in root-controlled paths. The example uses placeholders;
  those helpers are not shipped by this setup.
- Create `/var/log/dori-vault` and its `<vault-account>` subdirectory as
  `root:root` mode `0755`. Pre-create `requests.jsonl` owned by the vault account
  with mode `0600`. Use the same ownership and mode when rotating it.
- Validate the sudoers drop-in with `visudo`. Substitute the two account names
  in this single-rule template. Remove any broader sudo rules that give
  the lead access to the vault UID or root; adding this rule alone does not
  narrow an existing `NOPASSWD: ALL`.

```sudoers
<lead-account> ALL=(<vault-account>) NOPASSWD: NOSETENV: /usr/local/bin/vault-request
```

**Trust boundary:** The wrapper runs reviewed operation-specific helpers; it
does not sandbox them. Do not allow general-purpose executables, interpreters,
user-controlled code/config, file readers, or pass-through HTTP clients. A
helper must enforce endpoint and redirect policy, avoid unapproved side
effects, and never return secrets, including transformed or fragmented
credentials. The wrapper's output filter and direct-path check are backstops,
not substitutes for that review.

## Tests

```sh
cd setups/vault-request
python3 -B -m unittest -v test_vault_request
```

The tests use synthetic keys, isolated directories and local helpers; no
sudo, installation, or real credentials are needed.
