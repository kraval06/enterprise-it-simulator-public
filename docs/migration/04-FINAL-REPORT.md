# Migration final report: Spring Boot + PostgreSQL

Date: 2026-12-02 · Branch: `springboot-migration` (local only, never pushed) · Latest commit at writing: see `git log`.

## 1. Verdict

**The migration is complete and verified locally.** The Spring Boot backend is the frontend's default. Every legacy
feature runs on it with behaviour proven identical to the legacy backend. The hosted-platform requirements are
implemented and tested: accounts, isolated environments, snapshots, background jobs, SSE, security and deployment
tooling. Rollback to the legacy backend has been rehearsed.

**Oracle Cloud readiness: ready to deploy, but not yet deployed or tested on OCI itself.** On an arm64 machine the
complete production stack builds and passes all 17 deployment acceptance steps: the same images and compose file
`docs/DEPLOYMENT.md` uses on an Ampere A1 instance, Caddy, backup and restore, and security boundaries. Nothing was
provisioned, purchased or published, as instructed. Three things can only be confirmed on OCI after you approve a
deployment:

1. The instance itself, DNS and the HTTPS certificate (Caddy and Let's Encrypt).
2. OCI Email Delivery. The SMTP code is tested against a real SMTP server (Mailpit), not OCI.
3. OCI Object Storage, only if you choose it for snapshots. The S3 client is tested against SeaweedFS with signature
   checks, not OCI. The default local volume needs nothing extra.

## 2. What was implemented

| Area | Status | Evidence |
|---|---|---|
| Every legacy API route on Spring | ✅ | 195/195 routes mapped (`route-coverage.mjs`) |
| Identical behaviour to legacy | ✅ | Parity suites: main 1217/1217, mistakes 55/55, monitoring 93/93, portal 99/99, automation 59/59. Also 2,195 validator cases, scenario generation, and environment customization (912 and 932 changes) |
| Same desktop UI on Spring | ✅ | Browser walk-through: 32/32 on Spring, 23/23 on legacy |
| Platform accounts, separate from simulated accounts | ✅ | Registration, sign-in, sessions, CSRF, rate limits, password change, email verification, password reset, rename, account deletion, Platform Administrator, first-admin tool (`deploy/grant-admin.sh`) |
| Isolated environment per trainee | ✅ | Three layers: ownership check (the browser-supplied id is never trusted), composite keys, Postgres RLS. A simulated admin never gets platform rights. §28 18/18; `ConcurrentTraineesIT` |
| Baseline template, provisioning, retry, customization | ✅ | `ProvisioningIT`, `EnvironmentCustomizationIT` |
| Snapshots | ✅ | 5 manual + 1 safety per environment; SHA-256 and schema checks; epoch fence; 500 MB quota; 30-day safety retention; local volume or S3-compatible store |
| Background jobs | ✅ | Heartbeat per active environment (idle and template environments skipped); automation leases with crash recovery; mail outbox |
| Real-time events (SSE) | ✅ | Authenticated, environment-scoped, persisted, resumed via Last-Event-ID |
| Developer data import | ✅ | `prisma/dev.db` imported into your developer environment; 78/78 tables identical, 8,901 rows |
| ARM64 Docker, production compose, Caddy, backups, restore, rollback procedure | ✅ | §29 17/17 |
| Spring as the default; rollback rehearsed | ✅ | `rollback-rehearsal.mjs` 5/5; `dev.db` and developer data unchanged |
| Documentation | ✅ | `DEPLOYMENT.md`, `LOCAL-DEVELOPMENT.md`, `LEARNING-GUIDE.md`, `PROGRESS.md`, `03-FEATURE-AUDIT.md`, README, CLAUDE.md, CHANGELOG, CHECKLIST |

Full item-by-item status: `03-FEATURE-AUDIT.md`.

## 3. Defects found and fixed in this final stretch

- **Connection-pool deadlock.** A request that writes an audit row in its own nested transaction needs a second
  database connection. About 10 simultaneous requests of that kind (registrations, refused sign-ins, permission
  denials) could hold the whole pool and wait for it, failing with HTTP 500 after 10 s. The new concurrency test
  found it. Fix: at most pool − 2 outermost transactions run at once (`EnvironmentAwareTransactionManager`).
- **Mail test isolation.** `MailDispatchIT` depended on the order tests ran in. Fixed.
- **Self-mapping customization notes.** Notes such as "X is now X" are now skipped by both backends.

## 4. Remaining limitations

| Limitation | Effect | Way forward |
|---|---|---|
| Not deployed to OCI (no permission was given) | Points 1–3 of the verdict are unconfirmed | Deploy following `DEPLOYMENT.md` once you approve; run §29's checks against the live site |
| One backend instance only | Platform sessions, login rate limits and per-environment job locks live in the JVM's memory. **A backend restart or update signs every trainee out** (their data is kept). No horizontal scaling | Fine for one Ampere A1 instance. For several instances or seamless updates: a JDBC session store (spring-session-jdbc) and a shared rate limiter |
| OpenAPI-generated typed client not done | The platform client (25 endpoints) is hand-written; the 195 simulator routes keep their original calls on purpose | Needs a new dev dependency (`openapi-typescript`); its install was refused by the permission check, so it awaits your approval |
| Legacy backend still in the repository | Two implementations until retired; a behaviour change must go into both | Retire it once you're satisfied (your stated condition). Retirement is a deletion, so it waits for your go-ahead |
| No data path back from Postgres to SQLite | A rollback returns to `dev.db` as it is; work done on Spring isn't carried back | Documented (`LOCAL-DEVELOPMENT.md` §8) |
| Load tested to 12 simultaneous trainees | Larger classes are unmeasured | Measure on the real instance; pool size and memory are configurable |
| Snapshots in the S3 store are outside `backup.sh` | A bucket object deleted after a backup can't be recovered from that backup | Turn on bucket versioning (documented) |

## 5. Test results (all run on the final code)

| Suite | Result |
|---|---|
| Backend (JUnit, Spring Boot, Testcontainers, Mockito, ArchUnit) | 84/84 |
| Browser walk-through, Spring | 32/32 (5 expected console messages, 0 failing) |
| Browser walk-through, legacy (copy of `dev.db`) | 23/23 |
| Legacy TypeScript suite (`npm test`) | 291/291 |
| Multi-tenant acceptance (§28) | 18/18 |
| Deployment acceptance (§29), clean production stack | 17/17 |
| Rollback rehearsal | 5/5 |
| Type check, lint, both frontend builds | clean |
| Parity suites (earlier in the migration, unchanged code paths since) | see §2 |

`npm test` hit one known flaky case once during the migration (`zz-operations.test.ts:99`, recorded in Phase 0). It
passed on rerun and in every run since.

## 6. Resource usage

Measured in §29 on arm64 (Colima, 2 vCPU, 4 GB), with two trainee environments, idle after the workflows:

| Container | Memory | Production limit |
|---|---|---|
| backend (JVM) | 422 MiB | 1.5 GiB |
| postgres | 80 MiB | 1 GiB |
| frontend | 64 MiB | 512 MiB |
| caddy | 12 MiB | 128 MiB |
| **Total** | **≈ 580 MiB** | ≈ 3.2 GiB |

- Images: backend 215 MB, frontend 143 MB.
- Cold start: 24–31 s. Database: 27 MB for two environments plus the baseline. One backup: about 1.5 MB.
- Development database now: 77 MB (52 platform accounts, 1 developer environment, 0 trainee environments).
- A 1-OCPU / 6 GB Ampere A1 instance (inside OCI's Always Free allowance) has ample headroom.

## 7. Data safety

- `prisma/dev.db` is unchanged (SHA-1 `32731e92eb136c18`). `<local-backups>/pre-springboot.db` and
  `backups/` are intact.
- Nothing was reseeded, and no production data or real account was deleted. The only cleanup was the approved one:
  disposable `@example.test` test environments.
- No secrets are in source control: §29 step 16 scans the images and tracked files.
- No remote push, no public deployment, no cloud resources, no purchases.

## 8. Decisions waiting for you

1. Deploy to OCI (provision an instance, DNS, Email Delivery credentials) following `DEPLOYMENT.md`.
2. Allow the `openapi-typescript` dev dependency for a generated platform client, or accept the hand-written one.
3. When to retire the legacy backend and Prisma.
4. Whether to make sessions survive restarts (JDBC session store) before inviting trainees.
