# Feature audit against the original migration prompt

Each requirement of the original prompt (§1–§34) is listed with its status and the evidence for it.
✅ done and tested · 🟡 partial · ⬜ not done. Gaps are worked through in the order of the table "Open items" below
and this file is updated as they close.

## Simulator functionality (§5, §12, §13, §14, §15, §16, §17)

| Area | Status | Evidence |
|---|---|---|
| Every legacy API route served by Spring | ✅ | `scripts/migration/route-coverage.mjs`: 195/195 routes mapped |
| Same behaviour as legacy | ✅ | Parity suites, each comparing the same calls against legacy (on a copy) and Spring: main 1217/1217, mistakes 55/55, monitoring 93/93, portal 99/99, automation 59/59. Plus 2,195 validator cases and scenario generation (default and major incidents) with 0 differing lines |
| Desktop UI unchanged, on Spring | ✅ | The same browser walk-through passes on both backends (legacy 23/23, spring 32/32 including the platform pages) |
| Interconnected engine (service → events → monitoring → validators → incidents → live updates) | ✅ | Parity monitoring/main; §29 steps 8–10 |
| Tickets resolve only through validators; auto-close | ✅ | Parity main; §29 step 7; smoke live section |
| Network monitoring (devices, sensors, topology, history, alerts, thresholds, dependencies, incident correlation) | ✅ | Parity monitoring 93/93 |
| Shared drives and access requests (SMB, UNC, NTFS and share permissions, groups, GPO maps, approvals, automated fulfilment) | ✅ | Parity portal and automation; §28 step 10 |
| Automated technicians (real diagnostics and fixes, verification, factual notes, takeover, retries, duplicate prevention) | ✅ | Parity automation 59/59; smoke live section |
| Automated technicians: crash recovery (durable leases) | ✅ | `AutomationLeaseRecoveryIT`: a dead worker's lease blocks others until it expires, the step then runs once (no duplicate events); a step that keeps dying fails the run after 3 attempts |
| Real-time events (SSE, authenticated, environment-scoped, reconnect via Last-Event-ID, persisted events) | ✅ | Smoke live section; §29 step 10 |

## Platform and tenancy (§7, §8, §9, §10, §11, §20)

| Area | Status | Evidence |
|---|---|---|
| One isolated environment per trainee; RLS, composite FKs, ownership checked on every request | ✅ | `TenancyTransactionIT`, `KnowledgeTenantIsolationIT`, §28 18/18 |
| Provisioning from a versioned, sanitized baseline; recoverable; failed-provisioning retry | ✅ | `ProvisioningIT`, platform page "Try again" |
| Registration, sign-in, sign-out, sessions, rate limits, CSRF, cookies | ✅ | `AuthIT`, §29 step 15 |
| Password change (other sessions end) | ✅ | `AuthIT`, `AccountLifecycleIT`, browser smoke |
| Mail: durable outbox, SMTP delivery, development outbox | ✅ | `MailDispatchIT` (Mailpit), browser smoke |
| Email verification (optional requirement for sign-in: `MRTA_REQUIRE_VERIFIED_EMAIL`) | ✅ | `AccountLifecycleIT`, `RequiredEmailVerificationIT` |
| Password reset / account recovery (one-time hashed tokens, every session ends) | ✅ | `AccountLifecycleIT`; browser smoke (link from the dev outbox) |
| Account settings (display name) and account deletion (environments deleted, account anonymized) | ✅ | `AccountLifecycleIT`; browser smoke (rename) |
| Platform Administrator role: protected admin functions, first-admin bootstrap | ✅ | `/api/v1/admin/**`, `deploy/grant-admin.sh`; `AccountLifecycleIT`; browser smoke (admin page) |
| Simulated admin never grants platform rights | ✅ | §29 step 15 |
| Environment customization (name, abbreviation, mail and AD domains, device prefix, branding), one environment at a time | ✅ | `EnvironmentCustomizationIT`; `customization-parity.mjs` identical on baseline and developer data; browser smoke |

## Snapshots and reset (§18)

| Area | Status | Evidence |
|---|---|---|
| Create, name, describe, list, rename, delete, restore, reset (API and browser) | ✅ | `SnapshotIT`, §28, §29, browser smoke |
| Consistency (REPEATABLE READ export), integrity (SHA-256), schema check, epoch fence, safety snapshot | ✅ | `SnapshotIT` |
| Quotas (5 manual + 1 safety, configurable) | ✅ | `SnapshotIT` |
| Object storage for production (S3-compatible, e.g. OCI Object Storage) | ✅ | `S3SnapshotStore` (`MRTA_SNAPSHOT_STORE=s3`); `S3SnapshotStoreIT` against SeaweedFS with signature checks (not against OCI itself) |
| Storage quota in bytes / retention | ✅ | 500 MB per environment (manual refused, safety never), safety snapshots kept 30 days; `S3SnapshotStoreIT` |

## Data migration (§19)

| Area | Status | Evidence |
|---|---|---|
| Developer data in its own environment, ids and relationships kept | ✅ | `validate-import.mjs`: 78/78 tables identical, 8,901 rows |
| Flyway only; Prisma never points at Postgres | ✅ | V1–V11 |
| SQLite kept as the rollback source | ✅ | `prisma/dev.db` and `pre-springboot.db` unchanged (SHA checked) |

## Resources and operations (§14, §22, §23, §25, §26)

| Area | Status | Evidence |
|---|---|---|
| Bounded monitoring history | ✅ | 6-hour sample window |
| Bounded job concurrency | ✅ | Per-job worker pools, one in-flight run per environment |
| Inactive environments don't consume resources | ✅ | Heartbeat skips templates and environments idle > 30 min; `HeartbeatSchedulingTest` |
| Log rotation | ✅ | Both compose files: json-file 3 × 10 MB |
| Production Dockerfiles, non-root, multi-stage, health checks, graceful shutdown | ✅ | §29 |
| `docker compose up --build` runs the whole app locally | ✅ | postgres, backend, frontend on `localhost:3000` |
| Local development documentation (start, stop, tests, migrations, logs, backups, health) | ✅ | `docs/LOCAL-DEVELOPMENT.md` |

## Testing (§1, §27)

| Area | Status | Evidence |
|---|---|---|
| JUnit, Spring Boot integration, Testcontainers | ✅ | 84 backend tests |
| Mockito | ✅ | `HeartbeatSchedulingTest` |
| Existing TypeScript tests | ✅ | `npm test` 291/291 |
| Browser tests (Playwright or equivalent) | ✅ | Chrome DevTools Protocol walk-through, both backends |
| Concurrent users | ✅ | `ConcurrentTraineesIT`: 12 trainees (more than the 10-connection pool) register, write, snapshot and restore at once, isolated. Found and fixed a connection-pool deadlock (nested audit transactions) |
| Restart recovery | ✅ | §28 and §29 restart the backend and the whole stack; `AutomationLeaseRecoveryIT` |

## API and frontend architecture (§1, §5, §6)

| Area | Status | Evidence |
|---|---|---|
| Versioned REST (`/api/v1`), validation, problem details, DTOs, OpenAPI | ✅ | `ApiConventionsIT`; `/api/v1/openapi` (dev only) |
| **Typed API client generated from OpenAPI, where practical** | ⬜ | The simulator UI keeps its existing calls (the routes are unchanged on purpose). The platform client (25 endpoints, documented in `/api/v1/openapi`) is hand-written; generating it needs a new dev dependency (`openapi-typescript`), which wasn't installed without the user's approval |

## Cutover (§30 Phase 9)

| Area | Status | Evidence |
|---|---|---|
| Rollback rehearsal (switch the frontend back to legacy) | ✅ | `scripts/migration/rollback-rehearsal.mjs` 5/5: Spring smoke 32/32 → legacy smoke 23/23 + `npm test` 291/291 → Spring smoke 32/32; `dev.db` and developer data unchanged |
| Spring Boot as the frontend default | ✅ | `MRTA_BACKEND` unset = Spring (`.next`); `MRTA_BACKEND=legacy` (`.next-legacy`); a wrong value stops the build |
| Retire the legacy routes and Prisma | ⬜ by decision | The user's condition: only once Spring is the default, parity and regressions pass, and switching back has been tested |

## Documentation (§24, §31, §32)

| Area | Status | Evidence |
|---|---|---|
| DEPLOYMENT.md (OCI, 20 sections, mail, first administrator, rollback) | ✅ | |
| PROGRESS.md, migration checklist | ✅ | |
| CHECKLIST.md, CHANGELOG.md, CLAUDE.md, README.md updated for the new architecture | ✅ | |
| Learning documentation (Spring Boot, controllers, services, repositories, Security, JPA, Flyway, Postgres, multi-tenancy, snapshots, jobs, Next.js ↔ Spring, deployment) | ✅ | `docs/LEARNING-GUIDE.md` (16 sections, each tied to the project's files) |
| Deployment readiness report | ✅ | `docs/migration/04-FINAL-REPORT.md` |

## Open items, in order

1. ~~Inactive environments, log rotation~~ (done).
2. ~~`docker compose up --build` with the frontend, the local development guide~~ (done).
3. ~~Environment customization~~ (done).
4. ~~Platform accounts: settings, deletion, email verification, password reset, Platform Administrator~~ (done).
5. ~~S3-compatible snapshot store with a byte quota~~ (done).
6. ~~Tests: automation lease recovery, concurrent users~~ (done; Mockito: `HeartbeatSchedulingTest`).
7. ~~Rollback rehearsal, then Spring as the default~~ (done).
8. ~~Documentation: learning guide, CHECKLIST/CHANGELOG/CLAUDE.md, DEPLOYMENT.md additions~~ (done). Then the final report.
