# Organization migration (`npm run org:migrate`, `npm run org:restore`)

A new database simulates **Northstar Technologies** by default (before the rebrand a different fictional organization was the default, and databases created before the rebrand
keep it until migrated). The product's name,
Enterprise IT Simulator, never depends on it. The organization's
identity is no longer hard-coded: it lives in one database row (`OrganizationSettings`) and
everything that names the organization reads it. These two terminal commands rename it in
place, keeping all people, devices, tickets, history and passwords. There is intentionally
**no web UI** for this.

## What the organization identity is

| Setting | Default | Used for |
| --- | --- | --- |
| Name | Northstar Technologies | Sign-in page, registry `RegisteredOrganization`, KB text |
| Short name | Northstar | Headquarters, registry key, software publisher (not the product name) |
| Email domain | corp.northstar.test | Mail addresses, Entra UPNs (`user@domain`) |
| AD domain | corp.northstar.test | DNs (`DC=corp,DC=northstar,DC=test`), OU paths, DNS suffix, FQDNs, certificates |
| Hostname prefix | NST | `NST-LT0148`, `NST-DC01`, `NST-ADMIN01`, `NST-AST-00012`, Wi-Fi `NST-Corp` |
| Service Desk name | Northstar IT Service Desk | Portal, ticket timeline actor |
| Portal name | Northstar IT Self-Service | Portal title (follows the short name unless customised) |

The examples below rename a pre-rebrand identity (hostname prefix shown as `OLD`, as in a database created before the
rebrand) to a Northstar one; any identity works the same way. A newly seeded `prisma/dev.db` is already Northstar.

Code reads it with `org()` and the builders in `src/lib/org.ts` (`emailFor`, `upnFor`,
`distinguishedName`, `ouPath`, `srv("DC01")`, `fqdn`, `headquarters`, …). Scenario text uses
tokens (`{org:adDomain}`, `{org:prefix}`, `{srv:FS01}`). The server loads the row at startup
and on every heartbeat; pages render it on every request. New employees, computers, asset
tags, tickets, Knowledge Base procedures and command output all follow it.

## Renaming

```bash
npm run org:migrate -- --dry-run     # preview only; changes nothing (not even a backup)
npm run org:migrate                  # preview, confirm, back up, apply
```

You're asked for: organization name, short name, email domain, AD domain, computer hostname
prefix, Service Desk name (optional). Press Enter to keep the current value. Answers are
validated as you go:

- Domains: lower case, at least two labels, letters/digits/hyphens, no leading/trailing
  hyphen, ≤ 63 per label, ≤ 253 total, alphabetic last label.
- Hostname prefix: 1–6 upper-case letters/digits starting with a letter (lower case is
  upper-cased, a trailing hyphen dropped), because the longest generated name
  (`<prefix>-VPN-GW01`) must fit the 15-character NetBIOS limit.
- Short name: up to 16 letters/digits (`&` allowed), starting with a letter, no spaces (it
  appears in registry keys and app names).
- Names: required, no control characters or `< >`; organization ≤ 80, Service Desk ≤ 60.

### The preview

Current vs new value for every setting, then counts: employee identities, email addresses,
Entra UPNs, directory records (distinguished names, OUs), computer hostnames, server names,
device references (shares, GPOs, reservations, open-ticket metadata, registry), certificates,
group descriptions, locations, local admin accounts, software, Knowledge Base articles, and
open tickets that will get a note. Then **conflicts** (the migration refuses to run while there
are any) and what **can't be migrated automatically**.

Conflicts detected before anything changes: a new computer or server name already taken
(by another device, server or live onboarding reservation), a resulting name over 15
characters, two people ending up with the same email/UPN, an OU path collision, and invalid
values.

### Applying

After the preview you type the new short name to confirm (anything else cancels). Then:

1. **Concurrent writes are blocked.** The command refuses while any other process has the
   database (or its journal) open — stop the simulator first. It asks `lsof` on macOS/Linux and
   the Windows Restart Manager (through the built-in Windows PowerShell) on Windows. If it can't
   find out (no `lsof`, PowerShell unavailable or blocked), it refuses too and changes nothing:
   it never closes another program or proceeds on a guess. Inside the transaction the
   first statement is a write, so SQLite holds the write lock for the whole migration.
2. **Backup.** `VACUUM INTO` makes a consistent snapshot in `~/mrta-db-backups` (or
   `MRTA_BACKUP_DIR`, or `--backup-dir <dir>`).
3. **Backup verified.** The copy is opened, `PRAGMA integrity_check` must be `ok`, record
   counts must equal the source, its SHA-256 is computed and a `.json` manifest written next
   to it. If any of that fails, nothing is changed.
4. **Location recorded** in the manifest, printed, and stored on the `OrganizationMigration` row.
5. **Plan re-validated** inside the transaction (so nothing changed between preview and apply).
6. **Applied in one database transaction.** Unique columns (hostnames, emails, server names,
   OU paths) are moved through temporary values so renames can't collide mid-way.
7. **Verified before commit:** record counts unchanged; ids, password hashes, roles, device
   ownership, asset links, licenses, group memberships, tickets, incidents, repairs and
   sessions identical (fingerprinted); every earlier audit event and ticket comment
   byte-identical; no old structured identifiers left; hostnames unique and ≤ 15 characters;
   `PRAGMA foreign_key_check` and `integrity_check` clean; settings stored.
8. **Committed** only if every check passes. Any failure rolls the whole transaction back —
   the database is exactly as before, and the backup is kept.

Afterwards a staged follow-up runs (Knowledge Base procedures, reference data and
infrastructure rows re-ensured under the new identity). It is idempotent and also runs on
every server start, so if it fails the next start finishes it.

**What SQLite protects and what it doesn't:** the transaction protects database changes only.
The migration doesn't change any files — the identity is stored only in the database — so
there's no filesystem step to roll back. The backup is the recovery point for everything.

### What is renamed vs kept

Renamed (current state): employee mail/UPN/DN, OU paths, computer and server names
(numbers kept: `OLD-LT0148` → `NST-LT0148`), Intune/AD device rows (one model), DNS/FQDNs,
file-share servers and UNC paths, GPO settings, certificates, group descriptions, locations,
local admin account names, registry values and the organization's registry key, software
catalog/installed apps, Knowledge Base procedures, open tickets' scenario metadata.

Kept as written (history): audit events, ticket descriptions and comments, closed/archived
tickets, event logs, sign-in logs, session summaries. They still reference the same people
and computers **by id**, so they link to the current names; the old names stay readable
because the settings keep earlier identities (`formerJson`). Each open ticket whose text names
a renamed computer or server gets an internal note: "OLD-LT0012 is now NST-LT0012".

Kept on purpose:
- **Asset tags** (`OLD-AST-00012`) are printed labels; they don't change. New tags use the
  new prefix and continue the same number sequence across all prefixes.
- **Passwords** — only hashes are stored and they're untouched; everyone signs in with the
  same username and password. Existing sign-in sessions stay valid.
- **Internal identifiers** (environment variable names, cookie and event names, local
  storage keys, the package name, the default backup directory) are not part of the simulated
  organization and keep their names.

Reported as "not migrated automatically": computers not named with the old prefix (e.g.
`PRINTSRV01`), addresses outside the organization's mail domain, Knowledge Base titles,
Knowledge Base articles an administrator edited (kept as written).

### Restart

The command must run with the simulator stopped. Start it again afterwards (`npm run dev`,
or `npm run build && npm run start`): it loads the organization at startup, so no caches
survive. Reload any open browser tabs. The setting persists in the database across restarts.
A rebuild isn't required. `npm run db:seed` keeps the stored identity (it never wipes
`OrganizationSettings`) and seeds under it.

Running it again (a second migration, or back to the earlier identity) works the same way; numbering is
preserved and earlier identities are remembered.

## Restoring

```bash
npm run org:restore                  # choose a backup, review, type RESTORE
npm run org:restore -- --list        # just list verified backups
npm run org:restore -- --backup-dir <dir>
```

1. Lists backups that have a manifest (newest first) with their organization and counts.
2. Re-verifies the chosen backup: SHA-256 must match the manifest; `integrity_check` ok.
3. Shows what will be overwritten: the current database's organization and counts vs the
   backup's. Warns if the backup predates schema migrations (then run
   `npx prisma migrate deploy` after restoring).
4. Requires typing `RESTORE`; refuses while another process has the database open, or when
   that can't be checked (same check as above).
5. Takes a verified safety backup of the current database (so the restore can be undone).
6. Copies the backup next to the database, checks the copy's checksum, renames it over the
   database atomically, removes any stale journal, and verifies the result matches the
   manifest.

A restore replaces the whole database: anything done after that backup is replaced too
(it's still in the safety backup).

### Manual recovery

If a command is interrupted (power loss, kill -9): SQLite's rollback journal undoes an
uncommitted migration the next time the database is opened, so it's either fully applied or
not at all. To return to a backup by hand: stop the simulator, then
`cp ~/mrta-db-backups/<file>.db prisma/dev.db && rm -f prisma/dev.db-journal`, and check it
with `sqlite3 prisma/dev.db "PRAGMA integrity_check"` and `shasum -a 256` against the
manifest's `sha256`.

## Tests

`tests/zzz-org-migration.test.ts` (part of `npm test`, on the throwaway test database; CLI
tests on further isolated copies). It covers: defaults; validation; the identifier rules
(asset tags and env names untouched, subdomains, mail vs AD domain); dry-run byte-identical;
conflicts refused before any change; injected failure fully rolled back; pre-rebrand identity → Northstar
(names, mail, AD, Entra links, hostnames without duplicates, Intune/asset links, Remote
Desktop and `Connect-Computer` to the renamed computer, command output, registry,
passwords/sign-in for staff and portal users, admin role, existing tickets, the rename note,
hints, new tickets, new employees, new computer names and asset tags, licenses, audit
history, infrastructure/KB/software follow-up); a second migration; backup verification,
tamper detection, restore and the restore CLI; the CLI's open-database refusal, wrong
confirmation, and a full apply; the round trip back to the pre-rebrand identity.

`SMOKE_SOURCE_DB=<migrated copy> SMOKE_HOST_PREFIX=<prefix> npm run test:browser` runs the
browser smoke test against a migrated copy.
