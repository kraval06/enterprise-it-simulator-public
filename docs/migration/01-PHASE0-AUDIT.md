# Phase 0: Preflight Verification and Architecture Audit

Date: 2026-11-30 · Branch: `springboot-migration` · Base commit: `71f8d46`

This document records the state of the simulator **before** any migration work, the risks the
migration must handle, and the architectural decisions taken in response. Nothing in Phase 0
changed application code or data.

---

## 1. Preflight results

### 1.1 Git

| Check | Result |
|---|---|
| Current branch | `springboot-migration` ✅ |
| Working tree | clean (`nothing to commit`) ✅ |
| Last commit | `71f8d46 Browser smoke steps for monitoring, file server and portal shares; changelog` ✅ |
| Stashes | none |
| History | 60 commits |

### 1.2 Database backup

| Check | `<local-backups>/pre-springboot.db` | `prisma/dev.db` |
|---|---|---|
| Exists, readable | ✅ 3,551,232 bytes | ✅ 3,551,232 bytes (mtime 2026-11-16, unchanged) |
| `PRAGMA integrity_check` | `ok` | `ok` |
| `PRAGMA foreign_key_check` | no violations | no violations |
| File SHA-256 | `dcb9fc7f…1b03b10` | `30874a40…6ea425d` |
| SHA-256 of `.dump` (logical content) | `6a903b64…b904035` | `6a903b64…b904035` ✅ identical |
| Per-table row counts (81 tables) | identical | identical |

The file checksums differ only because the backup was written page-by-page by SQLite (header
counters and free pages differ). The logical content is byte-for-byte identical. **The
backup is valid and was not modified.** `prisma/dev.db` SHA-256 was rechecked after every
baseline step and stayed `30874a40…`.

All baseline runs that start the app used a **copy** made with `sqlite3 .backup` in the
session scratchpad. Startup (`src/instrumentation.ts`) *writes* to the database: it repairs
reference data, adjusts license capacity and archives invalid tickets. So starting the app
against `dev.db` would have changed the developer's data.

### 1.3 Development environment

| Tool | Status | Notes |
|---|---|---|
| Node.js | ✅ v22.23.4 | |
| npm | ✅ 10.9.9 | |
| Java | ⚠️ OpenJDK 24 (arm64), non-LTS | Can compile with `--release 21`; containers use JDK 21 LTS. An LTS JDK (21 or 25) locally is recommended, not required. |
| Maven / Gradle | ❌ not installed | Use the **Maven Wrapper** (`./mvnw`), project-local, no system install. |
| Docker / Compose | ❌ not installed | **Required** for Postgres in dev, Testcontainers, and image builds. Needs approval. |
| PostgreSQL tools (`psql`, `pg_dump`) | ❌ not installed | Can run inside the Postgres container; host install optional. |
| Git | ✅ 2.54.0 | |
| sqlite3 | ✅ 3.54.0 | |
| Homebrew | ✅ 7.0.15 | |
| Architecture | arm64 (Apple Silicon) | Matches OCI Ampere A1 (ARM64), which helps image parity. |
| Free disk | 31 GiB (85% used) | Enough for Docker plus images (~6–10 GiB), but keep an eye on it. |

### 1.4 Baseline application behaviour

| Check | Result |
|---|---|
| `npm test` (291 tests, temp seeded SQLite DB) | **290 pass, 1 fail.** Failure: `zz-operations.test.ts:99` "employee descriptions don't give away the root cause or the fix", where scenario `fs_gpo_targeting_wrong` produced no ticket. **Flaky, pre-existing:** rerunning the file alone passed 49/49. |
| `tsc --noEmit` | ✅ pass |
| `eslint` | ✅ pass |
| `next build` | ❌ **Compiles successfully** (63 pages generated), then Next.js 16.4.3 aborts with `SecurityFatalError` (known vulnerability). |
| `next dev` (start check) | ❌ Same: the server prints "Ready" then exits with the security error. **The simulator cannot currently start as installed.** |
| `npm audit --omit=dev` | 5 vulnerabilities: `next` 16.0.0–16.4.4 (7 advisories, fixed in **16.4.6**); `prisma` 6.x via `deepmerge-ts` and `effect` (high; fix is Prisma 7, a breaking change). |

These are **pre-existing** issues, not migration regressions. Proposed fix: bump `next` and
`eslint-config-next` to 16.4.6 as its own commit (pending approval). The Prisma advisories
go away when Prisma is retired at cutover (Phase 9). Until then they are dev-only exposure
(CLI and config tooling, not the runtime query engine) and are tracked.

---

## 2. Architecture inventory

### 2.1 Shape

A single Next.js 16 (App Router, Turbopack) process. It serves both the UI and the backend.

| Area | Files | Lines | Role |
|---|---|---|---|
| `src/app` | 144 | 3.7k | Pages and **135 API route files (192 handlers)** |
| `src/components` | 100 | 18.9k | Windows-style desktop shell and 18 simulated apps |
| `src/server` | 91 | 23.4k (1.5 MB, dense) | **All business logic:** services, scenario engine, playbooks, KB catalog |
| `src/lib` | 30 | 2.2k | Auth, SSE, scheduler, RNG, shared pure helpers (some used by both client and server) |
| `src/store` | 7 | 0.5k | Zustand client stores |
| `prisma` | 2 + 26 migrations | 1.9k | `schema.prisma` (**79 models**), deterministic seed (`faker.seed(4200)`) |
| `tests` | 25 | 7.8k | `node:test` integration tests that call the real services |

### 2.2 Desktop apps (`src/components/apps`)

active-directory · admin-panel · asset-management · audit-log · employee-directory · entra-id ·
file-server-manager · intune · knowledge-base · network-admin · network-monitor ·
printer-management · remote · remote-desktop · service-desk · settings · terminal · training,
plus the Employee Portal (`/portal`) and session pages (`/sessions`, `/session/[id]`).

### 2.3 Data model (79 Prisma models, current row counts in `dev.db`)

Identity and AD: Operator, Session, Department, OrganizationalUnit, SecurityGroup (344 memberships), GroupMembership, NestedGroupMembership, Employee (161)
Devices: Device (148), DevicePeripheral, DevicePrinter, DeviceDriver (196), RegistryValue, FirewallRule (434), LocalUser (577), DeviceService (888), EventLogEntry, DeviceUpdate (469), SoftwareInstallation (399), SoftwareCatalogApp, DeviceComponent, DeviceIssue, HardwareDiagnosticRun
Assets and hardware: Asset (249), AssetMaintenanceEvent, SparePart, RepairWorkOrder, PartReservation, Printer
Files: FileShare, ShareItem, FolderPermission, ShareAccessLog, DriveMapping, AccessRequest, SharePermission, NtfsPermission
Policy: GroupPolicyObject, GPOLink, ConfigurationPolicy
Entra and licensing: License, LicenseAssignment, EntraRoleAssignment, EnterpriseApp, EnterpriseAppAssignment, SignInLog, EmployeeMailbox
Service desk: Ticket (159), TicketAttachment, HintReveal, ResolutionAttempt, TicketComment, TicketActivity, TicketEvent, TicketKnowledgeLink, TicketGeneratorState, SimulationSession, AutomationRun, TechnicianMistake, EmployeeNotification, EmployeeReply
Knowledge: KnowledgeArticle (188), ArticleBookmark
Infrastructure and monitoring: NetworkResource, InfraService, InfraCertificate, InfraEvent, MonitorDevice (188), MonitorSensor (272), SensorSample (1,361), MonitorAlert
Incidents: MajorIncident, MajorIncidentUpdate, MajorIncidentAffected
Org and training: OrganizationSettings, OrganizationMigration, TrainingScenario, TrainingAttempt, AuditEvent (576)

There are about 6,000 rows in total, so migrating the data volume is trivial. The complexity is in the schema and the logic.

### 2.4 State ownership today

| State | Owner |
|---|---|
| All persistent simulation state | SQLite through Prisma. One database = one organization. |
| Organization identity | `OrganizationSettings` singleton row, `id = "org"` |
| Generator and workload config | `TicketGeneratorState` singleton (`findFirst()`) |
| Background timers, busy flags, restart lock | **Process globals** (`globalThis.__mrta*`) |
| Sessions | `Session` table plus an HS256 JWT cookie `mrta_session` (HttpOnly, SameSite=Lax, 12h) |
| Reference data (shares, GPO names, catalog) | TypeScript constants (`scenarios/referenceData.ts`, `knowledge/kbCatalog.ts`), reconciled into the DB at startup |
| Client UI state | Zustand (window positions etc.), not persisted server-side |

### 2.5 Background processing (`src/lib/ticketGeneratorScheduler.ts`, started from `instrumentation.ts`)

- **5 s heartbeat:** ticket lifecycle sweep (auto-resolve, reopen, 60 s closure), arrival-slot claim (conditional update on `SimulationSession.nextArrivalAt`) → ticket generation, major-incident start, admin-mistake processing, **monitoring poll**, temporary-access expiry, ticket-event projection.
- **1 s reply tick:** employee conversation replies.
- **Automation timer:** automated technician runs (`automationService` and `playbooks.ts`).
- **Startup reconcilers:** `ensureOrganization`, `ensurePrimaryAdministrator`, `ensureReferenceData`, `ensureDomainPasswordPolicy`, `ensureKnowledgeBase`, `ensureStaffIdentities`, `ensureLicenseCapacity`, `ensureInfrastructure`, `ensureMonitoring`, `auditRequesterConflicts`, `auditTicketIntegrity`.

All of these are **global**: they assume exactly one organization.

### 2.6 Authentication and authorization

- One identity system: `Operator` with roles `ADMIN | TECHNICIAN | EMPLOYEE`, plus `isSystem` actors (`system.monitor`, the automation operator).
- Operators are **simulated enterprise staff and real login accounts at the same time** (`staffEmployeeId` links each login to an Employee with AD/Entra state). EMPLOYEE logins are gated by simulated AD/Entra state (`authenticatePortalLogin`).
- bcrypt (cost 10) password hashes. The login has no rate limiting, and there is no CSRF token (relies on SameSite=Lax and JSON bodies).
- Primary admin `kraval` is created and migrated from `MRTA_ADMIN_PASSWORD`.

### 2.7 Real-time

- `GET /api/tickets/[id]/stream` and `/api/portal/tickets/[id]/stream`: SSE built in `src/lib/sse.ts`. Each connection **polls persisted `TicketEvent` rows** (1 s), resumes through `Last-Event-ID`, and re-checks authorization.
- `GET /api/tickets/events`: queue-level event feed.
- The database is the source of truth, so the design carries over directly to Spring.

### 2.8 Most-coupled modules (import fan-out within `src/server`)

`simulationService` (16) · `definitions` (15) · `playbooks` (14) · `commandService` (14) ·
`shares` (9) · `ticketHintService` (8) · `expanded` (8) · `resolutionValidator` (7) ·
`automationService` (7) · `mistakeService` (7) · `portalTicketService` (7)

Most imported: `resolutionValidator` (18) · `deviceService` (18) · `simulationService` (16) ·
`fileShareService` (15) · `portalService` (12) · `infrastructureService` (10) · `entraAccessService` (10)

### 2.9 Cross-application dependency map

```
                       ┌──────────── Scenario engine (definitions/expanded/shares/hardware/incidents)
                       │                  │ injects faults into ↓, creates tickets
 Ticket generator ─────┤                  ▼
 (heartbeat)           │   Devices ◄─► AD/Groups ◄─► Entra/Licenses ◄─► Intune/ConfigPolicy
                       │     │   ▲          │  ▲            │
                       │     ▼   │          ▼  │            ▼
                       │   Services/EventLog  GPO/Links ─► DriveMappings ─► FileShares/NTFS/SMB
                       │     │                                   │
                       │     ▼                                   ▼
                       │   InfraService/NetworkResource ─► Monitoring sensors ─► Alerts ─► Major incidents
                       │                                                               │
 Resolution validator ◄┴── reads ALL of the above ─► Ticket lifecycle ─► TicketEvent ─► SSE
        ▲
 commandService (PowerShell/CMD) and every console write through the same services
 Automated technicians (playbooks) call the same services, then the validator
```

The engine is **one connected state graph**. A validator for a single ticket can read
devices, groups, GPOs, shares, DNS and infrastructure. **This rules out migrating
module-by-module with split storage** (see D3).

---

## 3. Migration risks

| # | Risk | Severity | Handling |
|---|---|---|---|
| R1 | **Size of the port.** About 1.5 MB of dense TypeScript business logic (validators, 40 KB of playbooks, 50 KB command emulator, 180 KB of scenario definitions, 80 KB KB catalog) has to become Java with behavioural parity. | Very high | Phased port, each module gated by **ported parity tests** (the existing 291 tests are the specification). Many sessions of work. |
| R2 | Single-org assumptions everywhere: **63 unique constraints** (`SecurityGroup.name`, `Device.hostname`, `Employee.username`, `Ticket.number`, `FileShare.uncPath`…), singleton rows, `findUnique({where:{name}})` lookups by business key. | High | Every unique key becomes `(environment_id, …)`; every query is environment-scoped by construction (D1). |
| R3 | Process-global timers, locks and flags. | High | Durable per-environment job state, DB-level claims (`FOR UPDATE SKIP LOCKED`), environment epoch fencing (D4). |
| R4 | Two identity concepts fused in `Operator`. | High | Split: new `PlatformAccount`; `Operator` stays as an env-scoped simulated account (D2). |
| R5 | SQLite-specific mechanisms: `VACUUM INTO` backups in `databaseBackupService`/org-migrate, case and collation differences, `String` JSON columns, DateTime storage. | Medium | Org migration re-implemented per environment on top of snapshots. JSON → `jsonb` where queried, `text` otherwise. Collation is checked by parity tests. |
| R6 | Startup reconcilers mutate data. | Medium | Become explicit, versioned **environment upgrade steps** run by the provisioning service, not on every boot. |
| R7 | Randomness: the scenario generator uses a seeded RNG; the flaky test shows some paths can produce no ticket. | Medium | Port the RNG bit-for-bit (`src/lib/rng.ts`) so seeds reproduce. Record the known-flaky test. |
| R8 | Shared pure helpers in `src/lib` used by both client and server (e.g. `networkTopology`, `workload`, `deviceIssues`). | Medium | Logic the client only displays stays in TS. Authoritative copies move to Java. Contract tests catch drift. |
| R9 | Next.js 16.4.3 security block; Prisma 6 advisories. | Medium | Patch Next now (pending approval); Prisma is retired at cutover. |
| R10 | Prisma and Hibernate both writing the same schema. | High | They **never share a database.** Prisma stays on SQLite (legacy); Flyway owns Postgres alone. |
| R11 | Data loss during migration. | High | Read-only extraction from a **copy** of `dev.db`. Original and `pre-springboot.db` are never written. Record-count and FK reconciliation reports. |
| R12 | Oracle Always Free capacity is not guaranteed; storage and service terms change. | Medium | Provider-independent Compose deployment. Limits are re-verified on OCI's site at deploy time. Nothing paid is provisioned. |

---

## 4. Architectural decisions

**D1: Tenancy model.** A shared Postgres schema. Every environment-owned table has
`environment_id uuid NOT NULL` and a **composite primary key `(environment_id, id)`**. The
existing cuid string IDs are kept as-is. All foreign keys are composite
(`(environment_id, parent_id) → parent(environment_id, id)`), so **the database itself
cannot store a cross-environment reference.** Business uniques become
`(environment_id, name)`. Defence in depth comes from Postgres RLS
(`environment_id = current_setting('app.environment_id')::uuid`) set per transaction, plus
service-layer scoping derived from the authenticated principal, never from the browser.
*Why the composite PK:* provisioning from a template and restoring a snapshot both become
"copy rows with a different `environment_id`" with no ID remapping. Identical IDs and
hostnames can exist in different environments. To be validated in the Phase 1 Hibernate
spike (`@IdClass`); the fallback is a surrogate UUID PK plus `UNIQUE(environment_id, id)`.

**D2: Two identity systems.** `platform_account` (email, Argon2id/bcrypt hash, roles
`TRAINEE | PLATFORM_ADMIN`, verification and reset tokens) owns one or more
`training_environment` rows. Inside an environment, the existing **simulated Windows
sign-in** (Operators, AD-gated portal logins) is kept unchanged as a *second*, simulated
session bound to that environment. No simulated role maps to a platform authority.
Disabling a simulated account only affects the simulated session. The developer's `kraval`
operator and its bcrypt hash migrate as a simulated operator in the developer environment,
and a separate platform account is created for the developer.

**D3: Parallel build, then cutover (strangler with a single switch-over).** The connected
state graph (§2.9) means splitting authoritative storage between SQLite and Postgres per
module would break validators. So:
- The legacy Next.js + SQLite backend stays **fully working** until Phase 9.
- Spring Boot + Postgres is built alongside it, module by module, each verified by ported tests.
- The frontend gets one typed API client with a base-URL switch (`NEXT_PUBLIC_BACKEND=legacy|spring`). Read-mostly, self-contained modules (the Phase 2 vertical slice: **Knowledge Base**) can be switched individually. The simulation core switches at once.
- Rollback = flip the switch back; the SQLite DB is untouched.

**D4: Background jobs.** One Spring scheduler, a bounded worker pool, and work selected
per **active** environment (`last_activity_at` within a configurable idle window; idle
environments cost nothing). Arrival slots and automation runs are claimed with
`SELECT … FOR UPDATE SKIP LOCKED`, and each claim stamps the environment's `epoch`. A
snapshot restore or reset increments the epoch, so any in-flight job whose epoch is stale
aborts its transaction. This fences stale jobs out of restored data.

**D5: Snapshots.** Logical export of every environment-scoped table at one
`REPEATABLE READ` point in time, taken while holding the environment row lock in
`FOR UPDATE` mode (mutations take `FOR SHARE`, so a snapshot waits for in-flight writes
and blocks new ones briefly). The format is versioned gzip'd JSON Lines per table: a
manifest with Flyway schema version, table row counts, and SHA-256. Metadata lives in
Postgres; payloads go behind a `SnapshotStore` interface (local filesystem / S3-compatible,
including OCI Object Storage). Restore checks ownership, then checksum, then schema
version, then takes a pre-restore safety snapshot, then bumps the epoch, then delete and
insert in one transaction, then verifies. Reset = restore from the versioned baseline
template.

**D6: Real-time.** SSE from Spring (`SseEmitter`), same cursor protocol as today
(persisted, env-scoped event table, `Last-Event-ID`). The subscription is authorized
against the platform principal's environment.

**D7: Runtime.** Java **21 LTS** bytecode (`java.version=21`; the local JDK 24 can build
it), **Spring Boot 4.2.0** (current GA on 2026-11-30 per start.spring.io; this replaces
the 3.5.x first assumed here), Maven Wrapper. Containers: `eclipse-temurin:21-jre`
(multi-arch, ARM64). Postgres 17. All images are multi-arch so Apple Silicon dev matches
OCI Ampere A1.

**D8: Modular monolith.** One Spring Boot app, packages per bounded context
(`platform.auth`, `environments`, `snapshots`, `servicedesk`, `directory`, `entra`,
`devices`, `fileserver`, `monitoring`, `incidents`, `knowledge`, `simulation`, `automation`,
`audit`, `jobs`), with ArchUnit rules preventing controllers from reaching repositories
directly. No Kafka, Redis or Kubernetes.

---

## 5. Rollback procedures

| Situation | Rollback |
|---|---|
| Any migration commit is bad | `git switch springboot-migration && git revert <sha>` (or `git switch main`). The main branch is untouched. |
| Need the legacy app | It stays runnable on this branch throughout (`npm run dev`, SQLite, `prisma/dev.db`). |
| Data damaged | `prisma/dev.db` is never written by migration tooling. If ever needed: stop the app and `cp <local-backups>/pre-springboot.db prisma/dev.db` (only with your approval). Logical content was verified identical on 2026-11-30. |
| Postgres import wrong | `docker compose down -v` destroys only the new Postgres volume. Re-run the importer from the SQLite copy. |
| Frontend switched to Spring and broken | Set `NEXT_PUBLIC_BACKEND=legacy` and restart. |
