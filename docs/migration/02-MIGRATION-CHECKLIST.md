# Spring Boot Migration Checklist

Legend: ⬜ not started · 🟡 in progress · ✅ done (verified by a test or command noted) · ⛔ blocked

See `01-PHASE0-AUDIT.md` for the decisions (D1–D8) referenced below and `PROGRESS.md` for the log.

## Phase 0: Audit and backup
- ✅ Git branch/tree/commit verified
- ✅ Backup `pre-springboot.db` verified (integrity, FK, logical dump identical to `dev.db`)
- ✅ Toolchain inventory (Docker, Postgres tools, Maven missing)
- ✅ Baseline: tests 290/291 (1 flaky, pre-existing), tsc ✅, eslint ✅, build/dev ❌ (Next.js security gate, pre-existing)
- ✅ Architecture inventory, dependency map, risk register, decisions, rollback (`01-PHASE0-AUDIT.md`)
- ✅ Docker runtime: Colima 0.10.3 + docker CLI 29 + compose 5.8 + buildx (approved 2026-11-30)
- ✅ Next.js 16.4.3 → 16.4.6 (approved; commit `f5e47f6`): build ✅, start ✅, tests 291/291

## Phase 1: Spring Boot foundation ✅
- ✅ `backend/` Maven project (wrapper 3.3.4/Maven 3.10.2, Java 21, Spring Boot 4.2.0)
- ✅ Dependencies: webmvc, security, data-jpa, validation, flyway, actuator, postgres, springdoc 3.2.1, testcontainers 2.0.5, archunit 1.5.1
- ✅ Package layout (`common`, `config`, `platform`) + ArchUnit rules (`ArchitectureTest`)
- ✅ Postgres 17 in `docker-compose.yml` (127.0.0.1:5433), two roles (`docker/postgres/init-roles.sql`), separate from legacy SQLite
- ✅ Flyway V1: `platform_account`, `platform_account_token`, `training_environment` (with `epoch`), `environment_template`, `platform_audit_event` (append-only for app role); `app_current_environment()`
- ⬜ Hibernate spike: composite `(environment_id, id)` PK + composite FKs (D1). Moved to Phase 2: done on the KB tables, the first env-scoped ones
- ✅ API conventions: `/api/v1`, RFC 9457 problem details with `code`, `PageResponse`, field validation errors, 404-for-foreign-IDs. ⬜ Idempotency keys (Phase 3, first create endpoints)
- ✅ Security baseline: session cookie (HttpOnly, SameSite=Lax, Secure in prod), CSRF (`csrf.spa()` double-submit), same-origin (no CORS), 401 not redirect, `frame-ancestors 'none'`
- ✅ Actuator: health/info only, port 8081, never published by compose; own permit-all chain
- ⬜ OpenAPI → TS types generation. Spec served at `/api/v1/openapi` ✅; TS generation moves to Phase 2 (first frontend consumer)
- ✅ Tests 14/14 (`scripts/backend.sh test`): context and Flyway, HTTP conventions, tenancy transaction setting (incl. no leak across pooled connections), app-role limits, ArchUnit
- ✅ Backend Dockerfile (multi-stage, layered, non-root uid 10001, arm64 image 171 MB, ~250 MiB RSS); `docker compose up --build` healthy

## Phase 2: Vertical slice (Knowledge Base). 🟡 Backend ✅, frontend ⬜
> Reordered: the core of Phase 3 (platform sign-in, environments, simulated sign-in) was built
> first, because a real slice needs authentication and an environment (see PROGRESS.md).
- ✅ Env-scoped `knowledge_article`, `article_bookmark`, `audit_event`, `sim_operator`, `environment_counter` (Flyway V2)
- ✅ Composite `(environment_id, id)` PK via `@IdClass` on `EnvScopedEntity` (D1 spike: works; no fallback needed)
- ✅ Service, controller, DTOs, authz; parity with `/api/articles*` (list/search/category/bookmarked, get, create, patch, delete, bookmark), legacy audit action names
- ✅ KB numbers from a locked per-environment counter (no duplicate numbers under concurrency; tested with 8 parallel creates)
- ⬜ Frontend typed client (OpenAPI → TS) and the `NEXT_PUBLIC_BACKEND` switch
- ⬜ Ticket links (`ticketLinks` is empty until tickets migrate, Phase 5)
- ⬜ KB catalog sync (`ensureKnowledgeBase`) becomes a baseline-template upgrade step (R6)

## Phase 3: Platform auth and tenancy. 🟡
- ✅ Registration (signs in and provisions), login, logout, `me`, CSRF priming; bcrypt (`{bcrypt}`), session-id rotation on sign-in
- ✅ Rate limiting (register per IP; login per IP and per email), configurable
- ✅ Platform audit (`platform_audit_event`, append-only)
- ✅ `EnvironmentScopeInterceptor`: ownership check → 404 for foreign or guessed ids; READY required; activity stamp
- ✅ RLS on every env table (`register_environment_table`), verified fail-closed
- ✅ Provisioning from the newest `baseline` template via `clone_environment_from_template` (SECURITY DEFINER, template-only source, empty PROVISIONING target); idempotent; FAILED + retry endpoint; per-trainee limit
- ✅ Simulated sign-in bound to the environment (separate from platform login; refusals as legacy `loginRefused`; re-checked every request)
- ✅ Cross-tenant tests: guessed ids, swapped env ids, malformed ids, RLS direct-SQL probe, cloned-id independence, per-env audit
- ⬜ Email verification, password reset, account settings, account deletion (tokens table exists)
- ⬜ Platform admin bootstrap command and admin endpoints
- ⬜ Persistent sessions (Spring Session JDBC) so restarts don't sign users out
- ⬜ Baseline template build: legacy seed → sanitized import (no developer identity) → `environment_template`
- ⬜ Simulated administrator credential setup for new environments
- ⬜ EMPLOYEE portal sign-in (needs employee AD/Entra state, Phase 4)
- ⬜ Idempotency keys on create endpoints

## Phase 4: Core data
- ⬜ Flyway for org settings, departments, OUs, groups, employees, devices + children, assets, printers, licenses
- ⬜ SQLite → Postgres importer (read-only on a copy; counts and FK reconciliation report) → developer environment
- ⬜ Environment customization (org identity per env); org-migration utility per env

## Phase 5: Service desk
- ⬜ Tickets, comments, activity, attachments, events, sessions, generator state
- ⬜ RNG port (bit-exact mulberry32 + `seedFor`) with cross-language fixture test
- ⬜ Scenario engine + 34+ definitions + resolution validator (all check kinds)
- ⬜ Lifecycle sweep, arrivals, hints, conversations, requester policy, integrity audit
- ⬜ Ported `[12.1]` every-scenario-solvable test

## Phase 6: Enterprise simulation
- ⬜ AD, Entra, Intune (compliance engine), GPO, registry, drivers, updates, local users, firewall, services, event log
- ⬜ Remote access/Remote Desktop state, device settings, workstation (processes/volumes/explorer)
- ⬜ PowerShell/CMD command service (`commandService`, share commands)

## Phase 7: Infrastructure and automation
- ⬜ Infrastructure, topology, monitoring (bounded retention), alerts
- ⬜ File servers, shares, NTFS/SMB, drive maps, access requests
- ⬜ Major incidents, hardware/work orders, mistakes
- ⬜ Automated technicians (playbooks) with durable runs, takeover, retry, epoch fencing
- ⬜ SSE for ticket timelines, queue events, monitoring, incidents

## Phase 8: Snapshots
- ✅ Snapshot format v1 (manifest, gzip JSONL, SHA-256), `SnapshotStore` with `LocalSnapshotStore`. S3-compatible store: ⬜ not built (interface only; local volume + `deploy/backup.sh` instead)
- ✅ Create/name/describe/list/rename/delete; quotas (5 manual + 1 safety) (`SnapshotIT`)
- ✅ Restore (ownership, integrity, schema version, epoch fence, verify) (`SnapshotIT`, §28 steps 12–16)
- ✅ Reset to baseline (`SnapshotIT`)
- ✅ Multi-tenant acceptance test (prompt §28, steps 1–18): `node scripts/migration/acceptance/tenant-acceptance.mjs`, 18/18

## Phase 9: Cutover
- ⬜ Parity matrix: every legacy route → Spring endpoint, ported test count
- ⬜ Final import of `dev.db` (copy) and reconciliation
- ⬜ Rollback rehearsal (switch back to legacy)
- ⬜ Frontend default `spring`; legacy API routes and Prisma retired

## Phase 10: Deployment readiness
- ✅ Backend/frontend Dockerfiles (multi-stage, non-root, multi-arch); Caddy reverse proxy (auto-HTTPS) (`Dockerfile.frontend`, `deploy/`)
- ✅ ARM64 build verified; resource profile measured (§29 steps 2 and 17)
- ✅ `docs/DEPLOYMENT.md` (OCI Always Free, 20 sections), `deploy/backup.sh` / `restore.sh` / `install-baseline.sh`
- ✅ Security review, automated (headers, CSRF, authz, secrets, actuator exposure: §29 steps 15–16). No external penetration test.
- ✅ Deployment acceptance test (prompt §29): `node scripts/migration/acceptance/deploy-acceptance.mjs`, 17/17; readiness summary in PROGRESS.md
