# Changelog

Significant milestones only — not every commit. Each entry says what became real, how
it was verified, and what tests/build state it left behind. See `CHECKLIST.md` for the
always-current, exhaustive status; this file is the chronological narrative.

## v1.0.4: Branding cleanup (2026-12-14)

A documentation and test-fixture patch release. No application behavior, dependencies, database schema, Docker or
deployment configuration changed. Internal identifiers (environment variable names, the Java package, database, role
and Compose project names, cookie and storage keys) and the aliases that let databases created before the rebrand
keep working are unchanged.

- **README.** Setup and testing instructions now describe the required `.env` settings by their placeholders in
  `.env.example` instead of listing internal variable names; the legacy backend is selected with the `*:legacy` npm
  scripts; the paragraph about the original internal naming is removed.
- **Public documentation** (`CHANGELOG.md`, `CHECKLIST.md`, `ORG-MIGRATION.md`, `docs/REBRAND.md`,
  `docs/migration/PROGRESS.md`): references to the former default organization, its product name and its
  industry-specific wording are replaced with neutral terms; examples use the current `NST-` prefix or a placeholder.
- **Test fixtures and scripts:** the pre-rebrand organization identity and test organizations use neutral fictional
  names; fixture office locations use the current headquarters site name. Tests that check the compatibility aliases
  still use the former names on purpose.
- Verified: `npm test` 346/346, lint (0 errors), type check, both frontend builds.

## v1.0.3: Network outage fixes (2026-12-11)

A bug-fix patch release. No new features, dependencies, database schema, Docker or deployment configuration changed.
Network fault injection, monitoring alerts, major-incident correlation and ticket auto-resolution behave as before.

- **Restore all credits whoever clicked it.** Network Administration's Restore all recorded only one summary audit
  entry, not tied to any resource, so a ticket it fixed (for example one raised from a monitoring alert) was
  resolved with "no corrective action was recorded" and credited to no one. A single Restore was already credited.
  Each resource Restore all brings back online now also gets the same audit entry a single Restore writes, in both
  backends (legacy and Spring Boot); the summary entry is unchanged. A resource that stays down (its own service is
  really stopped) gets no such entry, so its tickets stay open and uncredited.
- **Network inventory load errors are shown.** If the Network Administration inventory fails to load, the panel says
  so, with the reason and a Try again button, instead of silently keeping a list that may be out of date. A
  successful load clears the message.
- **Simulated outages explained.** Network Administration now notes that simulated outages generate monitoring alerts,
  not automatic tickets, and that a ticket can be created from an alert in Network Monitoring.
- New regression tests: `tests/network-restore-attribution.test.ts` and Spring `NetworkRestoreAttributionIT`
  (Restore all crediting the administrator only for resources back online, a single Restore still credited, and no
  entries for resources that stay down).
- Verified: ESLint, TypeScript, both production builds, the catalog check, the full legacy suite (346 tests,
  repeated runs) and the Spring backend suite (149 tests, Testcontainers).
- `package.json` and `package-lock.json`: version 1.0.3.

## v1.0.2: Stability and bug fixes (2026-12-10)

A bug-fix patch release. No new features, dependencies, database schema, Docker or deployment configuration changed.
Each simulator fix is made in both backends (legacy and Spring Boot), with a regression test in each.

- **Group Policy drive maps after a session reset.** Drive maps are stored as last applied. A sign-in, restart or
  `gpupdate` while a drive-mapping fault was in place (for example the Finance drive GPO unlinked) recorded the broken
  maps, and starting a new session repaired the fault but kept the stale maps: the F: drive stayed missing until the
  user refreshed policy again. Starting a session now re-applies policy for anyone whose recorded drive maps no
  longer match current policy; matching records, and users who never had policy applied, are left alone.
- **Who fixed a ticket.** The automatic resolution note and "corrective action by" read the 25 newest audited
  actions on the ticket's resources and only then left out look-only ones (Remote Desktop connects, diagnostics,
  hints). Enough looking after the fix pushed the fix itself out, so the ticket credited no one. Look-only actions are
  now excluded before the limit.
- **Hardware replacement faults on unrepairable computers.** A battery, fan, keyboard, touchpad, display, webcam,
  audio or USB-port fault could be assigned to a computer with no asset record (Admin Control Panel > Enroll Device
  creates none) or of a model the hardware catalog doesn't know, where no spare part can fit. These faults now only
  go to computers whose model has a compatible part; seeded computers are as eligible as before. The Spring backend's
  scenario catalog (`backend/src/main/resources/legacy/catalogs.json`) was regenerated, which also brought in an
  earlier catalog change that had not been exported (it did not affect behavior).
- **Test reliability.** Tests that seeded scenario choices from the clock now use fixed seeds; the Task Manager test
  picks a computer that has Microsoft 365 Apps installed (computers created by earlier tests have none, which is
  correct behavior); the File Explorer test picks its computer in a fixed order; the battery-replacement test reports
  a missing compatible part clearly.
- New regression tests: `tests/zz-gpo-snapshot-reset.test.ts`, `tests/zz-hardware-repairability.test.ts`,
  `tests/corrective-action-attribution.test.ts`; Spring `GpoSnapshotResetIT` and `RepairabilityAndAttributionIT`.
- Verified: ESLint, TypeScript, both production builds, the catalog check, the full legacy suite (343 tests, repeated
  runs) and the Spring backend suite (147 tests, Testcontainers). Not run: Windows (covered by CI) and the
  cross-backend parity harness (it needs a running compose stack).
- `package.json` and `package-lock.json`: version 1.0.2.

## v1.0.1: Documentation corrections (2026-12-10)

A documentation-only patch release. No application code, behavior, dependencies, database schema, Docker or
deployment configuration changed; internal identifiers (`MRTA_*` environment variables, the `io.mrta` Java package,
the `mrta` database, roles and Compose project) are intentionally unchanged.

- `CHECKLIST.md`: the fictional organization and domain now read Northstar Technologies / `corp.northstar.test`
  (the pre-rebrand default noted); a private working-copy path was replaced with a reference to this
  repository; the organization-migration note distinguishes newly seeded databases from ones created before the
  rebrand.
- `ORG-MIGRATION.md`: says that databases created before the rebrand keep their earlier identity until migrated, while a
  newly seeded `prisma/dev.db` is Northstar.
- `docs/REBRAND.md`: marked as a historical record of the maintainer's original working copy; the repository-history
  statement now says the public history starts from a single initial commit rather than consisting of one.
- `README.md`: links to GitHub Releases and `CHANGELOG.md`.
- `package.json` and `package-lock.json`: version 1.0.1.

## v1.0.0: First public release (2026-12-10)

The first versioned release. It collects the work recorded in the dated entries below; nothing in this entry is new
behavior beyond them. The whole IT environment is simulated: no real directory, endpoint, network or computer is
contacted or changed.

- **Cross-platform local installation.** `npm install` then `npm run setup` on Windows, macOS and Linux, needing only
  Node.js 22+ and Docker (Docker Desktop, or Docker Engine with Compose 2.20+). `npm run stop`, `npm run status` and
  `npm run reset` (typed confirmation) manage the installation; ports are configurable and busy ports are reported,
  never freed. No `.env`, Java, Maven, PostgreSQL or separate Prisma install is needed to run it.
- **Docker-based stack and database initialization.** PostgreSQL 17, the Spring Boot 4.2 backend (Java 21) and the
  Next.js 16 frontend run as their own Docker Compose project with their own volumes. Flyway creates the schema, and
  the baseline training organization (the fictional Northstar Technologies) is installed on the first run; later runs
  keep every account, environment and snapshot. A production compose file (Caddy, amd64/arm64 images) is included;
  deployment on a live cloud instance has not been validated.
- **Accounts and authentication.** Platform accounts (email and a password of 12+ characters, bcrypt), sessions
  stored in PostgreSQL that end 7 days after sign-in, account settings and deletion, and Platform Administrators.
  Registered accounts are deleted after 7 consecutive days without qualifying activity.
- **Local email and password reset.** Without a mail server, verification and password-reset mail stays in a
  development outbox that only the local computer can read (`npm run dev:outbox`); reset links work once, for one
  hour. Email verification is off locally and can be required where SMTP is configured.
- **Guest demo mode.** "Try Guest Demo" creates a temporary, restricted account with its own environment, signed
  straight into the simulator and deleted after 24 hours.
- **Simulated enterprise IT tools.** A Windows 11-style desktop; Active Directory Users and Computers with Group
  Policy; an Entra-style admin center; an Intune-style console with compliance evaluation; Remote Desktop sessions
  with per-device tools; a PowerShell/CMD terminal; network administration and monitoring; printers; file shares with
  share and NTFS permissions; a Knowledge Base; an employee self-service portal; administrator and technician staff
  logins.
- **Troubleshooting scenarios and training.** A Service Desk fed by 100+ scenarios, each applying a real simulated
  fault with a resolution check; Easy/Medium/Hard sessions with adaptive ticket arrival, hints and scored results;
  major incidents and Automated Support. The "Drive-map GPO targeted to the wrong group" scenario now picks only
  employees its fault can affect, in both backends, with a regression test (entry below).
- **Windows compatibility.** Line endings for container files fixed through `.gitattributes`; npm scripts, the
  baseline build and `npm test` run tools through Node instead of shell shims; SQLite paths and URLs work with Windows
  paths; Prisma Client is generated when `npm install` left it missing; the organization tools' open-database check
  works on Windows and refuses to proceed when it can't check.
- **Security and isolation.** One isolated environment per trainee (ownership checks, scoped queries, composite keys
  and PostgreSQL row-level security that the application's database role can't bypass); the local stack binds to
  `127.0.0.1` only and never acts on other Docker projects; the development outbox and local mail links are refused
  outside a loopback connection or in production configuration; vulnerable transitive npm dependencies updated;
  concurrency failures under load fixed in both backends.
- **Known platform-testing limitations.** The full fresh installation with Docker has been rehearsed end to end on
  macOS. On Windows, automated CI covers dependency installation, the installer scripts, the baseline build and
  `npm test`, but GitHub's Windows runners can't run Linux containers, so the Docker installation on Windows Docker
  Desktop **has not yet been validated end to end**. On Linux, CI runs the lint, builds and both test suites, but a
  fresh `npm run setup` installation has not been rehearsed end to end. See `README.md`, "Known limitations".

## 2026-12-10: "Drive-map GPO targeted to the wrong group" picks only people it can affect

- The scenario retargets a department's drive item to the share's Read group. Its picker didn't exclude employees
  who are also in that Read group (directly or through nesting), for example Read access approved before they
  joined the team. They keep the drive, so the engine rejected the fault, and the scenario failed instead of
  choosing someone else. A rerun on the same database picked the same person. This was seen intermittently in CI
  (Windows and macOS), because earlier suites seed some of their random choices from the clock.
- Fixed in both backends: the picker leaves those employees out before it shuffles (`notInReadGroup` in
  `scenarios/shares.ts`, `NOT_IN_READ_GROUP` in `ShareScenarios.java`). The other drive-map scenarios are unchanged.
- Regression test in `tests/zz-operations.test.ts`. Each team in turn is left as the only one without the extra
  Read membership; the fault must never be rejected, and every ticket must come from that team with a real fault.
  It fails without the fix.

## 2026-12-10: Cross-platform test runner and organization tools (Windows)

- **`npm test` runs on Windows, macOS and Linux.** `scripts/run-tests.mjs` starts prisma and tsx as
  `node <entry point>` (`scripts/lib/node-cli.mjs`) instead of `node_modules/.bin` shims, which on Windows are `.cmd`
  files Node can't start without a shell. The test database URL uses forward slashes. Order, arguments, output and
  exit codes are unchanged. The baseline build uses the same helper.
- Tests no longer start `npx`, `.bin/tsx`, `sqlite3` or `tail`: tools run through Node, a backup is tampered with
  through Prisma, and a Node process holds a file open.
- **SQLite URLs** come from one helper (`scripts/lib/sqlite-url.mjs`), also in `databaseBackupService`: `file:C:/…`
  on Windows. `sqlitePathFromUrl` returns the platform's own path form.
- **`org:migrate` / `org:restore` no longer skip their safety check on Windows.** Before, `lsof` was missing there,
  so the check found "nobody" and the command went ahead. `checkDatabaseHolders()` asks the Windows Restart Manager
  (via the system's Windows PowerShell 5.1) on Windows and `lsof` elsewhere. Whenever it can't get an answer (no
  `lsof`, PowerShell missing, blocked or failing, unexpected output, timeout) it reports why, and both commands
  refuse with "Couldn't check whether another program has the database open … Nothing was changed". They never
  close programs or touch data to get past it. On macOS/Linux with `lsof` nothing changes. Without `lsof` they now
  refuse instead of proceeding.
- **Prisma Client is generated when missing.** A clean `npm install` can leave only `@prisma/client`'s placeholder:
  its postinstall ignores a failed `prisma generate` (Windows CI). The seed then failed with "@prisma/client did not
  initialize yet". The baseline build (and so `npm run setup`) and `npm test` now check
  `node_modules/.prisma/client` first (`scripts/lib/prisma-client.mjs`: missing, placeholder, or generated from
  another schema) and generate it with the same Node-run helper. A current client is left alone. CI starts the Windows
  and macOS installer check from the placeholder state (`--simulate-ungenerated-client`), with no separate generate
  step.
- CI: the Windows installer job also runs `npm test` (no Docker), including the real Restart Manager check.
  New tests: `tests/node-cli.test.ts` and `tests/database-safety.test.ts` (Windows and Unix paths, every failure
  case of both checks, a real holder process), plus an end-to-end refusal when the check can't run.

## 2026-12-10: One-command local install (Windows and macOS)

- **`npm install` then `npm run setup`** (`scripts/local-stack.mjs`) needs only Node.js 22+ and Docker Desktop. It
  builds and starts Postgres, the backend and the frontend, waits until they're healthy, installs the baseline
  organization if it's missing, and prints and opens the address. Also `npm run stop` (data kept), `npm run status`, and
  `npm run reset` (typed confirmation).
- **Isolation:** its own Compose project (`enterprise-it-simulator`, recorded in the git-ignored `.local-setup.json`), so
  its containers, network and volumes are separate. The `mrta`/`mrta-prod` names are refused, and every action first
  checks that the project's containers were created from this folder. Busy ports are reported with the container or
  program holding them, never freed. Ports are configurable (`--frontend-port`, `--backend-port`, `--db-port`; Compose
  `MRTA_FRONTEND_PORT`/`MRTA_BACKEND_PORT`/`MRTA_POSTGRES_PORT`, same defaults as before).
- **Windows:**
  - `.gitattributes` keeps files that run in Linux containers LF (`backend/mvnw` broke the image build under
    Git's default `core.autocrlf`) and batch files CRLF.
  - `build-baseline.mjs` runs Prisma/tsx through Node instead of `.bin` shims.
  - `npm run dev` found Next.js via `URL.pathname` (`/C:/…`).
  - The `KEY=value cmd` npm scripts use `scripts/with-env.mjs`.
- **`npm run dev`** checks its port first (the setup's web app may hold 3000) and warns when no backend answers. Pages
  redirect to `/backend-unavailable` instead of crashing when the backend can't be reached (`backendGet`; the root
  layout and optional lookups use `{ soft: true }`).
- Local Postgres is a small image (`docker/postgres/Dockerfile`) with `init-roles.sql` copied in, instead of a bind
  mount: when the Docker VM can't see the folder (found in the rehearsal: Colima, a checkout outside the home folder),
  the mount became an empty directory, the roles were never created and the backend couldn't sign in.
  `deploy/compose.prod.yml` is unchanged.
- `npm run dev:outbox` reads the setup's stack (or `--project <name>`), never a guessed one.
- The frontend image's `.dockerignore` allowlist includes `scripts/lib/sqlite-url.mjs`, which
  `databaseBackupService` imports. Without it `next build` failed inside Docker, and so `npm run setup` did, while local
  builds passed. Found in the fresh-install rehearsal. A test now checks that every file `src/` imports from outside
  `src/` is allowlisted.
- CI: an `installer` job on `windows-latest` and `macos-latest` checks line endings as checked out there, the env
  wrapper, setup's refusal without Linux Docker, the launcher tests (`tests/local-stack.test.ts`) and the baseline build.

## 2026-12-09: Local mail links for development

- `MRTA_DEV_LOCAL_MAIL_LINKS=true` (backend run on the host, no SMTP): after sign-up or "Forgot password", a "Local
  development" box continues straight to the queued confirmation/reset link (`/dev/local-mail-link`, a redirect, no
  new token path). Local-only, enforced by the backend: real TCP peer on loopback (forwarded headers ignored), no proxy
  headers, loopback `Host`, path outside `/api`; the backend refuses to start with it next to SMTP, the prod profile or a
  non-localhost frontend origin. With only the development outbox on (Docker), the box links to the outbox filtered to
  the address. See `docs/EMAIL.md`.
- **The development outbox is local-only.** It moved from `/api/v1/dev/outbox` (proxied by the Next.js dev server, so
  readable from any LAN device when `npm run dev` listens on `0.0.0.0`) to `/dev/outbox` on the backend, with the same
  direct-loopback checks (`LocalOnly`). The old path answers 404, and `/platform/dev-outbox` no longer fetches mail. In Docker,
  `npm run dev:outbox` reads it from inside the container. The backend refuses to start with `MRTA_DEV_OUTBOX` on under
  the prod profile or a non-localhost frontend origin. Tests: `DevOutboxIT` (incl. a real connection from this
  machine's LAN address), `tests/dev-mail-local-only.test.ts`; the browser smoke asserts the proxied path is 404.
- Tests: `LocalMailLinkGuardTest` (activation, loopback/proxy/Host checks, spoofed X-Forwarded-For), `LocalMailLinkIT`
  (register, verify, reset, sign in, reused/expired tokens, refused proxied/rebinding requests, no token in audit),
  `LocalMailLinkDisabledIT` (default settings: everything 404).

## 2026-12-02: Publication preparation

- **Generic administrator.** The legacy backend's default administrator is the fictional `admin` / "IT Administrator"
  (as in the Spring baseline), configurable with `MRTA_ADMIN_USERNAME`, `MRTA_ADMIN_FIRST_NAME`, `MRTA_ADMIN_LAST_NAME`.
  Startup never creates a second administrator, renames an account or rewrites history; a database whose administrator
  has another username keeps it until `.env` names it. Legacy renames happen only via `npm run db:migrate-admin`.
- **Baseline sanitizer** no longer lists a person's name: it replaces whatever non-generic administrator a seed has
  (display name, username, first and last name as whole words) and verifies it's gone. New test with a made-up
  administrator, including a short first name that must not rewrite other words. The baseline builder, the parity
  harness and `npm test` always use the generic identity.
- **Flaky test fixed** (`zz-operations` "wrong group removal…", `2 !== 1` about once in several runs): earlier suites
  start sessions without a fixed seed and sometimes generate `dept_group_missing` for the same employee, leaving a
  resolved or closed ticket with the same check. The test counted it as a duplicate. It now plants that history on
  every run and counts only what the change raised (the product's dedupe, open tickets only, was already right).
- **Monitoring opened a major incident for a single report** (found through 12 legacy-vs-Spring comparison
  differences, same in both backends). An open incident about the alerting device (an access point) let reports that
  depend on the upstream cause (the switch it sits behind) skip the two-reporter minimum, and a new incident was opened
  for the switch with one report. Only an incident about the cause itself now takes fewer reports. Regression tests in
  both backends (`tests/network-monitoring.test.ts`, `MonitoringCorrelationIT`). The comparison only hit it when a
  heartbeat poll landed inside the main suite's brief switch outage; the earlier differences in the run (tickets stuck
  in Pending User) came from running Spring with `MRTA_HEARTBEAT_ENABLED=false`, which also stops requester replies.
  `run-parity.mjs` now refuses that setting.
- **Unknown monitoring sensor:** legacy answered 500 (an unhandled Prisma error), Spring 404 "No MonitorSensor
  found". Legacy now answers the same 404.
- **Comparison cases still used pre-rebrand server names** (the old prefix's `-FS01`, `-DC01`, …), so since the rebrand the
  file-server, terminal and monitoring cases had been comparing "not found" on both sides instead of real behaviour.
  `run-parity.mjs` now reads the hostname prefix from the baseline and the cases build names from it. Timeline cases
  mask wall-clock seconds in event text, as other ticket cases already did (each case reaches legacy a few
  milliseconds before Spring).
- **Test scripts on a fresh clone:** the browser walk-through and the tenant and deployment acceptance suites
  required a `.env` file; they now take their settings from the environment when there is none.
- **Mail sent twice** (found by an intermittent `MailDispatchIT` failure, 3 messages instead of 2): overlapping
  dispatch passes (the scheduler and a manual call) both sent the same pending row. `dispatch()` is now serialized;
  new test `overlappingDispatchesSendEachMessageOnce` (4 messages without the fix, 2 with it). Message-IDs and the SMTP
  greeting now use the From address's domain instead of the machine's host name.
- **Portability:** Reset organization finds `npx` next to the Node that runs the server, not in a fixed home-directory
  path. The Spring browser walk-through no longer needs `prisma/dev.db`.
- **Publication:** MIT `LICENSE`; README rewritten for the Spring Boot architecture, with a disclaimer and the
  deployment status (not yet validated on a live OCI instance); local backup paths in the docs written as
  `<local-backups>/`; a documentation IP address in a test instead of a real one.

## 2026-12-02: Final improvements before deployment

- Guests get back into their simulator without a password ("Continue as the demo administrator" on `/login`,
  "Open the simulator" on the platform page; `POST /api/v1/guest/resume-simulator`, own environment only).
- SMTP readiness: `docs/EMAIL.md`, `deploy/mail-test.sh` (`mail-test` tool); reminder and test mail tested over SMTP.
- §29 step 19: guest expiry, inactivity deletion and an interrupted deletion completed by the scheduler after a
  backend restart. Fix found by it: a cleanup lease held when the backend stopped blocked cleanup for up to 15 minutes
  after the restart; a graceful stop now gives the lease back (`JobLease.releaseHeldOnShutdown`).
- Browser walk-through: the administration step registers (and removes) its own account to manage instead of relying
  on leftover test accounts.
- Browser walk-through checks the policy text verbatim and the deletion date = last activity + 7 days.
- Local data: the 52 leftover test accounts (no environments) deleted after a verified backup
  (`<local-backups>/pre-test-account-cleanup-pg/`); review tool not applied; developer account untouched.

## 2026-12-02: Public registration, isolated guest demos, automatic inactivity cleanup (Spring, Flyway V12)

- **Sessions** stored in PostgreSQL (Spring Session JDBC): survive restarts; end 7 days after sign-in; persistent,
  HttpOnly, SameSite=Lax, Secure in production; removed with their account.
- **Try Guest Demo** on the sign-in and registration pages: a temporary GUEST account with its own environment from the
  current Northstar baseline, signed straight into the simulator; restricted (no snapshots, extra environments,
  account settings or administration); proof of work, per-address/global/live/database/concurrency limits with a
  count-free "busy" answer; deleted after 24 hours or when the guest ends it.
- **Inactivity policy:** registered trainees with no qualifying activity (sign-in or a successful state-changing
  action; never polling or background work) for 7 days are deleted with all their data. Notice on sign-in,
  registration and account settings; reminder mail a day before when mail is configured. Scheduled cleanup with a
  lease, row-locked re-check against sign-ins, resumable steps, durable snapshot-file deletion queue, dry run,
  counts-only logs and address-free audit events.
- **Safeguards:** administrators, the developer account/environment and exempt or disabled accounts are never deleted;
  existing accounts are not subject until reviewed (`retention-review`); the dry run on the real database deleted
  nothing. Backup before V12: `<local-backups>/pre-guests-retention-pg/`; developer environment fingerprint
  and `prisma/dev.db` (SHA-1 `32731e92eb136c18`) unchanged.
- **Tests:** backend 115 (new: `AccountsGuestsRetentionIT` 20, `RetentionRulesTest` 6, `SessionCookieIT` 1),
  `npm test` 297, Spring browser walk-through 39 (6 new), legacy 24, §28 18/18, §29 18/18 (new step 18).
- Record: `docs/ACCOUNTS-AND-RETENTION.md`.

## 2026-12-02: Rebrand to Enterprise IT Simulator (branch `springboot-migration`)

- **Product:** "Enterprise IT Simulator" with the tagline "An interactive enterprise IT training platform for
  realistic help desk troubleshooting, systems administration, and infrastructure management." Fixed name
  (`src/lib/product.ts`, `Product.java`), no longer built from the organization; new icon; browser metadata, platform
  header, account e-mails, package metadata and docs updated.
- **Default organization:** new databases and environments simulate the fictional Northstar Technologies
  (`corp.northstar.test`, `NST-`); baseline template v2 installed. Existing data keeps its identity: `prisma/dev.db`,
  the developer environment and template v1 are verified unchanged (SHA-1 and per-row fingerprints).
- **Content:** industry-specific wording from the former default organization neutralized in both backends (job titles, a site, line-of-business apps, scenario,
  conversation, hint, incident and KB text). Pre-rebrand names in existing data stay recognized (`lobAppName`,
  `siteAliases`); no duplicates are created.
- **Kept:** internal identifiers (`MRTA_*`, `io.mrta`, cookies, compose project and database `mrta`, Flyway history).
- **Audit:** publication-readiness findings in `docs/REBRAND.md` §8 (no secrets in Git; personal name and commit
  metadata, missing LICENSE reported for decision).
- Full record: `docs/REBRAND.md`.

## 2026-12-02: Spring Boot migration complete; Spring is the default backend (branch `springboot-migration`)

- **Backend:** every legacy module ported to Spring Boot 4.2 / Java 21 on PostgreSQL 17 (195/195 legacy routes);
  parity suites against the legacy backend: main 1217/1217, mistakes 55/55, monitoring 93/93, portal 99/99,
  automation 59/59, 2,195 validator cases, scenario generation identical, customization identical.
- **Platform:** platform accounts separate from simulated accounts; one isolated environment per trainee (ownership
  check, scoped queries, composite keys, Postgres RLS); provisioning from a versioned baseline; email verification,
  password reset, account settings and deletion, Platform Administrator; durable mail outbox over SMTP.
- **Snapshots:** 5 manual + 1 safety per environment, SHA-256 and schema checks, epoch fencing, 500 MB quota, 30-day
  safety retention; local volume or S3-compatible object storage (OCI Object Storage).
- **Data:** the developer data from `prisma/dev.db` imported into its own environment (78/78 tables identical);
  `dev.db` and the pre-migration backup untouched.
- **Operations:** ARM64 production images, Caddy, compose for production and local development, backup/restore,
  first-administrator tool, rollback procedure (`docs/DEPLOYMENT.md`); `docs/LOCAL-DEVELOPMENT.md`;
  `docs/LEARNING-GUIDE.md`.
- **Defect found by the new concurrency test and fixed:** nested audit transactions could deadlock the connection
  pool under ≥10 simultaneous requests.
- **Cutover:** `MRTA_BACKEND` defaults to Spring; `MRTA_BACKEND=legacy` keeps the old backend for rollback, rehearsed
  (`scripts/migration/rollback-rehearsal.mjs`, 5/5, no data changed).
- Verified: backend 84/84, Spring browser walk-through 32/32, legacy walk-through 23/23, `npm test` 291/291,
  §28 18/18, §29 17/17. Details: `docs/migration/PROGRESS.md`, `docs/migration/03-FEATURE-AUDIT.md`.

## 2026-11-30: Spring Boot migration, Phases 0–1 (branch `springboot-migration`)

- **Phase 0 audit** (`docs/migration/01-PHASE0-AUDIT.md`): backup verified (logical dump
  identical to `dev.db`), architecture inventory, dependency map, risk register,
  decisions D1–D8, rollback. Checklist: `docs/migration/02-MIGRATION-CHECKLIST.md`.
- **Next.js 16.4.3 → 16.4.6**: 16.4.3 refused to build or start (security advisories).
  After the patch: tsc, eslint, build and start pass; `npm test` 291/291.
- **Spring Boot foundation** in `backend/` (Boot 4.2.0, Java 21, Flyway, Postgres 17):
  platform tables, two DB roles (owner and app, no RLS bypass), per-transaction
  `app.environment_id`, security baseline, problem-details errors, actuator on a private
  port. 14/14 backend tests on Testcontainers. `docker compose up --build` is healthy (arm64).
- The legacy SQLite app is unchanged and still the one in use.

## 2026-11-12 (session 30) — Network Monitoring and the file server as real infrastructure

- **Network Monitoring app.** Dashboard (health, Up/Down/Warning/Paused/Unknown, alarms,
  availability), Organization > Site > group tree, device and sensor views with graphs,
  thresholds, 6-hour history, events and related tickets, a topology map, and alerts.
  Twelve sensor types read live state (Ping, CPU, Memory, Disk, NIC, DNS, DHCP, Windows
  service, Printer, SMB, Shares, DNS record); a switch failure affects only what is behind
  it. Acknowledging records a note and never clears an alert; alerts raise tickets whose
  check is the root cause, and several reports behind one failed server become a major
  incident. Configuration is admin-only and never deletes a device.
- **File server.** A persistent file system (`ShareItem`), share + NTFS permissions with
  nesting, deny and per-folder inheritance, quotas and volume space. File Server Manager
  app; File Explorer in Remote Desktop and the portal runs as the signed-in user; mapped
  drives (per user, persistent or not, Group Policy with group targeting and an editor in
  ADUC); `net use`, `Get-SmbShare`, `Get-SmbShareAccess`, `Get-SmbMapping`,
  `New-/Remove-SmbMapping`, `Test-Path`, `Get-Acl`, `dir`/`type`, `gpupdate`, `gpresult`,
  DNS record cmdlets. Server power, SMB, DNS, switch path, adapter, space and share name
  are all breakable dependencies.
- **Shared drive access requests.** Portal form (Read or Modify only), owner approval or
  administrative review, no self-approval, no status-edit bypass (refused and audited),
  audited administrator override with a reason, separate fulfilment that verifies access
  and reachability, factual resolution notes (employee copy without internal detail),
  temporary access that expires.
- **19 shared-drive scenarios** plus the access-request workflow, six new check kinds,
  hints, repairs, employee observations and ten KB articles. Automated Support only takes
  user-level drive fixes and never grants access.
- **Fixed (found by the new tests):** an approved request whose verification failed could
  still resolve its ticket; a stopped service showed as packet loss on ping; one open
  share ticket blocked every other share scenario on the same server.
- Data: verified backup first; additive migrations `20261112000000_network_monitoring_and_file_server`
  and `20261112010000_monitoring_secondary_channel` (new tables AccessRequest, DriveMapping,
  FolderPermission, MonitorDevice, MonitorSensor, SensorSample, MonitorAlert,
  ShareAccessLog, ShareItem; new columns on Employee, FileShare, NetworkResource; existing
  rows kept with their ids). `prisma/dev.db` keeps its 137 tickets and 161 employees.
  Org migration plan covers the new identifier columns.
- Verified: `npm test` 291/291 (17 new in `network-monitoring`, `file-shares`,
  `access-requests`, `shares-end-to-end`), eslint clean, tsc clean, `npm run build` clean,
  `npm run test:browser` passing with new steps for Network Monitoring, File Server
  Manager, portal My Files and the access-request form (0 console errors).

## 2026-11-11 (session 29) — Organization migration utility

- **The organization is configuration, not code.** A singleton `OrganizationSettings` row
  (additive migration) holds name, short name, mail domain, AD domain, hostname prefix,
  Service Desk and portal names. Every hard-coded organization reference in the app, services,
  scenarios, Knowledge Base and seed now builds from `org()`; with the default row the
  behaviour is identical (the existing suite passed with only call-site renames).
- **`npm run org:migrate` / `-- --dry-run` / `npm run org:restore`.** Interactive rename
  with preview, conflict detection, typed confirmation, verified SQLite backup, one
  verified transaction (rolled back on any failure) and a staged idempotent follow-up.
  Structured renames (mail, UPN, DN, OU paths, hostnames, servers, references), not a
  global text replace; history is never rewritten; asset tags and passwords are kept.
  Restore takes only checksum- and integrity-verified backups, with a safety backup first.
- **Fixed:** a DNS change and its audit record now commit together, so a concurrent
  lifecycle sweep can't resolve a ticket without crediting the technician (the
  intermittent `[automation] … before Automated Support starts` failure).
- Verified: `npm test` 274/274 (11 new in `tests/zzz-org-migration.test.ts`), eslint clean,
  `npm run build` clean, `npm run test:browser` passing on the original organization and on a Northstar-migrated
  copy. `prisma/dev.db` was not renamed.

## 2026-11-11 (session 28) — Live Technician Activity and Automated Support

- **Live Technician Activity.** Every ticket has a persistent, ordered timeline
  (`TicketEvent`). It is projected from what really happened: ticket activity, customer
  comments, and audited actions on the ticket's own resources. A fix made in any console
  therefore appears without per-console wiring, and unrelated admin work never does.
  Employee-facing text comes from a fixed vocabulary; raw details stay technician-only.
  The portal ticket page streams it over Server-Sent Events (resume by Last-Event-ID, no
  duplicates, tabs stay in sync, refresh replays history) with a stage tracker derived
  from real events (no percentages). The Service Desk ticket has the same panel with
  internal detail.
- **Automated Support.** Portal tickets whose fault has a playbook are worked by a
  server-side virtual technician. It is a persisted step machine: pick up, connect
  (Remote Desktop, else out-of-band), inspect, identify, fix, verify. Fixes go through
  the same services the consoles use, as a non-login "Automated Support" identity, so
  every change is audited. The existing validator decides success, and resolution goes
  through the lifecycle's own transition with factual notes and AUTOMATION attribution.
  Failures hand the ticket back to Unassigned with findings; technicians can take over
  (or just reassign). Conditional claims, lock expiry and idempotent steps cover
  duplicates, restarts and retries (bounded).
- **Coverage:** 24 check kinds, which proved to cover 60 of the 120 registered scenarios
  end to end (a test generates each one and requires a validator-verified fix).
  Password resets, access grants, sign-in blocks, account expiry/re-enable, security
  policy and physical repairs stay with technicians.
- **Data safety:** verified backup
  `~/mrta-db-backups/dev-20261111-120056-before-activity-feed-automation.db`; one
  migration of two CREATE TABLEs, rehearsed on a copy; no reset or reseed.
- **Latent bugs fixed (found by the new coverage test):** asset-tag numbering read the
  highest tag as a string, so any tag without the organization's prefix (e.g. a test's `TEST-SPARE-…`) made
  it produce `<prefix>-AST-00NaN` and the second new laptop collided. It now takes the
  numeric maximum of the real sequence, shared by `idGenerator.nextAssetTag` and staff
  provisioning. `entra_role_request` could pick someone who already held a directory
  role and silently produce no ticket; its picker now excludes them.
- **Tests:** 263 passing (14 new); six consecutive clean full runs. `npm run
  test:browser` has 20 steps, including the full acceptance flow in two browser contexts
  and two tabs; 0 console errors.

## 2026-11-11 (session 27) — Onboarding computers, duplicate-key fix, account lifecycle, portal tickets

- **Session results duplicate keys fixed at the source.** Timeline buckets were labelled
  by rounded minutes (`0m,0m,0m,1m…` for a 99-second session) and the bar chart keyed on
  the label; axis ticks repeated when the max was 1. The development log held 96 React
  "same key" errors, all from this (session `SIM-20261111-57DB74`), nothing else. Buckets
  now carry their offset, are keyed by it, are labelled `m:ss` when needed (frozen
  summaries re-labelled on read), and ticks are deduplicated. No warning was silenced.
- **Onboarding assigns a real computer.** Auto-Assign Laptop / Desktop reserve the
  deterministic first eligible spare (In Storage, unassigned, not Poor, no open work
  order, linked device healthy and unowned); Autofill gives the next name on the shared
  `<prefix>-LT/DT####` counter, unique across AD, Intune, assets and live reservations.
  Reservations are row claims with a 30-minute expiry, released on cancel, close, page
  exit or failure; concurrent wizards get different computers. Checkout assigns the
  asset, joins/creates the device and (for admins) enrolls it in Intune in the same
  transaction. No eligible computer → a clear message; nothing is invented.
- **Account lifecycle.** Admin Control Panel: Disable (blocks sign-in, ends sessions,
  disables AD/Entra; Reactivate undoes only that), Remove login (existing archive), and
  Permanently delete (impact summary, typed confirmation): active tickets → Unassigned,
  licenses and devices released, history kept by tombstoning the employee when anything
  refers to it, otherwise hard delete; no orphaned foreign keys. Self and the last usable
  admin are protected. No recovery endpoint was added.
- **Portal tickets are real tickets.** A report links to an existing failing fault about
  the employee, or gets a supported scenario applied to the employee's own resources
  (verified in the same transaction), or goes to manual triage. Automatic resolution now
  writes factual notes and records who fixed it (from the audit log) separately from the
  SYSTEM status change and the assignee; manual resolution requires notes; requesters see
  notes and can reopen a Resolved ticket.
- **Data safety:** verified backup
  `~/mrta-db-backups/dev-20261111-110014-before-onboarding-portal-deletion.db`; one
  hand-written additive migration (ADD COLUMN only) rehearsed on a copy; no reset, no
  reseed; counts unchanged.
- **Tests:** 249 passing (32 new), TypeScript, lint, production build, and
  `npm run test:browser` (9 steps, 0 console errors, 0 duplicate-key warnings) on a copy
  of dev.db.

## 2026-11-10 (session 26) — Staff accounts are employees, ticket hand-back, sign-in list, license inventory

- **Deleting an account no longer blocks on its tickets.** The login is archived in one
  transaction; its active tickets go back to the Unassigned queue (Assigned/In Progress →
  New, pending kept), resolved and closed ones keep the technician, open incidents lose
  their owner, every change is audited, and nothing else is deleted. The dialog states
  the real count.
- **Sign-in page** lists "Available Accounts" from the database; clicking fills the
  username. `MRTA_SHOW_ACCOUNT_LIST=false` hides it.
- **Staff logins are real employees**: AD (IT OU, groups, UPN), Entra, Microsoft 365 E3 and
  an Intune-enrolled laptop that also shows in Asset Management, created atomically with
  the login. Existing kraval/tech/test-tech logins are backfilled on startup. IT staff
  can now be ticket requesters; only the working technician is excluded.
- **Admins reset other staff passwords** (policy-checked, sessions ended, AD synced,
  audited without secrets; last-admin protection).
- **License inventory** has one calculation; totals cover the headcount and never go
  negative (E5 was −20).
- **Data safety:** verified backup `~/mrta-db-backups/dev-20261110-004540-before-account-provisioning.db`;
  one additive migration proven identical on a copy first; no reset or reseed.
- **Tests:** 217 passing, TypeScript, lint, production build, 31 Chrome checks
  (scenarios A–E) on a copy of dev.db. Two older tests that assumed a particular seeded
  device/person were made pick-independent (the requester pool changed).

## 2026-11-09 (session 25, follow-up) — Network outage restore, Knowledge Base brought up to date

- **"Every resource Offline" explained.** Not a bug: the audit log shows 20 "Simulate
  outage" clicks in Network Administration on 2026-11-04 16:27:45–16:28:00. The button
  now asks for the high-risk confirmation it was always classified as, and a banner
  offers **Restore all**, which returns each resource to what its own services say and
  writes one audit entry (`networkService.restoreAllNetworkResources`,
  `POST /api/network-resources/restore-all`).
- **Knowledge Base.** `ensureKnowledgeBase()` (startup + seed) keeps the KB in step with
  the code: an article per ticket scenario generated from its own steps, 20 outdated seed
  articles rewritten to the simulator's real consoles and commands, and new articles
  (major incident workflow and runbook, Device Manager codes, hardware repair, System
  Tools reference, password policy, Remote Desktop, the desktop, expired/disabled/
  compromised accounts, Conditional Access, Entra devices, USBSTOR, disabled services,
  Intune deployment, multi-fault tickets, and the missing Windows Update 0x80070422
  article a hint already linked to). Every ticket's hint links its article. Additive:
  numbers never change, nothing is deleted, hand-edited articles are left alone. On a copy
  of dev.db: 105 added, 20 updated, second run changes nothing.
- **Tests:** 204 passing (new `tests/knowledge-base.test.ts`, a Restore all test, and a
  stock-dependent hardware test made independent of test order), TypeScript, lint, build,
  and 11 Chrome checks on a copy of dev.db (KB articles, banner, Restore all,
  confirmation, Remote Desktop reconnecting). Article sections now keep their line breaks,
  and the article page's back button has an accessible label.

## 2026-11-09 (session 25) — Incident deadlock fix, sortable taskbar, icon registry, remote shortcuts, 8-character passwords

- **Major incident deadlock fixed.** The sweep moves a restored incident to Monitoring, but
  `identifyRootCause()` refused anything past Mitigating while Resolve required a root
  cause, so such an incident could never be completed. The root cause can now be recorded
  or edited at any stage, status changes follow `INCIDENT_TRANSITIONS`, and the detail view
  lists closure requirements (restoration, documentation) apart from related tickets. The
  real stuck `MI0001003` was recovered on a database copy (8 closed tickets and its
  timeline preserved); the live record is untouched for you to finish.
- **Taskbar.** Icon-only with pinned + running apps, smooth drag-to-reorder, overflow
  scrolling with arrows, wheel and edge auto-scroll, right-click pin/unpin/close, order
  saved per operator (`TaskbarStrip.tsx`, `taskbarStore.ts`, `lib/taskbarOrder.ts`).
- **Icons.** One registry of colourful inline-SVG icons for every app and remote tool
  (`components/icons/appIcons.tsx`).
- **Remote desktop.** Shortcuts for every built-in tool and each computer's installed
  software, a Windows-style grid with drag-to-rearrange per computer, icon taskbar, and an
  installed-app window driven by live device state (`lib/remoteApps.ts`,
  `remoteAppService.ts`, `GET /api/devices/[id]/apps`).
- **Passwords.** One policy (8+, upper, lower, number, special) for every password the
  simulator sets, with a live checklist in each form (`lib/passwordPolicy.ts`). AD/Entra
  Reset Password now asks for the new password and, if the employee has a portal login,
  that login takes it as a temporary password.
- **Data.** No schema change, no migration. Backup before work:
  `~/mrta-db-backups/dev-20261109-145300-before-taskbar-incident-fixes.db` (integrity
  checked). The only data change to `dev.db` is the startup reconcile of the "Default
  Domain Password Policy" GPO (`minLength` 12 → 8, other settings kept), applied the next
  time the server starts.
- **Verified:** 198 automated tests, TypeScript, lint, production build, and 41 scripted
  Chrome checks (taskbar/incident on a copy of dev.db; Remote Desktop/passwords on a seeded
  throwaway DB).

## 2026-11-04 (session 24) — Major incidents, Device Manager, hardware repairs, technician mistakes, 120 scenarios

- **Major incidents.** Service Desk > Major Incidents. One root cause and dependency chain,
  many tickets, staged status, published updates with employee notifications, two-way
  ticket links, and no root-cause reveal until the technician identifies it. 16 templates
  over real infrastructure (`majorIncidentService.ts`, `scenarios/incidents.ts`).
- **Infrastructure state.** Services, certificates and event logs per server
  (Network Administration > Services and Maintenance). They drive real effects in DNS,
  file shares, updates, deployment and sign-in. A restart with the real problem unfixed
  falls over again (`infrastructureService.ts`).
- **Device Manager.** A tree per model, a Properties window, a driver store, Codes 10, 22,
  28, 31 and 43, rollback, and restart-required drivers. A dead adapter takes the computer
  offline, and the out-of-band console recovers it (`connectivityService.ts`).
- **Hardware.** Diagnostics, work orders, spare parts with reservation and compatibility,
  on-site repairs, required post-repair verification, asset lifecycle
  (`hardwareService.ts`, `hardwareProfiles.ts`).
- **Technician mistakes.** Judged from the audit trail against real state, with secondary
  tickets, recovery tracking, a high-risk confirmation dialog and session statistics
  (`mistakeService.ts`, `adminRisk.ts`, `riskStore.ts`).
- **Variety.** 120 random-arrival scenarios (86 new), 19 symptoms with several root causes,
  recency-weighted selection (`engine.ts`, `expanded.ts`, `hardware.ts`).
- **Requesters.** The signed-in technician is never a requester, by stable ID, on every
  generation path. Excluding all staff is a setting, on by default (`requesterPolicy.ts`).
- **Data.** Migration `20261104210000_incidents_hardware_mistakes` is additive. Backup:
  `~/mrta-db-backups/dev-20261104-pre-advanced-simulation.db`. Row counts, integrity and
  foreign keys checked before and after. Earlier the same day, a targeted cleanup removed
  test leftovers from `prisma/dev.db` (backup `dev-20261104-pre-cleanup.db`).
- **Verified:** 185 automated tests, TypeScript, lint, production build, and the five
  acceptance scenarios in a real browser on a database copy.

## 2026-11-04 (session 23) — Settings inside each remote computer; Remote Desktop from Intune

- **Each remote session is now a Windows desktop.** Remote Desktop's tabs became windows
  on the remote computer, with its own Start menu, taskbar, and open/close, minimize,
  maximize, drag and resize (`remoteWindowManager.ts`, `RemoteDesktopShell.tsx`). Windows
  stay mounted, so an app keeps its place while another is in front.
- **Windows Settings moved into the session.** One `SettingsApp`, scoped to the session's
  device; the main-desktop app and its device picker are gone. New pages: Display,
  Storage, Troubleshoot; Bluetooth & devices now has per-device peripherals and printer
  connections (`deviceSettingsService.ts`, `DevicePeripheral`, `DevicePrinter`). Accounts
  shows the device's primary user. The operator's own password change moved to main Start
  menu > Password, because it isn't a device setting. Ticket hints point to the new path.
- **Remote Desktop button in Intune device details.** It targets that device record. An
  existing session on the same computer comes forward; a different computer asks first,
  and the old session is kept unless the new one actually connects. Tablets, phones and
  retired devices get a disabled button with the reason.
- **Connections are checked against real state** (`remoteAccessService.ts`): unsupported
  or retired device, permissions, network path outage, offline, Remote Desktop off
  (`remoteDesktopEnabled`, also `fDenyTSConnections` in the registry and Intune's "Enable
  Remote Desktop"), or a firewall rule blocking 3389. Open sessions recheck every 10 s and
  after every change, and a lost connection keeps the windows for a reconnect. Connects,
  refusals and disconnects are audited.
- **Out-of-band console.** Device-side faults would otherwise make device_offline tickets
  unsolvable by Remote Desktop, so after a refusal the failure dialog offers an audited
  console. It can't get past permissions, retirement, power-off or a network outage.
- **New permission rule.** Technicians are refused on servers, and on workstations whose
  primary user is in Domain Admins or IT-SystemAdmins unless an open ticket names that
  computer. Administrators can connect to all of them.
- **`npm test` can no longer touch `prisma/dev.db`.** `scripts/run-tests.mjs` migrates and
  seeds a throwaway database in the OS temp directory. Added after a test run overwrote
  live data on 2026-11-04. Also fixed a flaky conversations test whose pattern missed
  valid clarifying replies.
- **Verified:** 138 tests pass; 36 + 24 browser checks in Chrome against a production
  build on a migrated copy of the live database (no console errors); migration on that
  copy kept every row count and passed the foreign key check.

## 2026-11-02 (session 22) — Employee conversations, results-page scrolling

- **Two-way ticket conversations.** A technician's message to the requester schedules a
  reply (persisted `EmployeeReply` row, server-side due time, 1 s reply tick). The free
  rule-based engine (`src/server/services/employeeChat/`) detects every question in the
  message (error, when, device, app, retry, restart, sign-in, access, printing, network,
  others affected, location, phone, remote session, closing, admin details, `ipconfig`,
  password change, justification) and answers from live state and scenario data in one
  of five personas. Restart requests run the real `restartDevice()` with a follow-up
  message. No duplicates (unique pending key + conditional claim), held while paused,
  cancelled when the session ends, skipped for requesters with portal logins (a real
  person answers there). Pending User ⇄ In Progress; never resolves anything itself.
  Reply delay is a new per-difficulty workload setting. `ReplyGenerator` seam + reply
  validation for a future optional AI engine; none required.
- **Service Desk UI:** a "Conversation with …" panel (bubbles, roles, timestamps, typing
  indicator, Enter to send, optional Pending User) separate from internal work notes.
- **Results pages scroll at every size.** The global `body { overflow: hidden }` (which
  forced each page into its own inner scroll container) now applies only while the
  desktop is mounted; results/details/history/portal scroll the document normally. This
  also fixes the portal, which couldn't scroll with many requests.
- Fixed while testing: retry phrasing like "Can you open it now?" / "send a test page"
  wasn't understood; excess share access was reported as an exact fix.
- **Verified:** 120/120 tests (16 new); build and lint clean; browser: chat 16/16,
  results scrolling 11/11 at four window sizes, portal scrolling 3/3, and regressions
  (portal 12/12, device tools 13/13, rdp 8/8, attachments 6/6, onboarding 7/7). Dev
  database backed up before reseeding and restored afterwards.

## 2026-11-02 (session 21) — Drivers, Registry Editor, sfc/DISM, employee portal

- **Device Manager drivers** (`driverService.ts`, `DeviceDriver`): per-device display,
  network, camera, audio, Bluetooth and USB devices with version history and problem
  codes. Update driver goes through Windows Update, Roll Back, Disable/Enable (network
  adapters are the same switches as Settings), Uninstall (+remove driver), Scan for
  hardware changes; `Get-PnpDevice`, `Enable/Disable-PnpDevice`, `pnputil`.
- **Registry Editor** (`registryService.ts`, `RegistryValue`): HKLM per device. Service
  `Start` values are the startup type, `NameServer` is DNS, `USBSTOR\Start=4` blocks USB
  storage; read-only values explain where they're managed. `reg` and `*-ItemProperty`.
- **sfc/DISM** are modeled: SFC can't repair until DISM `/RestoreHealth` (online) fixes
  the component store; a corrupt store fails cumulative updates with 0x800f081f.
- **Service startup types**: Services tab select, `Set-Service -StartupType`; Disabled
  services refuse to start (1058).
- Five new scenarios (34 total): system file corruption, display driver regression,
  webcam Code 10, USB storage blocked, Print Spooler disabled.
- **Employee persona**: `EMPLOYEE` role linked to an `Employee`, `/portal` self-service
  (own tickets with public comments, new requests, replies, own devices, account status,
  password change). Sign-in and every request follow the employee's real AD/Entra state
  (disabled, lockout after 5 bad passwords, expired, Conditional Access, revoked
  sessions). Every staff route refuses EMPLOYEE (audited). Admin Control Panel >
  Portal Accounts creates/resets/deletes portal logins; Service Desk can reply to the
  requester. The optional demo login is seeded only from `MRTA_DEMO_EMPLOYEE_PASSWORD`.
- Start search now finds "admin control panel".
- **Verified:** 104/104 tests (14 new), production build clean, lint clean; browser runs
  Device Manager/Registry/Services 13/13, portal 12/12, regressions rdp 8/8, attach 6/6,
  onboard 7/7; 16 curl checks of the portal's guards, revoke and lockout. Development
  database backed up before every reseed and restored afterwards.

## 2026-11-02 (session 20) — Entra admin features, workstation tools, onboarding, attachments

- **Entra ID:** Roles and administrators (9 built-in roles; only admins can assign;
  privileged roles need MFA; the last Global Administrator can't be removed), Enterprise
  applications (assignments by user or nested group, enable/disable, compliant-device
  requirement), Revoke sessions, Devices (enable/disable the device object) and a **What
  If** sign-in evaluator. New scenarios: "Suspicious sign-in — possible compromised
  account" (needs both a password reset and a session revoke) and "Entra device object
  disabled".
- **Remote Desktop:** Task Manager, Disk Management and File Explorer tabs.
  - Task Manager's processes come from the device's running services and installed
    apps. Ending a service's process stops that service (event 7034), critical
    processes are refused, and ended apps return on restart.
  - File Explorer opens \\<prefix>-FS01 shares per the user's real effective access and
    shows Group Policy drive maps (e.g. F: for Finance).
- **PowerShell/CMD:** `Get-Process`, `tasklist`, `Stop-Process` and `taskkill /PID|/IM`
  act on that process list; `netstat` and `net use` show real data; `/FLAG`-style
  arguments now parse. `sfc` and `DISM` now say integrity isn't modeled instead of
  reporting a fake clean scan.
- **Intune:** the `SECURITY_BASELINE` and `APP_INSTALL` policies are evaluated for real
  instead of being "assumed satisfied"; the mobile `PASSWORD` policy is not applicable
  on Windows PCs.
- **Scenario E — onboarding:** Employee Directory > **Onboard new hire** runs account →
  department group → license → laptop → Intune enrollment through the existing services
  and reports each step; it stops at the first failure (technicians can't enroll). New
  generated "New-hire onboarding request" tickets use the `onboarded:` check.
- **Ticket attachments:** upload, download and remove in Ticket Detail.
  - Limited to 2 MB; images, PDF, text, Office documents and ZIP.
  - The file type comes from the extension. Fixed during browser testing: `.log`
    uploads were rejected when the browser sent no type or `application/octet-stream`.
  - Always served as a download with nosniff.
- The Service Desk, ticket detail, desktop and ticket generator refresh themselves on a
  timer; when one of those requests drops, they now retry on the next tick instead of
  throwing an unhandled error.
- Tests: 90/90 (`tests/windows-settings.test.ts` now has 13). Browser checks: Entra
  8/8, Remote Desktop tools 8/8, onboarding 7/7, attachments 6/6. The production build
  is clean.
- **Phase 7 is still not complete.** Open items: a limited employee persona, generic
  driver reinstall, Registry Editor, and `sfc`/`DISM` modeling (see `TOMORROW.md`).

## 2026-11-02 (session 19) — Phase 7 work: Settings app, Windows Update, tray, account expiry

- **Settings app** replaces the "Phase 7" placeholder. It works on a chosen managed device:
  System (specs, rename, restart), Printers & scanners (troubleshooter, cancel all documents),
  Network & internet (adapters, DHCP/static IP with validation and conflict checks, DNS),
  Apps (installed apps, uninstall, Company Portal install with license and group checks),
  Accounts (change your own password, domain join/leave, local users), Windows Security
  (Defender and firewall services, firewall rules, BitLocker) and Windows Update. It has a
  working "Find a setting" search. The `implemented`/`phase` placeholder mechanism and
  `NotImplemented.tsx` are removed.
- **Windows Update simulation** (`DeviceUpdate` model, `src/lib/windowsUpdates.ts`,
  `windowsUpdateService.ts`): scans and installs need the device online, `wuauserv`
  running and updates not paused. Scans set `lastUpdateCheck` (read by Intune
  compliance) and cumulative updates supersede older ones. Installs needing a restart
  finish on restart; the feature update moves the device to 24H2. Each install writes
  event log entries. PowerShell: `Get-WindowsUpdate`, `Install-WindowsUpdate`,
  `Get-HotFix`. New ticket scenario "Windows Update not installing" with check
  `updates_installed`. A restart no longer brings a device with every adapter disabled
  back online.
- **Taskbar tray:** the network flyout measures the real round trip to the simulator
  server; the volume flyout controls the new-ticket chime; the clock flyout is a
  notification center (session history, unread badge) plus a month calendar.
- **AD account expiration and password expiration:** `accountPolicyService` works out
  whether the account can sign in (disabled, locked, expired, or password past the max age
  from the GPO linked to the user's OU). ADUC/Employee Directory get an "Account
  expires" editor and a "Password never expires" toggle. `net user` and `Get-ADUser`
  show the new fields, and `Set-ADAccountExpiration` / `Clear-ADAccountExpiration` are
  added. New scenario "Contractor account expired" with check `account_not_expired`.
- Tests: `tests/windows-settings.test.ts` (5 new); 81/81 pass; build clean.
- Follow-ups listed here at the time (browser checks for Settings/tray/expiry, the
  account-expiry test, Entra features, the remaining consoles, the checklist rewrite)
  were done in session 20, except the Registry Editor (still open).

## 2026-11-02 (session 18) — "Review detailed results" works; session history

- Root cause: `<body>` is `overflow: hidden` for the desktop, so the End Session results
  page couldn't scroll and the inline details the button toggled appeared *below the
  fold*, so the button looked dead. The summary now scrolls in its own `h-dvh` container.
- "Review detailed results" now navigates to `/session/[id]/details`
  (`sessionDetailsService.getSessionDetails`): every ticket's outcome, time to resolve,
  first response, hints (count and deepest level), failed manual attempts, reopens and SLA;
  sortable, searchable, filterable; expand a row for its full chronological history
  (activity, work notes and employee messages, manual and automatic resolution attempts,
  hint reveals). It also has an administrative-actions tab (per-action counts, failures,
  chronological log) and an SLA-by-priority and metrics tab. History is clipped at the
  session's end, so later edits don't change a finished session's record.
- `/sessions` lists every session with links to its summary and details (linked from the
  summary and the workload picker), so completed results stay reviewable.
- Verified: a new service test (76/76) and 14/14 headless-Chrome checks on a production
  build (scroll, button, navigation, row expansion, tabs, phone width, back link, history).

## 2026-11-02 (session 17) — Dev server reachable from other computers on the network

- `npm run dev` now runs `scripts/dev-lan.mjs`: binds `next dev` to `0.0.0.0`, prints the
  Local / Network / Bonjour URLs, and restarts the dev server if the Mac's network
  address changes. `npm run dev:localhost` keeps plain `next dev`.
- `next.config.ts` became a phase function: in the dev phase it adds `allowedDevOrigins`
  = the default-route interface's IPv4 address(es) + the Bonjour `.local` name (+ any
  `MRTA_DEV_ORIGINS` hostnames, wildcard-only entries refused), detected at start by
  `scripts/lan-addresses.mjs`. Builds/production are unchanged. No auth or security
  checks were relaxed; unknown origins still get 403 on dev assets.
- Verified: 4 new unit tests (75/75 total); headless Chrome against the dev server via
  the LAN IP, the Bonjour name and localhost — 10/10 each (auth redirect, login form
  hydrates and navigates, httpOnly SameSite=Lax cookie on the LAN host, authenticated API
  calls, sign-out, zero blocked `/_next` assets); an unrelated `Origin` gets 403. Build
  clean. Not exercised live: the automatic restart on a real Wi-Fi change.

## 2026-11-02 (session 16) — Valid scenario tickets, automatic resolve/close, adaptive workload, sessions & results

- **Every generated ticket is a real, verifiable fault or request.** New centralized
  scenario system (`src/server/scenarios/`): 24 `ScenarioDefinition`s (8 basic, 12
  intermediate, 4 advanced multi-fault), each declaring its category, tier, consoles,
  root cause and valid resolution paths. `generateScenarioTicket()` applies the fault and
  creates the ticket in **one transaction**, then validates the new check inside it — a
  scenario whose check already passes is rejected and rolled back, so a ticket never
  exists without its fault (or vice versa). Busy resources are never reused for a
  second active ticket. The validator moved to `resolutionValidator.ts` and gained
  `password_reset`, `entra_signin_allowed`, `software_installed`, `share_access`
  (exact level — excessive access fails), `bitlocker_key_rotated` and composite
  `a && b` checks; every result now reports per-condition reasons.
- **Ticket integrity migration.** On server start `auditTicketIntegrity()` attaches
  scenario metadata to legacy tickets and **archives (never deletes)** generated tickets
  with no check, unsupported checks, or missing resources, with a recorded reason.
  Seed tickets whose fault couldn't be verified (MFA, Outlook loop, Intune-missing,
  profile, onboarding) were removed from the seed; BitLocker and shared-drive seed
  tickets now use real checks.
- **Software install tickets** name the employee, their own computer, the exact catalog
  app + version, Intune availability, and any license/approval requirement. New
  `SoftwareCatalogApp` table (13 apps, incl. a licensed app, two approval-group apps and
  one not packaged for Intune); `deployApp()` only accepts catalog apps and records
  FAILED with a reason when a requirement is unmet. Licenses can now be assigned/removed
  from Employee Directory > Entra ID (seat-checked).
- **Shared drive tickets** use new `FileShare`/`SharePermission`/`NtfsPermission`
  models (AGDLP on the FS01 file server): effective access = min(share, NTFS) over direct + nested
  groups, with DENY applied. Network Administration has a new **File Shares** tab with
  both ACLs and a "Check effective access" tool.
- **Hints** are composite-aware, scenario-specific, and revealed server-side one level
  at a time (`HintReveal` rows); unrevealed levels are never sent to the browser. Reveal
  counts feed session statistics.
- **Automatic Resolved → Closed.** `ticketLifecycleService.runLifecycleSweep()` runs
  after every non-GET API request (so any console fix resolves its ticket before the
  response returns) and on a 5-second server heartbeat. Passing check → RESOLVED with an
  exact timestamp, a SYSTEM work note listing the satisfied conditions, a
  `ResolutionAttempt`, a toast, and a persisted `autoCloseAt` (+60 s). Closes only if
  the check still passes; recurrence reopens and cancels the closure; manual reopen also
  cancels it; legacy Resolved tickets get a countdown. Transitions are conditional
  updates inside transactions behind a serialized sweep — idempotent, no duplicate
  activity/audit rows. Ticket detail shows a live countdown.
- **Queue.** Default filter is "everything except Closed"; Closed/All/Archived filters;
  priority, category, technician and session filters; one shared comparator
  (`src/lib/ticketOrdering.ts`: Open, Assigned, Reopened, In Progress, Resolved, Pending
  User, Pending Vendor, Closed → priority → oldest) used by `listTicketQueue()` and the UI.
- **Adaptive, server-side arrivals.** Per-session persisted `nextArrivalAt`, computed
  from the difficulty's workload settings and the actionable backlog (fast when empty,
  slower above target, none at the cap). Slots are claimed with a conditional update
  (no double generation); nothing generates while paused or ended. Deterministic per
  session seed (mulberry32).
- **Workload picker after sign-in** (Easy / Medium / Hard with the spec's default table;
  per-difficulty settings editable in Admin Control Panel > Incoming Tickets, replacing
  the old min/max interval). Difficulty also changes scenario complexity via tier weights
  (Easy draws no advanced multi-fault scenarios).
- **Sessions.** `SimulationSession` now has a lifecycle (CREATED/ACTIVE/PAUSED/ENDED),
  difficulty, seed and pause accounting; every ticket belongs to a session; only one
  session can be active (start finalizes the running one under a lock). Service Desk
  shows the session, the next arrival, and Pause/Resume. **Restart Simulation now
  archives instead of deleting** — old tickets and results are kept.
- **End Session** button (left of Sign out) → confirmation → server finalizes the
  session (arrivals stop, end time recorded, stats frozen) → new `/session/[id]` results
  dashboard: score + grade (difficulty-adjusted; sessions under 10 active minutes are not
  graded), stat cards, received-vs-resolved charts, score breakdown, troubleshooting and
  hint usage, SLA, achievements awarded only from data, comparison with previous
  sessions, a per-ticket breakdown, and "Return to sign in".
- **Desktop.** Minimized windows stay mounted (hidden), so every app keeps its page,
  selection, search, filters, tabs, scroll and unsaved input. Taskbar buttons always
  focus/restore — one click, never minimize (the title-bar button still minimizes).
- **Verification.** 71/71 tests (`tests/tickets-and-sessions.test.ts` adds 30 covering
  all 17 + 12 requested items; `tests/helpers/solveTicket.ts` solves every scenario
  through real service functions only); `npm run build` clean; eslint clean; a
  headless-Chrome run against the production build passed 24/24 checks (picker →
  Medium session, ADUC selection survives minimize + one taskbar click, queue order,
  hint reveal, console fix auto-resolves a two-fault ticket, countdown survives a reload,
  the server closes it at 60 s, End Session → summary → sign-in).
- Migration `20261102181311_helpdesk_sessions_and_scenarios`.

## 2026-11-02 (session 15) — Desktop fixes, ADUC search/sort, Restart Simulation, ticket hints, Krish Raval admin

- **Start menu apps now launch.** Root cause: the desktop root closes the Start menu on
  `mousedown`, which unmounted the menu before an item's `click` fired. The menu (and
  the taskbar's Start/search buttons) now stop mousedown propagation; the Start button
  also toggles closed correctly now.
- **One app registry, one launch path.** `appCatalog.ts` (pure metadata + search
  aliases) + `appRegistry.tsx` (icons/render); `launchApp()` is used by desktop icons,
  the Start menu, search results, and ticket hints. Single-instance apps focus/un-minimize.
- **Start menu search** — ranked, case-insensitive, partial/alias matching ("aduc",
  "tickets", "devices"…), ↑/↓/Enter, empty state, resets on reopen.
- **Desktop icons wrap into columns** above the taskbar, recomputed on resize.
- **Windows open maximized** with sensible Restore bounds; taskbar stays visible.
- **ADUC search & sort** — directory-wide or per-OU search on name (either order),
  username, email, employee ID, title, department, OU; sortable columns with A–Z default
  that persist across OUs. Search logic moved into `employeeService.searchEmployees()`.
- **Service Desk > Restart Simulation** (admin-only, confirmed) —
  `simulationService.restartSimulation()`: one transaction deletes all tickets and
  their history and repairs every fault to baseline; post-commit recomputes compliance
  and generates a new batch via `generateTicketBatch()` (covers every scenario type);
  new `SimulationSession` model gives each run a unique code. Org data is preserved.
  A process lock pauses the background generator during a restart. Migration
  `20261102170142_simulation_sessions`.
- **Ticket hints** — `ticketHintService.getTicketHints()` builds 3-level, ticket-specific
  hints from each `resolutionCheck` and live state; `GET /api/tickets/[id]/hints`;
  collapsed-by-default panel with "Open <tool>" and KB article links.
- **Enable BitLocker** device action + `Enable-BitLocker`/`Get-BitLockerVolume` cmdlets,
  so the encryption compliance fault has a non-destructive fix the hints can point to.
- **Primary administrator is Krish Raval (`kraval`).** Password comes from
  `MRTA_ADMIN_PASSWORD` in the gitignored `.env` (never committed), bcrypt-hashed by the
  seed and `npm run db:migrate-admin`; the server also migrates a legacy `admin` row in
  place on startup (same id — tickets/audit/bookmarks kept, historical display names
  rewritten, old sessions signed out). Krish Raval also gets an Employee record.
- **Security fix found along the way:** `GET /api/tickets/[id]` and the assign response
  were returning the assigned technician's full Operator row including `passwordHash`;
  both now select only safe fields.
- **Verification:** `npm test` 41/41 (27 existing + 14 new in
  `tests/simulator-improvements.test.ts`; test files now run serially since they share
  one SQLite DB), stable across repeated runs; `npm run build` and eslint clean. Live
  over HTTP: kraval/new password → 200, legacy `admin`/old password → 401; restart as
  technician → 403, unconfirmed → 400, confirmed → new session. Headless Chrome driven
  over the DevTools protocol with real mouse/keyboard events: 32/32 checks (icon wrapping
  at five viewport sizes, launching all 16 Start menu apps, search + keyboard, maximize/
  restore, restart dialog, hints reveal, ADUC search/sort).

## 2026-10-30 (session 14) — Context menus: real right-click actions, no new logic

- **New reusable `ContextMenu` component** (`src/components/shared/ContextMenu.tsx`)
  — dismisses on outside click or Escape, matches the app's existing floating-overlay
  styling/z-index conventions. This was previously deliberately deferred (per
  `CHECKLIST.md` section 17) specifically to avoid a half-built menu with decorative
  items, which this project's rules treat as worse than not having one at all.
- Wired into exactly the two examples the spec itself names: right-click a Service
  Desk ticket row for "Assign to me"/"Resolve," and right-click an Intune device row
  for "Sync"/"Restart." Every item calls the identical API endpoint its existing
  toolbar-button equivalent already uses (`PATCH /api/tickets/[id]`,
  `POST /api/devices/[id]/actions`, including Sync's simulated latency/failure) — no
  new service logic, no new code path. "Assign to me" is disabled when already
  assigned; "Resolve" is disabled when already resolved/closed.
- Build and lint clean (27/27 tests unaffected — this is UI composition over
  already-tested endpoints, not new business logic). No browser automation tool was
  available in this environment to visually confirm the right-click interaction
  itself; verification here is type-checking, a full code-path review confirming
  each menu item targets the same already-live-verified endpoint its button
  equivalent uses, and the underlying endpoints' own live verification earlier this
  session.

## 2026-10-30 (session 13) — Knowledge Base: all 22 "padding" articles rewritten at full depth

- Replaced the lighter padding template (title/category/symptoms/procedure/expected-
  results only) with 22 fully hand-written articles at the same depth as the
  original 32 — prerequisites, commands, expected results, alternatives, and
  escalation criteria, matching real Windows/Microsoft 365/line-of-business
  procedures.
- **Found and fixed a real bug while doing this**: the old template cycled a
  20-topic list via `% padTopics.length` to fill 22 slots, so 2 topics silently
  repeated with identical titles and content once the slot count exceeded the topic
  count. Verified via a direct query: 0 duplicate titles across all 54 articles now
  (there were 2 before).
- Two of the new articles ("Joining a computer to the domain," "Configuring Windows
  Firewall rules for a line-of-business app") specifically ground themselves in this
  session's own new features (domain join/removal, firewall rules) rather than
  generic text.
- Verified live via the Knowledge Base API. Tests unaffected (27/27 passing, no new
  test needed — this is content, not interactive behavior). Build and lint clean.

## 2026-10-30 (session 12) — Individual Windows Firewall rules: a new FirewallRule model

- **New `FirewallRule` model** scoped to `Device`, distinct from the firewall
  *service* (`MpsSvc`, already modeled on `DeviceService` — that only controls
  whether the whole firewall engine is running). Every managed device is seeded
  with 3 realistic baseline rules (DNS outbound allow, ICMP echo-request inbound
  block, RDP inbound allow).
- **`Get-NetFirewallRule`, `Enable-NetFirewallRule`/`Disable-NetFirewallRule`, and
  `New-NetFirewallRule`** (`firewallService.ts`, wired into `commandService.ts`) now
  operate on real rows. Remote Desktop's session view also gained a "Windows
  Defender Firewall" tab (new `/api/devices/[id]/firewall-rules/[ruleId]` PATCH
  route) with the same enable/disable toggle pattern as the existing Services tab —
  this is the first new gap closed this backlog pass that got a GUI surface as well
  as a terminal one.
- **New resolution check**: `firewall_rule_disabled:<deviceId>:<ruleName>`. A new
  seeded ticket (line-of-business billing terminal software that can't reach its
  server) adds an over-broad inbound block rule on port 8080 as its real fault —
  resolving requires disabling that specific rule, not the firewall service itself.
- Verified live: `Get-NetFirewallRule` showed the block rule enabled, resolving
  failed with "is still enabled", disabling it via the terminal then resolving
  succeeded; the GUI PATCH route toggled a rule independently and correctly.
- Test count: 26 → **27/27 passing**. Build and lint clean.

## 2026-10-30 (session 11) — Local users/groups: a new LocalUser model, real terminal commands

- **New `LocalUser` model** (`prisma/schema.prisma`, scoped to `Device`, cascade-
  deleted with it), separate from the AD-backed `Employee` model — mirrors how real
  Windows machines have local SAM accounts independent of domain identity. Every
  managed device is seeded with its built-in accounts (`Administrator`,
  `DefaultAccount`, `Guest` — disabled, matching modern Windows defaults) plus a
  break-glass `localadmin` account (enabled, local admin).
- **`Get-LocalUser`, `Enable-LocalUser`/`Disable-LocalUser`, and
  `net localgroup administrators [<user> /add|/delete]`** (`localUserService.ts`,
  wired into `commandService.ts`) now operate on real rows instead of returning an
  honest "not modeled" message — the previous, correct-but-limited behavior.
- **New resolution check**: `local_user_enabled:<deviceId>:<username>`. A new seeded
  ticket ("Local admin account disabled on field device") disables the seeded
  `localadmin` account as its real fault; resolving requires actually running
  `Enable-LocalUser` against it.
- Verified live via the terminal API: `Get-LocalUser` showed all accounts disabled,
  resolving the ticket without fixing it failed with "Local account 'localadmin' is
  still disabled", `Enable-LocalUser -Name localadmin` then resolving succeeded;
  `net localgroup administrators` listed/added members correctly.
- Test count: 25 → **26/26 passing**. Build and lint clean.

## 2026-10-30 (session 10) — Domain join/removal as a real interactive action

- **`deviceService.setDomainJoined()`** + Intune Device Detail "Join Domain"/"Remove
  from Domain" buttons. Removing a device from the domain genuinely blocks domain
  account authentication on it — mirrors the real "trust relationship... failed"
  symptom.
- **New resolution check**: `domain_joined:<deviceId>` added to `validateResolution()`.
  The seeded "Domain trust relationship failure on workstation" ticket was upgraded
  from a cosmetic `onlineStatus: UNKNOWN` fault (no automated check) to the real
  `domainJoined: false` fault with this new check — resolving it now requires
  actually rejoining the domain, not just a status change.
- Verified live: resolving the seeded ticket without fixing anything failed with
  "<prefix>-DT0100 is not currently joined to the domain"; clicking "Join Domain" then
  resolving succeeded.
- Test count: 24 → **25/25 passing**. Build and lint clean.

## 2026-10-30 (session 9) — TOMORROW.md backlog: window snapping, shortcuts, GPO fix, sync latency, software install/uninstall

Continuation of session 8's "resume and finish everything" instruction. Worked through
`TOMORROW.md`'s prioritized remainder rather than stopping after the ticket generator.

- **GPO-to-Computers-OU linking gap fixed** — "Default Domain Password Policy" and
  "Windows Update Ring - Pilot" are now also linked to the `Computers` OU in
  `prisma/seed.ts` (they're computer-targeted settings in real AD, not just
  user/department settings), so `gpupdate /force` on a real seeded computer now
  correctly reports linked GPOs instead of (correctly but unhelpfully) reporting none.
  Verified via a direct query after reseeding.
- **Window snapping** — dragging a window's title bar to the left/right/top screen
  edge shows a live blue preview and snaps to half/half/full on release
  (`windowStore.ts`'s `snapZoneForPointer`/`rectForSnapZone`/`snapWindow`); restore
  reuses the same `prevBounds` mechanism un-maximizing already used.
- **More keyboard shortcuts** — Ctrl+Alt+Arrow snaps/minimizes the focused window
  (mirrors Win+Arrow), Ctrl+Alt+Space toggles the Start Menu; both chosen because
  neither is reserved by major browsers.
- **Simulated sync latency/failure** — manual Entra sync and Intune device sync now
  take 0.5-1.6s and fail ~8% of the time (`src/lib/simulatedLatency.ts`), applied at
  the API route boundary (never inside `syncToEntra()`/`syncDevice()` themselves,
  which transactional callers and the ticket generator depend on succeeding
  unconditionally). A failure mutates no state and logs to the audit trail with
  `success: false`. Verified live: 20 consecutive syncs showed real latency and 3
  simulated failures with clean error responses.
- **Software install/uninstall as a real interactive action** — Intune's Device
  Detail gained a "Deploy app" picker (7-app catalog) and a per-row Uninstall button.
  `deviceService.deployApp()` creates a genuine `SoftwareInstallation` row (rejecting
  a duplicate install of an already-present app), with the terminal
  `SUCCEEDED`/`FAILED` status decided by the API route's simulated deployment
  latency/failure (~12%) the same way manual sync is; `uninstallApp()` removes the
  row entirely. Seed now gives every managed device a realistic baseline (Microsoft
  365 + Chrome + one of Zoom/Slack/Acrobat). Verified live (deploy, duplicate-install
  rejection, uninstall) and covered by a new test.
- Test count: 23 → **24/24 passing**. Build and lint clean throughout. `CHECKLIST.md`
  and `TOMORROW.md` updated item-by-item as each gap closed; Final Expectations
  (section 22) rewritten to reflect the narrower remainder.

## 2026-10-30 (session 8) — Background ticket generator: realistic situational tickets arrive on their own

- **New capability, requested directly**: the Service Desk no longer only receives
  tickets a technician types in — `src/server/services/ticketGeneratorService.ts`
  defines 9 weighted scenarios (account lockout, device dropped offline, DNS
  misconfigured, print spooler stopped, device compliance drift across
  encryption/Defender/firewall, printer offline, hardware failure needing a real
  replacement asset, plus two judgment-call access/software requests). Each one
  **applies its fault through the exact same service functions an admin action would
  use** (`setNetworkAdapter`, `setServiceStatus`, `syncDevice`, `markAssetInRepair`,
  etc. — never a parallel/fake code path) before creating the ticket, so its
  `resolutionCheck` points at state that is genuinely broken, not decorative.
  Priority auto-escalates one notch for VIP job titles (`applyVipEscalation`).
- **Background scheduler** (`src/lib/ticketGeneratorScheduler.ts`), started once from
  `src/instrumentation.ts` (Next's server-start hook) — a self-rescheduling
  `setTimeout` loop, randomized within a configurable interval (default 3–7 min),
  persisted in a new singleton `TicketGeneratorState` row so an admin's enable/
  interval choice survives a restart. Guarded against double-starting (dev-mode
  reloads) and against tests accidentally spinning up a live timer (`scheduleNext()`
  no-ops unless the scheduler was actually started).
- **New pseudo-operator** `system.monitor` (`Operator.isSystem = true`) is the actor
  for every auto-generated ticket/fault — never a real login, filtered out of
  `listOperators()` and guarded against role-change/delete even by ID.
- **Admin Control Panel → "Incoming Tickets" tab**: enable/disable, interval
  (minutes), live stats (total generated, last-generated time), and a "Generate
  ticket now" manual trigger for demos. New routes: `GET`/`PATCH
  /api/admin/ticket-generator`, `POST /api/admin/ticket-generator/generate-now`.
- **`Ticket.source`** (new column, default `"MANUAL"`) records how a ticket arrived
  (PHONE, SELF_SERVICE_PORTAL, EMAIL, WALK_IN, MONITORING_ALERT, or MANUAL) — shown as
  a column in Service Desk and a field in the ticket detail view.
- **Desktop-wide "new ticket" toast**: `Desktop.tsx` polls `/api/tickets?status=NEW`
  every 25s independent of whether Service Desk is open, so a ticket arriving while
  the technician is in Intune or the terminal still surfaces immediately (P1s use the
  error-toned toast). Service Desk itself also polls every 20s while open.
- **Verified live**: triggered "Generate ticket now" against the running server,
  confirmed the affected device was genuinely offline (`ethernetEnabled`/
  `wifiEnabled` both false, `onlineStatus: OFFLINE`), confirmed `PATCH .../tickets/:id
  {status: RESOLVED}` was rejected with the real reason before fixing the adapter,
  then succeeded immediately after — then separately observed the background
  scheduler fire *on its own* (a second ticket appeared with no manual trigger)
  within its startup window.
- Migration: `20261030214622_ticket_generator_and_source` (`Operator.isSystem`,
  `Ticket.source`, new `TicketGeneratorState` model). Seed script creates the
  `system.monitor` operator and the default generator state row.
- Test count: 21 → **23/23 passing** — one test exercises the generator directly
  (asserts the fault is real: resolution fails before the fix, a repair helper
  reverses the exact fault kind by `resolutionCheck` prefix, then resolution
  succeeds), one exercises the admin controls (enable/disable/interval persistence,
  manual trigger, then restores the original settings so the test doesn't leave the
  shared dev database's generator config altered). Build clean, lint clean (0
  warnings with `--max-warnings=0`).
- `CHECKLIST.md` section 7 (Enterprise Ticketing System) updated; `CLAUDE.md` gained
  a new "The ticket generator" architecture section alongside the existing
  resolution-validation and Intune compliance engine sections; `TOMORROW.md`'s
  "what's already done" list updated.

## 2026-10-30 (session 7) — Phase 7 (substantial): Admin Control Panel, transactions, a keyboard shortcut

- **Administrator Control Panel** (`AdminControlPanelApp.tsx`, admin-only — shows an
  explicit access-denied message to a technician): **Operator Accounts** (create/
  promote/demote/delete real login accounts, with guards against an admin demoting or
  deleting their own signed-in account — verified live), **Enroll Device** (creates a
  real domain-joined, Intune-enrolled computer with the standard service set), **Reset
  Organization** (see below). New `operatorService.ts`; `deviceService.createDevice()`.
- **"Reset Organization" verified live, carefully** — `POST /api/admin/reset-organization`
  shells out to the real `prisma/seed.ts` (no duplicate reset logic). Confirmed: ran in
  ~2 seconds, the triggering admin's session was rejected immediately afterward (since
  the seed script wipes Operator/Session tables), a test operator account created
  moments earlier was gone, and the original seeded `admin`/`Admin123!` credentials
  worked again against the fresh, deterministic 156-employee baseline.
- **`prisma.$transaction` wrapping on the highest-risk multi-write service functions** —
  closes the technical debt item flagged since session 1. `employeeService.ts`'s
  `createEmployee`/`setAdEnabled` (employee row + Entra sync) and every function in
  `assetService.ts` (asset row + maintenance-log entry) are now atomic; a crash
  mid-sequence can no longer leave domain state and its dependent record disagreeing.
  Audit-log writes deliberately remain outside the transaction boundary (best-effort
  telemetry, not core domain state).
- **One real keyboard shortcut**: Escape closes the Start Menu, or the focused window
  if the Start Menu is already closed and focus isn't inside a form field. Deliberately
  didn't attempt Ctrl/Cmd+W or Alt+Tab-style shortcuts, which browsers reserve and
  can't reliably hand to a page's JavaScript.
- Test count: 21 → **21/21 passing** (no new automated tests this session — the
  Admin Control Panel's riskiest action, organization reset, was verified live instead,
  since it's inherently destructive and awkward to safely re-run inside the shared test
  DB; the transaction wrapping is implicitly covered by all existing tests that
  exercise `createEmployee`/`setAdEnabled`/asset lifecycle functions, which still pass).
  Build clean, lint clean.
- `CHECKLIST.md` given a full pass: sections 3, 16, 17, 18 rewritten, phase-status
  summary and Final Expectations updated to reflect that **all 7 original phases have
  reached a genuinely functional state** and all 10 acceptance tests pass.
  `TOMORROW.md` fully rewritten (the old version assumed only Phase 1 was done) to list
  the real, narrower remainder: UI polish (context menus, window snapping), a few
  deeper modeling gaps (local users/groups, individual firewall rules, software
  deployment initiation), and genuinely optional larger items (async job queue,
  Postgres migration) — none of which block any spec acceptance criterion.

## 2026-10-30 (session 6) — Phase 6 complete: Knowledge Base browser + working Training mode

- **Knowledge Base app** (`KnowledgeBaseApp.tsx` + `ArticleDetail.tsx` +
  `NewArticleModal.tsx`): search, category filter, "bookmarked only" filter, full
  detail view, admin-gated create/edit/delete, per-operator bookmarking. New
  `knowledgeService.ts` backs all of it.
- **Ticket ↔ KB integration**: a reusable `ArticlePicker.tsx` lets a technician link an
  article directly from a ticket's detail view (chip list, removable); a **"Convert
  resolution to draft article"** button appears on any Resolved/Closed ticket and
  pre-fills a new draft `KnowledgeArticle` from that ticket's description, resolution
  notes, and full activity log — exactly the spec's "convert successful ticket
  resolutions into draft knowledge base articles" feature.
- **Training mode** (`TrainingApp.tsx` + `trainingService.ts`): a real gameplay loop,
  not a stub. New `TrainingAttempt` model persists every attempt (score, pass/fail,
  rubric breakdown) across refreshes. All three seeded scenarios are now linked to
  **real tickets** (found by resolution-check type at seed time, not hardcoded IDs).
  **Scoring reuses the exact same `validateResolution()` the Service Desk enforces** —
  deliberately no separate, softer "training" judgment of whether a fix was real. The
  rubric is a simple weighted checklist (root cause resolved 50 pts, work notes
  documented 30 pts, not left reopened 20 pts; 70+ passes), matching the project's own
  guidance to avoid a heuristic/ML scoring system.
- **Verified live end-to-end**: scored a fresh "Account Lockout Triage" attempt at
  20/100 (failing) before touching anything, then did the real work (unlocked the
  account, added a work note, resolved the ticket), started a new attempt, and scored
  100/100 (passing) — proving the rubric genuinely tracks real system state rather than
  granting credit for just "starting" or "finishing" a scenario.
- Test count: 19 → **21/21 passing**. Build clean, lint clean.
- `CHECKLIST.md` updated: sections 13 and 14 rewritten (both now ✅); Phase 6 marked ✅
  complete. **All 7 original phases have now reached at least a genuinely functional
  state** — see `TOMORROW.md` for the remaining Phase 7 polish items (admin
  fault-injection panel, `prisma.$transaction` wrapping, keyboard shortcuts/window
  snapping, simulated async sync delays).

## 2026-10-30 (session 5) — Phase 5 complete: Terminal, Network Admin, Printer Management — all 10 acceptance tests now pass

- **PowerShell/CMD terminal** (`TerminalApp.tsx`, `@xterm/xterm` + `@xterm/addon-fit`):
  a real xterm.js terminal (not a decorative text box) wired to a genuine command
  parser (`src/server/services/commandService.ts`, ~450 lines). Every command that
  mutates state calls the exact same service function the GUI consoles use —
  `Unlock-ADAccount` calls `unlockAdAccount()`, `Start-Service` calls
  `setServiceStatus()`, etc. — so there's one source of truth for what an action does.
  **Every command listed in the original spec is implemented**: `ipconfig` (all 4
  flag variants), `ping`, `tracert`, `nslookup`, `hostname`, `whoami`, `systeminfo`,
  `gpupdate /force`, `gpresult /r`, `net user`/`localgroup`/`use`, `netstat -ano`,
  `tasklist`, `taskkill`, `sfc /scannow`, `DISM /Online /Cleanup-Image /RestoreHealth`,
  `Get-Service`/`Start-Service`/`Stop-Service`/`Restart-Service`, `Get-Process`,
  `Get-NetAdapter`/`Enable-NetAdapter`/`Disable-NetAdapter`, `Get-NetIPConfiguration`,
  `Get-ComputerInfo`, `Get-EventLog`/`Get-WinEvent`, `Get-ADUser`, `Set-ADUser`,
  `Unlock-ADAccount`, `Disable-ADAccount`/`Enable-ADAccount`, `Get-ADGroup`,
  `Get-ADGroupMember`, `Add-ADGroupMember`/`Remove-ADGroupMember`, `Get-MgUser`,
  `Get-MgDevice`, `Get-LocalUser` (honest "not modeled" response), `Get-Printer`,
  `Get-PrintJob`, `Restart-Computer`, `Test-Connection`, `Test-NetConnection`. Added a
  `Connect-Computer <hostname>` / `Disconnect-Computer` convenience pair (not a real
  cmdlet — stands in for `Enter-PSSession`/`-ComputerName`) so device-scoped commands
  know which machine they're targeting.
- **Network Administration console** (`NetworkAdminApp.tsx`): browses all 20
  `NetworkResource` rows grouped by type, with a real admin-only "simulate outage"
  toggle (`networkService.ts`). `ping`/`nslookup`/`tracert`/`Test-NetConnection` in the
  terminal genuinely consult this inventory and the target device's real state.
- **Printer Management console** (`PrinterManagementApp.tsx`): Clear Queue, Restart
  Spooler, Bring Online/Take Offline, Reinstall Driver — all real
  (`printerService.ts`), closing both seeded broken-printer scenarios end-to-end.
- **Acceptance Test 6 closed — and with it, all 10 acceptance tests now pass.**
  Verified live reproducing the spec's own example verbatim: `Get-ADUser -Identity
  <u> -Properties LockedOut` → `Unlock-ADAccount -Identity <u>` → re-running the first
  command shows `LockedOut: false`. Covered by an automated test using that exact
  scenario.
- Honest gap documented (not hidden): seeded `Device` rows live in the `Computers` OU,
  which most GPOs aren't linked to, so `gpupdate /force` on a real computer often
  correctly reports no applicable GPOs — a real AD-design nuance, not a bug, but noted
  in `CHECKLIST.md` section 11 as worth revisiting if GPO-driven computer settings
  become more central later.
- Test count: 14 → **19/19 passing**. Build clean, lint clean.
- `CHECKLIST.md` updated: sections 3, 10, 11, 12 rewritten; acceptance test table now
  shows **10/10 passing**; Phase 5 marked ✅ complete.

## 2026-10-30 (session 4) — Phase 4 complete: Intune Admin Center & Remote Desktop

- **Schema addition**: `Device.lastUpdateCheck` (DateTime?) and `Device.retired`
  (Boolean) — migration `20261030161545_device_update_check_and_retired`. Added a
  `MpsSvc` (Windows Defender Firewall) service row to every seeded device so the
  firewall policy check has something real to evaluate.
- **The real Intune policy-evaluation engine** (`deviceService.ts`,
  `evaluateDeviceCompliance()`): determines which `ConfigurationPolicy` rows actually
  apply to a device via group-based assignment matching, evaluates each one against
  genuine device/service state, and returns a full reasoned breakdown. The seed script
  now computes every device's `complianceStatus` through this same engine instead of
  hand-labeling it (143 compliant / 1 noncompliant / 1 not-evaluated, deterministic).
- **Intune Admin Center UI** (`IntuneApp.tsx`, 2 tabs): Devices (list/filter/detail with
  Sync/Restart/Rename/Retire/Wipe/Delete/Reset-Passcode/Rotate-BitLocker actions, a
  live policy-compliance breakdown after Sync, BitLocker key reveal toggle) and
  Configuration Policies (`PoliciesPanel.tsx`: create, and edit any policy's JSON
  settings — the real lever behind Acceptance Test 7).
- **Remote Desktop Connection app** (`RemoteDesktopApp.tsx`): a connection dialog
  (`DevicePicker.tsx`) leading into `RemoteSession.tsx` — a visually distinct "remote
  session" (not the admin's own desktop) with working Network Connections (DNS editor +
  simulated `Test-NetConnection`), Device Manager (per-adapter enable/disable), Services
  (start/stop any service), and Event Viewer tabs, all scoped to one real device's state.
- **New service functions**: `deviceService.ts` (`syncDevice`, `restartDevice`,
  `renameDevice`, `retireDevice`, `wipeDevice`, `deleteDevice`, `resetDevicePasscode`,
  `rotateBitlockerKey`, `setNetworkAdapter`, `setServiceStatus`), `policyService.ts`
  (`createPolicy`, `updatePolicySettings`, `deletePolicy`).
- **Acceptance Tests 4, 5, and 7 all verified live end-to-end and closed**:
  - Test 4: disabled device → `device_online:` check failed → re-enabled Ethernet via
    the Remote Desktop Device Manager tab → check passed → ticket resolved.
  - Test 5: stopped Print Spooler → `service_running:` check failed → restarted via the
    Remote Desktop Services tab → check passed → ticket resolved.
  - Test 7: edited the seeded BitLocker policy's `requireEncryption` to `false`,
    re-synced the noncompliant test device, watched that specific check flip — while the
    independent "Device Compliance" policy (which also checks encryption) correctly
    kept the device NONCOMPLIANT until edited too, proving genuinely independent
    per-policy evaluation, not a single global flag.
- **Process lesson applied this session**: discovered `pkill -f "next start"` doesn't
  match after the process execs into `next-server` (the pattern only matches the
  pre-exec argv), so a stale server survived a "restart" and the real new one failed
  silently with `EADDRINUSE` while curl kept hitting the old build. Now killing by PID
  (via `lsof -i :PORT`) instead of a fragile `pkill -f` pattern.
- Test count: 10 → **14/14 passing**. Build clean, lint clean.
- `CHECKLIST.md` updated: sections 6 and 9 rewritten; acceptance test table now shows
  **9/10 passing** (only Test 6, which needs the terminal, remains); Phase 4 marked ✅.

## 2026-10-30 (session 3) — Phase 3 complete: Active Directory & Entra ID consoles

- **Active Directory console** (`ActiveDirectoryApp.tsx`, 3 tabs):
  - **Organizational Units & Computers**: recursive OU tree (built client-side from the
    flat `OrganizationalUnit` list), scoped employee + computer lists per OU, a real
    `gpupdate /force` button that reads actual `GPOLink` rows for that OU (+ its parent)
    and reports which GPOs genuinely apply.
  - **Security Groups**: list/search, detail view with members + nested group
    relationships, add/remove member (reuses the `EmployeePicker` from Phase 2), create
    new group. Backed by new `src/server/services/groupService.ts`.
  - **Group Policy**: list GPOs, pretty-printed settings viewer, link/unlink to any OU,
    create new GPO. Backed by new `src/server/services/gpoService.ts`.
- **Entra ID Admin Center** (`EntraIdApp.tsx`, 3 tabs): Users (reuses `EmployeeDetail`),
  Sign-in Logs (new filterable browser, `GET /api/sign-in-logs`), Security (MFA-gap and
  Conditional-Access-blocked triage lists).
- **New real Entra actions** added to `employeeService.ts` and wired into
  `EmployeeDetail`'s Entra tab (shared by both apps): manual "Sync Now"
  (`manualEntraSync`), "Require MFA Re-registration" / "Mark MFA Registered"
  (`setMfaRegistered`), "Block/Unblock Sign-in" (`setSignInBlocked`), and a dedicated
  "Move to OU" control (`moveToOU`) with its own audit message.
- **New API routes**: `/api/devices`, `/api/devices/[id]`, `/api/groups/[id]`,
  `/api/groups/[id]/members`, `/api/gpos`, `/api/gpos/[id]/links`,
  `/api/ous/[id]/gpupdate`, `/api/sign-in-logs`; extended `/api/employees` with an
  `organizationalUnitId` filter.
- **Bug fixed during verification**: `/api/employees?organizationalUnitId=` appeared to
  not filter at all during a live curl walkthrough — turned out to be a stale `next
  start` process serving a build from before a later lint fix, not a code bug. Lesson
  re-confirmed: always rebuild and restart the verification server after any edit, even
  a lint-only one, before trusting a live test.
- Test count: 6 → **10/10 passing** (added OU move, group add/remove/duplicate-reject,
  GPO create/link/unlink/gpupdate, and Entra sync/MFA/Conditional-Access tests). Build
  clean, lint clean.
- `CHECKLIST.md` updated: sections 4 and 5 substantially rewritten; Phase 3 marked ✅
  complete.

## 2026-10-30 (session 2) — Phase 2 complete: Asset Management + New Ticket form

- **Asset Management app** (`src/components/apps/asset-management/`): list with
  category/status filters + search, detail view with maintenance history and related
  tickets, and five real lifecycle actions (check-out, check-in, transfer, retire,
  send-for-repair/repair-complete). New `src/server/services/assetService.ts` backs all
  of it — every action writes a real `AssetMaintenanceEvent` row and an `AuditEvent`.
- **New Ticket form** in the Service Desk app (`NewTicketModal.tsx`) — tickets can now
  be created from the UI, not just the seed script.
- **Reusable `EmployeePicker`** component (debounced search against `/api/employees`) —
  used by both the asset check-out/transfer flow and the new ticket form.
- **Acceptance Test 3 now passes**: verified live (checked out a spare `IN_STORAGE`
  laptop to the employee holding the seeded `IN_REPAIR` failed laptop, confirmed the
  ticket's `asset_assigned:<employeeId>` resolution check flips from fail to pass, then
  resolved the ticket) and covered by a new automated test.
- Test count: 5 → **6/6 passing**. Build clean, lint clean.
- `CHECKLIST.md` updated: Phase 2 now marked ✅ complete; Scenario B (section 15) now ✅;
  Acceptance Test 3 now ✅ (6/10 passing overall).

## 2026-10-29/30 (session 1) — Phase 1 complete, Phase 2 (ticketing) started

- Project scaffolded (Next.js 16 + TypeScript + Tailwind v4 + Prisma 6 + SQLite).
- Node 22 installed manually on the development machine (outside a package manager).
- Full `prisma/schema.prisma` written covering all 22 spec sections up front.
- Auth (bcrypt + signed session cookie), Windows-11-style desktop shell (window
  manager, taskbar, Start menu), Employee Directory (full AD/Entra CRUD + sync rule),
  Service Desk (tickets + the resolution-validation engine that blocks fake-resolving),
  Audit Log app.
- Deterministic seed script: 156 employees, 249 assets, 144 devices, 20 printers, 20
  network resources, 25 security groups, 17 OUs, 48 tickets, 55 KB articles, 5 GPOs, 7
  Intune policies, 3 training scenario stubs.
- 5 automated tests covering acceptance tests 1, 2, 9, 10 + seed integrity. Build/lint
  clean. First git commit (`2a85f25`).
- `CLAUDE.md`, `CHECKLIST.md`, `TOMORROW.md` written for session handoff.
