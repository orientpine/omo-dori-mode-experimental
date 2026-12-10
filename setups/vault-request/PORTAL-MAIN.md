# Vault portal main and board reads (`portal.main`)

| request | args | answer |
|---|---|---|
| `portal.main` | board, page 1-200 | `{main, title, page, rows: [{title, author, date, attach, id}]}` |
| `portal.main.find` | board, text 1-60 | title matches over pages 1-10, each with its `page` |
| `portal.main.post` | board, page, id | `{main, title, body, truncated, attachments: [{name, size}]}` |
| `portal.main.attach` | board, page, id, n | `{file, bytes, sha256}`; the file in `/var/lib/dori-portal-out/portal-main` |

Links only (see `portal-main.ts`): no typing, form fill, submit, post, comment or like. Failures are categories only
(`keeper_busy|vpn_unavailable|owner_auth_required|not_found|refused|too_large|out_full|unavailable`). No owner message
(the lead's spec of 2026-12-10). Board list: `/etc/dori-vault/portal-main.json` (`root:dori-vault 0640`), shipped as
`portal-main-defaults.json` with KIMM:ON. Out folder `dori-vault:oriclaw 2750`, files `0640`, 200 files of 64 MiB at most.

Install: `root-vault-portal-main.py --install` from a fresh `/root` 0700 stage holding the files of `portal-main.sha256`,
with MIS v2.1 installed; one `이대로? [Y/n]`. Rollback: remove the four requests and `portal-main.ts`; delete the board
list and `/var/lib/dori-portal-out` to stop entirely. Not verified live: menu text, header labels, the hand-off's
`window.open` address and `AttView.jsp`'s answer; a mismatch fails closed and is fixed in the board list.
