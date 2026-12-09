# Vault MIS status (phase 1)

One read request: `portal.mis.status <32-lowercase-hex query reference> <channel/message>`.
Use the usual `sudo -n -u dori-vault -- /usr/local/bin/vault-request` entry point.
The reference selects **one immutable, root-reviewed private query**; neither a company
document identifier nor filters are taken from the command line. The two-argument ABI
bundles the proposed box/window or individual-document selector into that reference.
No lookup yields a body, including if the request text asks for one. No IRIS, login
refresh, submit, or draft operation is registered.

The vault fetches the original unedited human Discord message, checks owner, guild,
allowed channel, exact per-query instruction and 15-minute freshness. Use unique
instructions describing the actual document or count window. Never change a query's
meaning in place. A sealed-config digest binds verification and reading to the same
policy bytes. No reaction, bot relay or card is accepted by this read adapter.
Each verified message ID is consumed once in the vault checker's existing locked,
fsynced replay ledger **before** the read proceeds. A busy keeper, DOWN link or
unavailable view after that point requires a fresh owner message; never reset the ledger.

## Site preparation (private, not part of the release)

Provision `/etc/dori-vault/mis-status.json` as root:dori-vault 0640. It contains
no password or key but names the private site, approved dedicated list target and
query scopes. Only root can modify it. Without this policy the installed request
refuses. Do **not** put site data, personal identifiers or real fixtures in the fork.

Policy keys: `guild` (owner guild ID), `url` (exact HTTPS list page), `target`
(dedicated page target ID; rebind privately after Edge restarts), `dataset`, `stamp`,
`total` (arrays of property names starting at the Nexacro application), `ownerColumn`,
`ownerValue`, `idColumn`, `stateColumn`, `dateColumn`, `mapping` (site state string
to draft/pending/in_progress/completed/returned/withdrawn), `queries` (map keyed
by random references). For `kind:"document"`, set `key` to the exact request ID
and `owner_text` to the expected owner instruction. For `kind:"count"`, use `status`
and inclusive `from`/`to` ISO business dates instead of `key`. Counts apply to the
configured list only; describe its scope and dates in `owner_text`.

Bind only to a **complete, unfiltered owner list for the approved scope**.
`total` must be the independent server-reported total for that scope, not the
rendered page length; `stamp` must be the authoritative last successful refresh
(ISO timestamp with zone), not a clock or file mtime. The request reads an
already-open dedicated target, never the owner's active page by default.
The site must **auto-refresh** the dedicated list often enough (less than 60s,
with margin for collection and clock drift); the reader never refreshes it.
It accepts a page timestamp at most 5s ahead of the vault clock and rejects
snapshots older than 60s, wrong target/URL, unknown states,
incomplete lists, duplicate/missing document matches and dates outside the schema.
No navigation, hidden form activation, refresh button, page mutation or login.
If the installed site cannot supply these metadata, keep the query unavailable;
the fake feed is **not** evidence the real site implements this binding.

Returns only `{status,date}` (status and row business date) or `{count,date}`
(observation date UTC), never a row, person, document ID, owner message, helper
error text or browser session. Fixed failure codes return nonzero. After installation
the first operator check should select the owner's specified external-activity
application in private; do not paste the real ID/result into the PR.

## Owner root transaction (new fragment, no automatic restart)

1. Parent verifies the reviewed commit and stages **private copies** of
   `root-vault-mis-status-v1.py`, `mis-request.json`, `mis-owner-read` from this
   folder and `keep.ts`, `vault-edge.ts`, `mis-status.ts` from
   `skills/dori-mode/setups/moodori-vpn-keep` in a fresh root:root 0700 direct
   child of `/root`. Check each staged SHA-256 against the reviewed release
   before executing anything; never run from the shared checkout.
   The installer independently checks the bytes of all five payloads against
   embedded SHA-256 pins before creating a backup or publishing any file.
2. Requires #605 keeper contents, the pinned card verifier, Linux systemd,
   `/usr/bin/flock`, existing vault UID 994/home 0700 and Bun with Unix HTTP/WS
   support. Verify pinned keeper ExecStart/tree, SSH configuration (no additional
   forwarding), private state directory, and no broader sudo rule or alternate
   owner-PC tunnel. The parent drains the old keeper using its approved maintenance
   procedure and **stops** the unit; do not kill a mid-submit round or clear a
   STOP marker. This fragment refuses a running unit or residual local TCP listener.
   `apply()` requires `/var/lib/dori-vault/state/vpn-keep` to exist, be owned by
   the vault UID and have mode 0700; it does not repair ownership or permissions.
3. In the private stage run `/usr/bin/python3 -I ./root-vault-mis-status-v1.py --install`.
   The fragment updates the keeper and adds only the new helper/definition,
   preserving existing names. It neither provisions credentials nor starts
   the keeper nor contacts any external service. Parent resumes it after its other
   checks. No new Windows scheduled task. The private keeper and read request use
   the same flock and Unix SSH forward inside the 0700 hierarchy (no host TCP
   CDP listener). Keeper STOP/backoff/round state survives across ticks.
   A held lock defers the tick. An unusable lock emits `VPN_KEEP_LOCK_UNAVAILABLE`,
   shuts down the tunnel and exits nonzero; do not resume without restoring the
   private directory/lock. No unlocked fallback. Only a verified healthy tick
   within the keep schedule publishes readiness; reads recheck the schedule.
4. Rollback under the same drained/stopped precondition: remove the single new
   allowlist entry first; compare the installed payloads with the staged hashes;
   restore `keep.ts` from private `before-mis-status/keep.ts` and remove only
   this release's three new helpers. Preserve unrelated config changes and all
   pause/approval state. Do not restart a shared-TCP keeper without reviewing
   the old exposure boundary. Never undo or restart someone else's transaction.
