# Accounts, guest demos and data retention

Spring backend only (`MRTA_BACKEND=legacy` has a single local login and none of this). Added 2026-12-02, Flyway V12.

There are three kinds of platform identity, and none of them is a simulated account:

| | Registered trainee | Guest demo | Platform Administrator |
|---|---|---|---|
| Created by | "Create Account" (email + password) | "Try Guest Demo" (no details) | promoting a registered account (`run-tool.sh grant-platform-admin`) |
| Environment | one private environment, cloned from the current baseline | one private environment, cloned from the current baseline | like a trainee |
| Signs in with | email + password | nothing: signed in on the spot, straight into the simulator | email + password |
| Deleted | after 7 consecutive days without qualifying activity, or on request | 24 hours after creation, or on request ("End the demo now") | never automatically |

Simulated accounts (the organization's administrator, technicians, employees) live inside one environment and are a
separate login on `/login`. A platform account never becomes a simulated one, and a guest or trainee is never a
Platform Administrator. No account is shared: every registration and every guest demo is its own account, environment
and session.

## 1. Registration and sign-in

Unchanged from the migration and listed for completeness: unique address (case-insensitive, among live accounts),
email verification (`MRTA_REQUIRE_VERIFIED_EMAIL`), bcrypt passwords of at least 12 characters, password reset,
rate-limited sign-up and sign-in, account deletion with the password and the word DELETE. New:

- A new registration is under the inactivity policy from the start (`retention_applies_from`), and registering counts
  as its first activity.
- A successful interactive sign-in records activity in the same transaction as the credential check, holding the
  account row's lock. An account whose automatic deletion has started can't sign in.

## 2. Sessions

| | |
|---|---|
| Storage | PostgreSQL (`spring_session`, `spring_session_attributes`; Spring Session JDBC). A backend restart or redeploy no longer signs anyone out. |
| Cookie | `MRTA_PLATFORM_SESSION`: HttpOnly, SameSite=Lax, `Secure` in production (`MRTA_SECURE_COOKIES` / the `prod` profile), persistent for 7 days (`Max-Age=604800`). |
| Absolute limit | 7 days after sign-in, however active (`MRTA_SESSION_MAX_AGE`, at most `P7D`); the idle limit is also 7 days. A guest's session ends at the guest's expiry. |
| Revocation | sign-out; a password change or reset (other sessions); disabling or deleting the account; the inactivity cleanup. Each bumps `session_epoch`, which every session re-checks (10 s), and deletion also removes the stored sessions (indexed by account id, never by address). |
| Scope | a session only reaches environments its account owns (unchanged ownership checks, RLS). |

An expired or revoked session is only a session ending: it never counts against the account and never deletes
anything.

## 3. Guest demo

"Try Guest Demo" is on the public landing page (`/` → `/platform/login`) and on `/platform/register`. One click:

1. The browser asks for a challenge (`POST /api/v1/guest/challenge`) and solves a small proof of work (SHA-256 with 18
   leading zero bits, about a second; `GuestChallenges.java`, `GuestDemoButton.tsx`). Challenges are signed, valid 5
   minutes, and accepted once.
2. `POST /api/v1/guest/start` checks the limits, creates a GUEST account (`guest-<uuid>@guest.invalid`, no usable
   password, `expires_at` = now + 24 h), provisions its environment from the newest Northstar baseline, gives that
   environment's simulated administrator a random password, signs this browser into both the platform session and the
   simulated administrator, and opens `/desktop`.
3. The guest sees "Guest environments are temporary and are automatically deleted after 24 hours." on the sign-in and
   registration pages, as a small dismissible notice on the desktop, and on its platform page, which is marked GUEST
   and offers "Create a free account" and "End the demo now".

A guest can use its whole simulator. It can't (refused with 403 `guest_restricted` by `GuestRestrictionFilter`, and
hidden in the UI): create, delete or customize environments; create, rename, restore or delete snapshots; reset;
change account settings or a password; use platform administration. A guest can't sign in with a password (it has
none), is never listed among accounts, and can't be promoted. Another guest's or trainee's environment answers 404.

### Getting back into the simulator (no password, ever)

A guest never sees or needs the demo administrator's password. If it signs out of the simulated organization (or
disables or locks that administrator inside the simulator), the simulator sign-in page (`/login`) shows "Continue as
the demo administrator", and the guest's platform page has "Open the simulator": one click,
`POST /api/v1/guest/resume-simulator`, which:

- works only for a signed-in GUEST (a trainee gets 403, nobody signed in 401), and only on the environment that guest
  owns (the normal ownership check; there is no environment parameter to tamper with);
- gives that administrator a fresh random password through the normal audited path (`SIM_ADMIN_PASSWORD_SET`;
  re-enabling it if it was disabled), and signs this browser in with it; the password is never sent to the browser;
- is limited to 30 times an hour per guest.

If the guest archived or offboarded the administrator itself, the answer is 409 "End the demo and start a new one".
The simulated-administrator password form is not shown to guests.

### Resource protection (sized for a small server, such as an Oracle Cloud Always Free VM)

| Limit | Default | Setting |
|---|---|---|
| Live guest demos at once | 20 | `MRTA_GUESTS_MAX_ACTIVE` |
| Demos per client address per hour | 3 (30 in the local dev compose, where every browser shares the Next.js server's address) | `MRTA_GUESTS_PER_ADDRESS_PER_HOUR` |
| Demos per hour, everyone | 30 | `MRTA_GUESTS_GLOBAL_PER_HOUR` |
| Database size ceiling (no new demos above it) | 10 GiB | `MRTA_GUESTS_MAX_DATABASE_BYTES` (0 = none) |
| Demos being created at the same moment | 2 | `MRTA_GUESTS_MAX_CONCURRENT` |
| Proof of work | 18 bits | `MRTA_GUESTS_POW_BITS` |
| Guest snapshots | none (refused) | — |
| Off switch | on | `MRTA_GUESTS_ENABLED` |

At any capacity limit the answer is the same 503 "The guest demo is busy right now…", with no counts, so nothing tells
a visitor how many people are using the site. Only the per-address limit says it's about this visitor (429). The hourly
counts come from the platform audit log, so they survive restarts. Client addresses are real in production because
Caddy sends `/api/v1/*` straight to Spring with `X-Forwarded-For`.

### Expiry

The account cleanup (§5) deletes a guest at `expires_at` with everything it owns: environment rows, snapshots and their
files, sessions, tokens, queued mail. The guest's session already stops working at `expires_at`. The account row itself
is removed (a guest has no history worth keeping); the audit log keeps `GUEST_CREATED` / `GUEST_EXPIRED` with the
opaque account id only.

## 4. The inactivity policy (registered trainees)

> Your account and all saved training data will be permanently deleted after 7 consecutive days of inactivity. Log in
> at least once every 7 days to keep your progress.

Shown on the sign-in and registration pages and in account settings, with the account's last qualifying activity and
the date it would be deleted.

**Qualifying activity** (`platform_account.last_activity_at`, `timestamptz`, UTC; `AccountActivityService`):

- a successful interactive sign-in with the password, and registration;
- a successful (status below 400) state-changing request (POST, PUT, PATCH, DELETE) made in the account's signed-in
  session: anything the person does in the simulator or on the platform page (`QualifyingActivityFilter`).

**Not qualifying:** reads (GET, HEAD, OPTIONS), which is everything the browser does on a timer (ticket and event
polling, monitoring refreshes, event streams); signing out; refused or failed requests; and everything the server does
by itself (heartbeat, ticket arrivals, Automated Support, scheduled jobs, mail). An open tab can't keep an account
alive. The column is written at most once a minute per account.

**Deleted when all hold** (`RetentionPolicy.ELIGIBLE`, one SQL predicate used by every decision):

- live, enabled TRAINEE (administrators, guests and disabled accounts never are; a disabled account waits for an
  administrator's decision);
- not `retention_exempt`, and owning no developer or template environment;
- the policy applies (`retention_applies_from` set);
- the later of its last qualifying activity and `retention_applies_from` is at least 7 full days (168 h) ago.

**Reminder:** about 24 hours before (`MRTA_RETENTION_WARNING_BEFORE`), one e-mail per inactive stretch to a verified
address, only when mail is configured (SMTP, or the development outbox). Activity clears it, so the next stretch gets
its own. A reminder that can't be queued or delivered never delays or blocks the cleanup.

### Existing accounts and the developer account

- V12 makes **no existing account subject to the policy**: `retention_applies_from` stays NULL for all of them.
- The owner of the imported developer environment (your account) is set `retention_exempt`, and any account owning a
  developer or template environment is excluded by the predicate as well. The cleanup also refuses to delete such an
  environment even if asked directly (`SnapshotService.deleteForCleanup`).
- Existing accounts join the policy only after an operator reviews them:

  ```bash
  scripts/migration/run-tool.sh retention-review                              # list: id, role, created, last sign-in, environments, protected
  scripts/migration/run-tool.sh retention-review --mrta.retention.apply=true  # initialize the unprotected ones
  ```

  On a server: `deploy/retention-review.sh` and `deploy/retention-review.sh --apply`.

  Initializing sets `retention_applies_from` and `last_activity_at` to now, so each gets the full 7 days from that
  moment, never less. Protected accounts are listed and left alone.

  On the local database (2026-12-02): there were 53 accounts: your account (protected), and
  51 test-harness accounts plus one anonymized tombstone, all `@example.test` / `@deleted.invalid`, owning no
  environment or snapshot. After a verified backup (`<local-backups>/pre-test-account-cleanup-pg/`) those 52
  were deleted by hand in one guarded transaction (with their 31 stored sessions, 36 queued mails and 19 tokens; their
  audit rows stay, referring to the now-unknown account ids, and contain no addresses). **The review tool was not applied: no existing account was made subject
  to the policy.** Only your (exempt) account remains.

## 5. The cleanup job

`AccountCleanupService`, run by `AccountCleanupScheduler` every 15 minutes (`MRTA_RETENTION_SCHEDULE`, Spring cron,
UTC), and on demand with `run-tool.sh account-cleanup` (dry run unless `--mrta.retention.execute=true`). One run:

1. Takes the `account-cleanup` lease (`platform_job_lease`, 15 minutes, renewed per account). Another run, here or on
   another instance, skips. A graceful stop (restart, redeploy) gives the lease back, so the restarted server resumes on
   its next tick; a crashed run's lease expires.
2. Finishes deletions an earlier run started (`deletion_started_at` set), then expired guests, then inactive accounts,
   at most `MRTA_RETENTION_BATCH_SIZE` (25) in total.
3. Per account:
   - **decide:** one transaction holding the account row's lock (the same lock a sign-in takes) re-checks eligibility
     against the current time, then sets `deletion_started_at` (no sign-in from now on), bumps `session_epoch` and
     deletes the stored sessions. A sign-in that got the lock first has moved `last_activity_at`, so the re-check fails
     and the account is kept.
   - **environments,** one at a time, through the same path as an owner deleting one: status DELETING and a new
     epoch (the heartbeat, Automated Support and every request stop using it at once), then one environment-scoped
     transaction removes its rows (`WHERE environment_id = ?` per registered table, never an unscoped delete), its
     snapshot rows and the environment row, and queues its snapshot files in `snapshot_object_deletion`. The files are
     removed after commit; failures are retried every 10 minutes until gone.
   - **finish:** one transaction checks no environment is left, removes tokens and queued mail to the address, and
     anonymizes the registered account exactly like a self-deletion (the row stays as a tombstone with
     `deleted-<id>@deleted.invalid`) or removes the guest row. Audit: `ACCOUNT_DELETED_INACTIVE` or `GUEST_EXPIRED`,
     with the account id and the number of environments, never the address or name.
4. Queues due reminders.
5. Logs one line of counts (no ids, addresses or names).

Interrupted anywhere, the next run picks up from `deletion_started_at` and the per-environment status; every step is
idempotent. A busy (restoring) environment is retried on the next run. Dry run (`MRTA_RETENTION_DRY_RUN=true`) only
counts what a run would do.

The other snapshot-deleting paths (deleting one snapshot, deleting an environment, pruning old safety snapshots) use
the same storage queue now.

## 6. Configuration

| Variable | Default | |
|---|---|---|
| `MRTA_SESSION_MAX_AGE` | `P7D` | absolute session age |
| `MRTA_RETENTION_ENABLED` | `true` | scheduled cleanup on/off (guests and inactive accounts) |
| `MRTA_RETENTION_DRY_RUN` | `false` | count only |
| `MRTA_RETENTION_INACTIVITY` | `P7D` | at least one day |
| `MRTA_RETENTION_WARNING_BEFORE` | `P1D` | less than the threshold |
| `MRTA_RETENTION_SCHEDULE` | `0 */15 * * * *` | Spring cron (seconds first), UTC |
| `MRTA_RETENTION_BATCH_SIZE` | `25` | accounts per run |
| `MRTA_GUESTS_*` | see §3 | |

`mrta.retention.scheduler-enabled=false` turns the scheduler off (tests do; command-line tools never run it).

## 7. Schema (V12, additive)

`spring_session`, `spring_session_attributes`; `platform_account`: role GUEST, `expires_at` (guests only, checked),
`last_activity_at`, `retention_applies_from`, `retention_exempt`, `inactivity_warning_sent_at`,
`deletion_started_at`; `platform_job_lease`; `snapshot_object_deletion`. No row is deleted by the migration; the only
data change is `retention_exempt = true` for developer-environment owners.

## 8. Tests

- `AccountsGuestsRetentionIT` (22, real Postgres, a test clock that moves days in microseconds): registration starts
  the policy; polling, reads, refused requests and sign-out don't count, real changes and sign-ins do; background work
  doesn't; deletion at 168 h and not a minute before, with the environment, rows, sessions and an address-free audit
  event, while another trainee's environment is untouched; dry run; administrators, exempt, pre-policy,
  developer-environment and disabled accounts never deleted, review then full grace period; one reminder, reset by
  activity; a sign-in holding the lock wins against the cleanup; a sign-in after the decision is refused; an
  interrupted deletion (stale lease, half-deleted environment) is finished and is idempotent; overlapping runs skip;
  snapshot rows and files removed, simulation stopped; sessions stored and ended 7 days after sign-in without touching
  the account; two simultaneous guests separate; guests and trainees can't reach each other; guest restrictions;
  expiry after 24 h; ending a demo; proof of work single-use and required; limits answer without numbers.
- `RetentionRulesTest` (6): the qualifying-activity rule, the 168-hour arithmetic, configuration validation, session
  age, guest restrictions, proof of work.
- `SessionCookieIT`: Secure, HttpOnly, SameSite=Lax, 7-day Max-Age with production cookie settings.
- Browser walk-through (Spring): retention notice and guest button on both pages, a guest demo opening the simulator
  with its notice, a second guest isolated, the guest platform page and API restrictions, ending a demo, account
  settings showing the email, last activity and policy.
- Deployment acceptance §29 step 18: through Caddy, a guest demo with proof of work, cookie flags, restrictions,
  isolation, a session surviving a backend restart, ending it leaving nothing behind, new registrations under the
  policy. Step 19: with the backend stopped, a guest is made expired, two trainees 8 days inactive, one of them
  mid-deletion; after the restart the real scheduler (every 20 s in the rehearsal) removes all three with their
  environments and sessions, writes address-free audit events, and leaves other accounts alone.
- `AccountsGuestsRetentionIT` also: a guest signed out of (or locked out of) its simulator gets back in without a
  password, only into its own environment; a lease held at shutdown is given back.
- `MailDispatchIT`: verification, reset, inactivity reminder and the `mail-test` message delivered over SMTP.

## 9. Known limitations

- The proof of work slows down automated creation; it doesn't stop a determined attacker with many addresses. The
  global hourly limit and the live-demo cap are the hard stops.
- Challenge keys are per backend process: with several backend instances behind a load balancer, a challenge must be
  redeemed on the instance that issued it (one instance is the documented deployment).
- A guest that archives or offboards its own demo administrator inside the simulator can't get back in as it (409);
  it ends the demo and starts a new one.
- Reminder e-mails need SMTP (`docs/EMAIL.md`); without it, nobody is warned (deletion still happens on schedule). The policy text on
  the sign-in, registration and settings pages is the notice everyone sees.
- Removing a registered account keeps an anonymized tombstone row (like self-deletion), so audit history stays
  consistent; guests are removed outright.
- The legacy backend (`MRTA_BACKEND=legacy`) has none of this; it is a single-user local tool.
