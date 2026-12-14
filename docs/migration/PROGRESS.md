# Migration Progress Log

**Current phase:** 4. Platform, tenancy, baseline, importer, snapshots and the spring-mode frontend are done; module ports are in progress (terminal, major incidents, mistakes, monitoring, training, portal done; see "Resume here" below).

## 2026-11-30: Phase 0, audit
- Verified git state, backup, DB integrity, toolchain. Baseline recorded (`01-PHASE0-AUDIT.md` §1).
- Pre-existing issues (not regressions):
  1. `zz-operations.test.ts:99` flaky (`fs_gpo_targeting_wrong` sometimes yields no ticket); passed in 2 of 3 runs.
  2. Next.js 16.4.3 `SecurityFatalError` on build/start. **Fixed** by the approved patch to 16.4.6 (`f5e47f6`).
  3. `npm audit`: Prisma 6 transitive advisories (`deepmerge-ts`, `effect`). Dev tooling; goes away when Prisma is retired.

## 2026-11-30: Phase 1, Spring Boot foundation
- Approved installs: Colima 0.10.3, docker CLI 29, docker-compose 5.8, buildx (Homebrew).
- Added `backend/` (Spring Boot 4.2.0, Java 21), `docker/postgres/init-roles.sql`,
  `scripts/backend.sh`. Replaced `docker-compose.yml`: the old file described an untested
  option to point Prisma at Postgres, which conflicts with decision R10.
- Flyway: `V1__platform_foundation.sql`.
- Tests: backend 14/14; legacy `npm test` 291/291; tsc and eslint pass; `next build` passes.
- Container check: `docker compose up --build` → postgres and backend healthy; image arm64 171 MB; backend ~250 MiB RSS.
- `prisma/dev.db` SHA-256 still `30874a40…6ea425d`.

## 2026-11-30: Phase 2 (backend) and Phase 3 core
- Reordered: platform sign-in, environments, provisioning and simulated sign-in were built before the
  KB endpoints. Without them the "vertical slice" would have been an unauthenticated demo.
- Found while porting (pre-existing, legacy, **not fixed**): editing a KB article in the legacy UI
  fails. `ArticleDetail.saveEdit` sends the whole article (incl. `bookmarks`, `ticketLinks`,
  `isBookmarked`) and `updateArticle` spreads it into `prisma.knowledgeArticle.update`, which
  Prisma rejects. Reproduced on a DB copy. The Spring endpoint accepts only an explicit list of fields.
- Decisions recorded in code:
  - Platform admins get no implicit access to trainees' environments (privacy). Foreign or unknown env → 404.
  - Jackson 3 maps an absent `Optional` record component to `Optional.empty()`, so PATCH bodies are
    read as `JsonNode` with explicit presence checks (`UpdateArticle.from`).
  - Simulated sessions live in the platform HTTP session under a per-environment key (`SessionAttributes`).
  - KB `ticketLinks` returns `[]` until tickets migrate.
- Flyway: `V2__tenancy_machinery_and_knowledge_base.sql`. Applied cleanly on top of V1 in the compose volume.
- Tests: backend **33/33** (ArchUnit 3, conventions 5, tenancy 5, auth 5, provisioning 4, KB isolation 10, context 1).
- Compose smoke: a new registration provisions to `FAILED: No 'baseline' template is installed`. This is
  expected until the baseline import lands, and the environment can be retried afterwards.

## 2026-11-30: Baseline template, importer, snapshots
- `scripts/migration/gen-schema.mjs` → `V3` (74 tables) + `legacy/model-map.json`; `gen-entities.mjs` → 74 JPA
  entities/repositories, accepted by Hibernate `validate`. Both have `--check`.
- `LegacySqliteImporter`: SQLite backup-API copy of the source (source opened read-only, never written), one
  transaction under RLS, per-table count reconciliation. Verified against a backup copy of `dev.db`
  (all tables matched; `dev.db` SHA unchanged).
- Baseline: `build-baseline.mjs` seeds a throwaway SQLite DB and runs the legacy startup reconcilers;
  `run-tool.sh install-baseline` imports it, replaces the developer's identity with "IT Administrator"/`admin`,
  verifies the seeded administrator's personal identity remains in no text/jsonb column, drops seeded portal logins, sets an unusable
  admin password. Installed as baseline v1 in the compose DB (78 tables, 5,022 rows).
- New trainees provision to READY with the full organization (compose smoke: register → READY → set sim admin
  password → simulated sign-in → 188 KB articles).
- `PUT /environments/{id}/sim-admin/password`: owner sets the simulated admin password (legacy policy); also break-glass.
- Snapshots (V5): create/list/rename/delete/restore, reset to baseline, quota 5 manual + 1 safety (replaced each
  restore/reset), gzip JSONL v1 with header/trailer counts and SHA-256, `LocalSnapshotStore`, REPEATABLE READ
  export, single-transaction restore with epoch bump. Simulated sessions are bound to the epoch.
- Tests: backend **40/40**, incl. a lossless full-baseline snapshot round trip (per-table md5) and a corrupted-file refusal.

## 2026-11-30: Frontend integration (spring mode)
- `MRTA_BACKEND=spring` (+ `MRTA_BACKEND_URL`): `next.config.ts` rewrites `/api/v1/*` → Spring and the UI's `/api/<x>` →
  Spring `/api/v1/sim/<x>`, which forwards to `/api/v1/environments/<active>/<x>` (active environment from the server
  session only; ownership/READY re-checked per request). Unset = legacy backend, unchanged.
- `SpringFetchBridge` adds `X-XSRF-TOKEN` to state-changing `/api` calls once, so the ~70 components that call `fetch`
  need no edits; platform 401 → `/platform/login`, no active environment → `/platform`.
- Server components (current operator, branding, login account list) read through Spring with the browser's cookies.
- Platform pages `/platform`, `/platform/login`, `/platform/register`: status/retry, open simulator, simulated admin
  password, snapshots (save/rename/delete/restore), reset.
- Every problem document carries `error` (the legacy UI reads `data.error`).
- **C collation required** (Flyway V6): SQLite compares text byte-wise; a locale collation would reorder lists. Compose
  now uses volume `pg17c_data` (initdb `--locale=C`); the old `mrta_pg17_data` volume (test data only) is unused and
  was left in place, not deleted.
- Verified over HTTP through Next (port 3100): register → READY → set admin password → simulated sign-in → `/desktop`
  renders with the organization's branding → KB search → sign out. `npm test` 291/291, backend 41/41, lint clean.
- Correction: the snapshot commit (`4cb2640`) claimed the full-baseline round-trip test passed; that run read a stale
  report (the test didn't compile). Fixed in the compat-layer commit; it passes now. `scripts/backend-test-summary.sh`
  clears reports first so this can't recur.

## 2026-11-30: Device cycle, in progress (paused at user request)

Done (compiles; backend tests 48/48; no controllers or parity cases yet):
- Catalog functions `HardwareCatalog`, `DriverCatalog` (store, newerGood, problem text) and `WindowsUpdateCatalog`,
  checked against legacy outputs by `CatalogGoldenTest` (goldens from `export-catalogs.ts`).
- `JsText.localeCompare` (ICU4J, en-US), checked against Node by `JsTextTest`.
- `devices/DeviceOps` (connectivity, update blocker, pending updates/drivers), `WindowsUpdateService`,
  `DeviceService` (compliance engine, all device actions), `DriverService`, `RegistryService`.
- Convention: where legacy writes and then throws (no transaction), the service uses
  `@Transactional(noRollbackFor = ApiException.class)` so the writes still commit.
- Convention: legacy `prisma.x.update()` always bumps `updatedAt`, so Java calls `touch()` first.

Parity with /devices routes: 197/197. Lessons recorded as conventions below:
- Set every NOT NULL column BEFORE `db.persist`: Hibernate snapshots the INSERT values at persist time.
- `DeviceUpdate` loads follow SQLite's (deviceId, kb) index: order by kb.
- Timestamps stay microsecond (true order). Legacy writes in one request can share a millisecond, so
  their relative order there is timing noise: parity compares such lists order-insensitively
  (`unordered()` in cases.mjs), and /audit is compared that way.
- Where legacy writes, audits, then errors, the service keeps the writes (`noRollbackFor`).

Workstation (processes, volumes, explorer) and per-device Settings ported with routes; parity 230/230.

Device tools ported (`DeviceToolsService`): firewall rules, local users, remote access/sessions, System Tools
maintenance, sfc/DISM, remote apps (catalog export now includes REMOTE_APPS tools). Parity 257/257.

Hardware (`HardwareService`: components from model profiles, faults, read-only OEM diagnostics, on-site cable
reconnect) ported; work orders/parts come with the repairs module. Parity 261/261.
Transaction rule: helper beans that participate in a caller's transaction (`DeviceOps`) use
`noRollbackFor = ApiException.class`; otherwise a 404 thrown inside them marks the transaction rollback-only and a
`noRollbackFor` caller fails at commit with a 500. (Legacy leaks a Prisma error for a deleted device here, so this
path has no parity case.)

File Explorer on a device (`shares/ExplorerService`, `/devices/{id}/files`) ported. FileServerService and
DriveMapService now use `noRollbackFor` FsError/DriveError/ApiException (legacy had no transaction there, and a caught
FsError must not poison the caller's transaction). Parity 286/286; `PEEK=<fragment>` prints legacy responses so a
case that "passes" by failing identically on both sides is easy to spot.

Resolution validator ported (`tickets/ResolutionValidator`, all 75 condition kinds, plus
`onboarding/OnboardingStatusService`). Verified by a second harness, `scripts/migration/parity/validator-parity.mjs`:
2195 checks (every baseline ticket's stored check plus generated checks for every kind over sampled real rows, missing ids
and malformed input) run through the legacy validator on a copy and through the `validate-checks` backend tool on a
verbatim import; results identical (ok, reasons, per-condition breakdown). Dates in reasons use Node's en-US
`toLocaleDateString()` in UTC (`M/d/yyyy`), matching the legacy server under TZ=UTC.

Tickets core ported (`tickets/`): TicketService (create with per-type counters, assign, comment, validated manual status
change with resolution notes and attribution), TicketResolutionService (corrective actions from the audit log, factual
automatic notes, manual notes, access-request notes), TicketQueryService (queue with the shared status/priority/age order,
detail with preview and pending replies), SystemOperators, and TicketLifecycleService as a `MutationSweep` (auto
resolve/reopen/close with conditional updates; part deliveries; major-incident restore/recurrence). Scenario metadata
(156 scenarios, root causes) now exported in catalogs.json. The sweep filter now runs after any response below 500
(legacy sweeps after every handled response, 4xx included). Parity 323/323 including a full fix-elsewhere →
auto-resolve → recur → auto-reopen → auto-resolve → close cycle; `PEEK_FULL=1` prints whole legacy bodies.

Not yet (at the time): major incidents' late-arriving reports wait for the incidents module; the heartbeat (timed auto-close) is not
scheduled yet.

Ticket work notes, KB links (link/unlink), convert-to-draft-article (`knowledge/TicketArticleService`) and the
lifecycle events feed (`/tickets/events`) ported; parity 336/336. Messages to the requester (CUSTOMER comments) answer 501
until the employee conversation engine is ported.

Scenario engine and all 139 generated scenarios ported (`scenarios/`): `Rng` (bit-exact mulberry32, JUnit against Node
values), `ScenarioEngine` (busy resources, excluded requesters incl. signed-in staff via the new
`sim_operator.signed_in_until` column (V8), tier/diversity ordering, one REQUIRES_NEW transaction per candidate,
`writeScenarioTicket`), `CoreScenarios` (the 34 hand-written definitions), `FactoryScenarios` (spec-driven: text,
targeting and voices from catalogs.json `scenarioSpecs`; generic issue and hardware faults), `ExpandedFaults` (47
factory faults) and `ShareScenarios` (19 shared-drive scenarios with their picker). The 17 internal (incident/mistake)
scenarios come with those modules. The registry reads ids from the org-neutral catalog template at boot (no environment
is in scope then) and fills org text at generation time.
Verified by a third harness, `scripts/migration/parity/scenario-parity.mjs`: the same `[{scenarioId, seed}]` plan runs
through the legacy engine on a copy (`scenario-legacy.ts`) and the `generate-scenarios` backend tool on a verbatim import;
ticket numbers per step and a full before/after row diff of every model (`legacy/StateDump`) must match (new ids, run
times and epoch-ms check stamps masked; floats to 13 digits because Prisma's SQLite round trip can drop the last bit).
Result: 0 differing rows over ~1,420 changes for seeds 4242, 99 and 2026, plus each share scenario on a fresh copy.
Prisma semantics matched on the way: `update()` always bumps `updatedAt` (refreshConnectivity, the settings claim), JS
`reduce` sums naively (Java `DoubleStream.sum()` compensates and differs in the last bit).
The parity harnesses share one throwaway owner (`parity-tools@example.test`) because sign-ups are rate-limited.

Simulation sessions and the ticket generator ported (`sessions/`): `SimulationService` (start with baseline repairs,
archiving and per-ticket fault repairs, compliance, seeded initial batch, training re-link; pause/resume with pause
accounting; end with frozen stats; restart; list; results), `SessionStatsService` (score, grade, components, timeline,
achievements, operations), `TicketGeneratorService` (state, workload settings, generate-now, `processArrivals` with the
conditional slot claim), `Workload` (JUnit against Node reference values), `ShareRepairService`, `SimulationLock` (per
environment) and `HardwareService.resetFaultedComponents`. Phases commit separately like the legacy statements so
scenario candidates (REQUIRES_NEW) never wait on uncommitted repairs; bulk updates set `updatedAt` wherever Prisma's
`updateMany` would. Verified by `scenario-parity.mjs --session` (12 scenarios, then start/pause/resume/end/end/start/start
with fixed seeds): 0 differing rows over 448–534 changes for two seeds, every step's result identical. HTTP parity adds
the non-random simulation and ticket-generator endpoints (360/360). The heartbeat that calls `processArrivals` is still to
be scheduled; `auditRequesterConflicts` comes with the requester-policy admin route.
Observed once: a ticket PATCH case failed in one HTTP parity run and passed in the next three (timing; watch it).

Ticket hints ported (`hints/`): `TicketHintService` (factory guides filled from the exported specs, admin-mistake
follow-up guides from `guideJson`, every check-kind builder, multi-step merging, judgment-call hints, KB article lookup
via the new `scenarioArticles` catalog export, reveal tracking with activity + audit), `ShareHints` and
`HintController` (GET/POST `/tickets/{id}/hints`). HTTP parity adds 135 hint cases, including all three levels for 40
seeded tickets (495/495). Incident tickets still fall back to check-based hints until the incidents module brings its
guides. The intermittent ticket PATCH failure was a wall-clock time in the resolution note: those cases now use
`maskClock`.

Activity timeline, attachments, employee conversations, printers and repairs ported:
- `timeline/`: `TicketEventService` (the projector as a `MutationSweep` @Order(30): per-environment cursor, activities,
  comments and audits → `TicketEvent` with `ON CONFLICT (environment_id, dedupe_key) DO NOTHING`; staff timeline),
  `TimelineStreams` (SSE port of `sse.ts`: 1 s poll, `activity`/`ticket`/`end` events, keep-alives, Last-Event-ID) and
  `TimelineController` (`/tickets/{id}/activity`, `/tickets/{id}/stream`).
- `attachments/`: 2 MB limit, type from extension, sanitized names, download with `nosniff` + CSP sandbox. Deliberate
  deviation: an upload to a missing ticket answers 400 "No Ticket found" (legacy leaks a raw Prisma error).
- `conversations/`: `Persona`, `Intents`, `SituationService` (live observable state per check kind and the factory
  scenario views), `ReplyEngine` (rule-based replies and follow-ups) and `ConversationService` (schedule with the unique
  pending key, conditional claim, delivery with the employee restart action, Pending User → In Progress, follow-ups,
  reply validation). CUSTOMER comments now schedule replies. `jobs/Heartbeat` (@Scheduled, per READY environment inside
  its environment scope) delivers due replies every second; arrivals and the lifecycle sweep join it later.
  Verified by `scenario-parity.mjs --replies`: 14 technician messages on every open baseline ticket (182 replies) and
  every ported scenario's requester situation (135 tickets, 112 observation kinds), all identical to legacy.
- `printers/` (list, the seven actions incl. toner/fuser from stock) and `repairs/` (work orders: create, diagnostics,
  diagnosis, reserve, on-site repair, verify, cancel; spare parts with ordering and receipt).
HTTP parity: 628/628 (timeline, attachments, conversation scheduling, printers, a misdiagnosed replacement, a service
call and cancellations). Validator parity 2195/2195, session parity 0 differing rows, backend tests 53/53.

- `assets/` (list with search/filters, detail with device, maintenance history and related tickets, lifecycle, the
  check-out/transfer/check-in/repair/retire actions) and `policies/` (GPOs with links, drive maps and gpupdate reports;
  Intune configuration policies CRUD). HTTP parity 687/687; a missing employee answers "No Employee found" where
  legacy leaked Prisma's message (`missingRecord` mask, same 400).
- `operators/` (staff logins: list, linkable employees, create with full staff provisioning — employee, groups, Entra,
  license, a laptop from storage or a newly bought one — role changes with group changes, delete login (tickets back to
  Unassigned, incidents unowned), deletion impact, disable/reactivate/permanent delete with identity removal, admin
  password reset) and `/auth/password` (own password; other sign-ins end via `sessionsRevokedAt`, this browser's is
  re-stamped). `onboarding/ComputerAssignmentService` ports computerAssignmentService (naming, eligibility, reservations,
  assignment) and nextAssetTag. V9 adds legacy's missing `@unique` on `sim_operator.employee_id/staff_employee_id`.
  Ending sessions counts 1 when the login was signed in (one tracked sign-in per login). HTTP parity 747/747.
- `onboarding/` (wizard options, computer availability/auto-assign/reserve/autofill/release, the guided flow with one
  transaction per step so a failure keeps earlier steps and releases the computer). HTTP parity 775/775.
- `shares/FileServerAdminService` + `FileServerController` (File Server Manager: servers with SMB/volume/reachability,
  server detail with connections and history, capacity/cleanup/DNS A record/power-on, share create/rename/update,
  share/NTFS/folder permissions and inheritance with copy). Permission lists follow legacy's composite-unique index
  order (groupId, type). HTTP parity 850/850. `tickets/[id]/access-request` moves to the portal phase: requests are only
  created by the portal and approval queues Automated Support, both ported there.
- `terminal/` (POST `/terminal/run`): `CommandService` ports commandService.ts (every command: session targeting,
  maintenance spellings from the catalog's exported RegExps, infra reports, net user/localgroup, ipconfig, ping/tracert/
  Test-NetConnection, nslookup, netstat, processes, sfc/DISM, services, PnP/pnputil, reg and *-ItemProperty, AD/Entra
  cmdlets, local users, firewall rules, printers, BitLocker, Windows Update) and `ShareCommands` ports shareCommands.ts
  (net use, SMB cmdlets, Test-Path/Get-Acl/dir/type on network paths, gpupdate/gpresult, DNS records). The service is
  not transactional: each read and each service call runs in its own transaction, so an error legacy catches and prints
  never rolls back an earlier step; an uncaught one is the route's 400 `{ error }`. `Js` holds the JavaScript behaviour
  the output depends on (Number(), toString(16), V8 date parsing, `hour12: false` → 24:00). Legacy quirks kept: an
  omitted `-Identity`/printer name matches the first row (Prisma ignores `undefined`). Two cases where legacy leaks a raw
  Prisma error print a plain message in Spring (masked in parity). `DeviceToolsService.createFirewallRule` added.
  HTTP parity 1130/1130 (280 terminal cases). Note: `run-parity.mjs --only <group>` skips the sign-in cases, so
  every request is a 401 on both sides — always judge a port by a full run.

- `incidents/`: `MajorIncidentService` + `MajorIncidentController` port the technician half of majorIncidentService.ts
  (list with `_count`/ticketCount, detail with tickets/progress/closure/allowedTransitions, own, note, identify incl.
  late documentation, status transitions with the conditional update and the lifecycle sweep after Resolved,
  communicate → notifications + customer comments). Incident templates, INCIDENT_POLICY and INCIDENT_TRANSITIONS are
  exported to catalogs.json (`incidents`); TicketHintService has `incidentGuide`. Parity fixture:
  `scripts/migration/parity/fixture-legacy.ts` starts MI0001001 (WSUS outage, deterministic) on the run's private copy
  before both sides start, and Spring imports that copy. The fixture exposed a terminal bug: wrapping a service call in
  a plain `TransactionTemplate` rolled back what a `noRollbackFor` service commits (the failed WINDOWS_UPDATE_* audit,
  partial install results). `common/tenancy/ServiceCall` runs a step so the participating service decides commit vs
  rollback; terminal and onboarding steps use it. When an outer step wraps a service, use `ServiceCall`, not
  `TransactionTemplate`. The runner now lists the audit events one side has more of whenever `/audit` differs.
  HTTP parity 1190/1190, backend tests 61/61.

- `mistakes/`: `MistakeService` ports mistakeService.ts: `processAdminActions` (a `MutationSweep`, @Order(10), before the
  lifecycle sweep as in legacy withApiErrors), every `assess()` rule, secondary tickets via
  `ScenarioEngine.writeScenarioTicket` (duplicate check, excluded requesters), `reconcileMistakes`, and
  `assessAction` behind `POST /risk` (`RiskController`). `ACTION_RISK` is exported to catalogs.json (`actionRisk`).
  Password reset now answers with the row as legacy returns it (Entra fields from before syncToEntra).
  **Mistakes suite:** the main HTTP suite has no simulation session, so mistakes are never judged there.
  `run-parity.mjs --suite mistakes` runs `cases-mistakes.mjs`; its fixture (`fixture-legacy.ts mistakes`) adds an ACTIVE
  MEDIUM session that owns the open tickets, with the generator off. It covers 13 of the 14 kinds plus duplicates,
  connected changes and corrections. Software deployment is not covered, because legacy fails 12% of deployments at
  random. Result: 54/54 on three runs in a row. `KEEP_DIR=1` keeps the run's legacy DB for inspection.
  **Known legacy-side flakes** (the 5 s heartbeat races a request's own sweep): occasionally a ticket is resolved by
  "Resolution Monitor" instead of the request, or a duplicate secondary ticket appears. A failing case that passes
  on a rerun is this. Main suite: 1193/1193 (one rerun hit an `[incidents] /tickets` flake). Backend tests: 61/61.

- `monitoring/`: `MonitoringService` + `MonitoringController` port monitoringService.ts and its 4 routes (dashboard,
  topology, targets/alerts/supported sensors, sensor detail; admin: discover, add/remove device and sensor, pause/
  resume, thresholds; any staff: acknowledge, ticket from alert). Readings use the same deterministic hash/wave
  (`MonitoringMathTest` pins them to Node's output). Polls are serialized per environment with legacy's 4 s gate.
  Correlation opens incidents through the new `MajorIncidentService.createMonitoringIncident`. Legacy reads a
  device's sensors in unique-index order (type, target), and the port does the same.
  **Polling gap until the heartbeat is ported:** Spring polls only when monitoring is used (dashboard, topology, admin
  actions), while legacy also polls every 5 s. `run-parity.mjs --suite monitoring` (`cases-monitoring.mjs`) therefore
  follows every state change with a forced poll (`resume` with no target) and masks measured values, sample series and
  availability. Result: 93/93, including correlation into MI0001002. Main 1193/1193, mistakes 54/54, tests 64/64. The
  runner now shows where long strings start to differ.

- `training/`: `TrainingService` + `TrainingController` port the 3 training routes (scenarios with the caller's 5
  latest attempts and related ticket; start → 201; complete → rubric: root cause 50, work notes 30, not reopened 20,
  pass at 70; every failure is a 400 like legacy). A missing attempt returns "No TrainingAttempt found" (legacy leaks
  Prisma internals, so parity compares only status and shape). The mistakes suite now masks `HH:MM:SS UTC` in ticket
  notes, because a sweep can land in the next second. Main 1203/1203, mistakes 54/54, monitoring 93/93, tests 64/64.

- `portal/` + `shares/AccessRequestService`: the employee persona.
  - **Sign-in:** EMPLOYEE logins go through `PortalSignInService`. Bad passwords count toward AD lockout (5), the
    AD/Entra state can refuse sign-in with a 403, and sign-in logs are written.
  - **Portal routes:** they take a `PortalActor` (legacy requireEmployee: staff get 403, a revoked or blocked account
    ends the sign-in with a 401, and a pending password change gives 403 except on `@AllowPendingPasswordChange`
    routes).
  - **Endpoints:** all 12 /portal routes, including the SSE stream, intake (`PortalIntakeService`: topics, existing
    fault, simulated fault on the reporter's own resources, manual triage), access requests (submit, owner and admin
    decisions, fulfil, staff panel `/tickets/{id}/access-request`) and admin `/admin/portal-accounts`.
  - **Flyway V10:** `audit_event.actor_id` uses ON DELETE SET NULL (legacy Prisma's default for the optional
    relation). Without it, deleting a portal login was blocked.
  - **Automated Support:** queueing only at this checkpoint (completed in the next one, below).
  - **Tests:** `run-parity.mjs --suite portal` passes 99/99. It covers simulated fault (USB, the only single-candidate
    topic), existing fault and manual triage. The terminal cases now mask `h:mm:ss AM/PM`. Main 1203/1203, mistakes
    54/54, monitoring 93/93, tests 64/64.

- `automation/`: Automated Support, complete.
  - **Playbooks** (`Playbooks.java`, 26 kinds, as playbooks.ts): `inspect`/`issue` only read, and `fix` calls the
    console services as `automation.support`. Each kind has `authorize` where a human decision is needed (approval,
    disabled account, failed hardware, broken GPO).
  - **Executor** (`AutomationService`): eligibility (all codes incl. UNSUPPORTED, UNAUTHORIZED, BUSY) and the
    persisted plan JSON (same shape as legacy).
    - It claims one step per run per tick with a conditional update and a lock token, retries up to 3 times, and
      re-checks ownership before every change. `failRun` hands back to the queue with a handoff note; `endRun`
      covers TAKEN_OVER and CANCELLED. `automationNotes` writes the resolution notes, and `resolveAfterAutomation`
      performs the resolution.
    - Each part of a step commits on its own. A fix runs in its own transaction, so a failed change rolls back
      completely and the failure is recorded afterwards (legacy could leave half of a multi-service fix applied).
  - **Takeover:** `POST /tickets/{id}/automation {action:"take-over"}`, and `assignTicket` (assign or unassign) stops
    an active run.
  - **Heartbeat:** `Heartbeat.automationSteps` runs every second (legacy's 1-second automation timer): due steps, a
    lifecycle sweep after any, then the timeline projection, which now runs every second regardless.
  - **Configuration:** `mrta.automation.enabled` now defaults to **true** (legacy: on unless "false"), and
    `mrta.automation.step-ms` is `MRTA_AUTOMATION_STEP_MS` (2500). docker-compose passes both through.
  - **Parity runs:**
    - Every suite except `automation` needs the backend started with automation off:
      `MRTA_AUTOMATION_ENABLED=false docker compose up -d backend`.
    - `--suite automation` needs `MRTA_AUTOMATION_ENABLED=true MRTA_AUTOMATION_STEP_MS=3000`.
    - The harness reads the container's environment and refuses a mismatch. It also refuses to start while the
      legacy port is busy: an interrupted run, such as piping into `head`, leaves `next dev` behind and the next
      run would compare against that server's stale database.
  - **`--suite automation`** passes 59/59, and the run outcomes were checked in both databases. It covers four
    approved access requests: a full SUCCEEDED run that resolves the ticket, a take-over through the panel, a
    technician assigned mid-run, and a ticket returned to the queue. Cases can now poll with `until`/`timeoutMs`.
    Not covered by parity: a failing fix (`failRun`), and connect/inspect on a device (no portal topic
    deterministically produces an automatable device fault).
  - **Mistakes suite:** now compares the results timeline's bucket count and totals, not each minute bucket's
    split, which flaked when a ticket landed on a minute boundary.
  - **Results:** main 1203/1203, mistakes 54/54, monitoring 93/93, portal 99/99, automation 59/59, tests 64/64.

- Admin: `GET /admin/requester-policy` (admin only, the fixed rule) and `POST /admin/reset-organization`
  (`sessions/AdminOrganizationController`).
  - Legacy reset re-ran `prisma/seed.ts` on its single database. Spring delegates to the environment's own reset to
    the baseline template (`SnapshotService.reset`).
  - That reset takes a SAFETY snapshot first, so it can be undone. It only touches the environment in scope and
    bumps the epoch, which ends every simulated sign-in, as legacy's wiped Session table did.
  - It needs both the simulated ADMIN and the platform account allowed to manage the environment, so a simulated
    admin never gets platform rights.
  - **Tests:** the reset itself is covered by `SnapshotIT.resetReturnsToBaselineKeepingTheOldStateAsSafety`. The
    main suite adds the policy, plus a technician's 403 on both routes with PERMISSION_DENIED audit rows (1210/1210).
    The legacy reset is never run by parity, because it would reseed through `prisma/seed.ts`.
- Heartbeat jobs (`jobs/Heartbeat`), as legacy's 5-second heartbeat, per READY environment:
  - processAdminActions → lifecycle sweep → processArrivals (after a "generated" arrival, `maybeStartMajorIncident`)
    → `expireTemporaryAccess` → `pollMonitoring`. Each step fails on its own.
  - The startup `auditRequesterConflicts` runs once per environment per process, on its first tick.
  - Major incidents: `incidents/MajorIncidentGenerator` ports `startMajorIncident`, `maybeStartMajorIncident` and the
    late reports of `syncMajorIncidents`. The sweep calls `lateReports` after the restore/recurrence half.
  - **Scheduling fix:** Spring's scheduler runs every fixed-delay task on ONE thread (virtual threads or not). A job
    that walked every environment itself blocked the 1-second automation/reply jobs behind a slow round. Each tick
    now hands one task per environment to that job's own small platform-thread pool (heartbeat 3, automation 2,
    replies 1; `mrta.heartbeat.workers`), skipped while the previous one still runs. Platform threads, because on
    Java 21 a virtual thread blocking inside `synchronized` pins its carrier, and the container has 2 CPUs.
  - `LegacyToolRunner` fences its environment while a tool compares state: RESTORING, then a 6-second wait, then
    READY again. This keeps the heartbeat away during that window.
  - **Tests:** `scenario-parity.mjs --incidents` covers every template from a seed, EASY's eligible set, the
    post-arrival roll in a HARD session, an incident with independent device faults, and late reports at +100/150/300 s
    (2→3→4→5 tickets on both sides). Result: 0 differing change lines. That harness now prints the fields that differ
    and masks wall-clock text (times of day, `*PerHour`, `ms`).
  - Suites: main 1215/1215 (a wait for pending requester replies before the incident cases), mistakes 54,
    monitoring 93, portal 99, automation 59, backend 64.
  - The harness compares same-instant timeline events in a fixed order, because a request's event and the
    projector's can land in either order on both sides. The override response's ticket status is a race on both
    sides, because the first automation step is due at once.
  - **Known:** the dev Postgres holds about 249 READY environments left by parity runs. All are owned by
    `@example.test` harness accounts. There is no environment delete yet, and that feature is still to build. They
    have not been removed, pending the owner's OK.
- Environment deletion: `DELETE /api/v1/environments/{id}` with `{"confirmName": "<exact name>"}` (owner only).
  - Order: marked DELETING first and committed, so the heartbeat and simulator stop using it. Then one transaction
    clears every registered table, the snapshot rows and the environment. Snapshot files go after commit.
  - Platform audit `ENVIRONMENT_DELETED`. The browser's active environment is cleared if it was this one.
  - Refused: another owner's environment (404), a wrong or missing name (400), a template (owner-less, so 404, and the
    service checks again), and one being restored or reset (409).
  - Code: `snapshots/EnvironmentDeletionController`, `SnapshotService.deleteEnvironment`. Tests: two cases in
    `SnapshotIT` (66 backend tests).
  - The harnesses (run-parity, scenario-parity, validator-parity; `spring-env.mjs`) now delete the environment they
    imported unless `KEEP`/`KEEP_DIR` is set. Verified: the environment count stays the same across a run of each.
  - The roughly 260 environments left by earlier runs are still there, pending the owner's OK to remove them.
- Frontend on Spring, every route and page:
  - `scripts/migration/route-coverage.mjs`: every legacy API route (`src/app/api/**/route.ts`, by method) has a Spring
    mapping: 195/195.
  - Server-rendered pages that read Prisma now read through Spring in spring mode (`backendGet`, browser cookies):
    `/sessions`, `/session/[id]`, `/session/[id]/details` and the portal's title.
  - Session details was rendered server-side from `sessionDetailsService`. It is now a route on both sides: legacy
    `GET /api/simulation/sessions/[id]/details` (additive, calls the existing service) and Spring
    `SessionDetailsService`. Parity: mistakes suite 55/55 (details of a session with tickets, attempts, hints and
    audits), main 1217/1217.
  - `GET /simulation/sessions` gains `received` on both sides, which the sessions page shows.
  - **`instrumentation.ts` does nothing in spring mode.** Before this, a spring-mode frontend still ran legacy startup
    (organization, admin migration, reference data) and the 5-second scheduler against `DATABASE_URL`, by default the
    real `prisma/dev.db`.
  - Spring builds go to `.next-spring` (`MRTA_NEXT_DIST_DIR`), because Next bakes rewrites into a build:
    `npm run build:spring`.
  - `npm run test:browser:spring` (`SMOKE_BACKEND=spring`):
    - provisions a fresh environment for a throwaway platform account (`browser-smoke@example.test`) and sets the
      simulated admin's password from `.env`. The baseline's administrator is `admin`, not `kraval`; the username is
      read from `sim-admin`.
    - every tab signs in to the platform and activates that environment. The environment is deleted at the end.
    - Result: 23/23 steps, 0 console messages, the same walk-through as legacy, live section included. In it,
      Automated Support fixes the employee's laptop, the validator passes, updates stream into two tabs without a
      reload, and the ticket closes after 60 s.
  - The live section now reads only through the API as the administrator (free employee, intake result, Automated
    Support's audit trail, device state, run status). Before, it read Prisma. One script now serves both backends.
    The corrective-action check is stricter: at least one real fix, not just a connection.
  - Smoke fixes, applied to both modes:
    - Sign out, then leave the desktop. `/login` redirects a signed-in user back to the desktop, whose pollers then ran
      as the next user.
    - "Closes automatically" waits for both CLOSED and the TICKET_CLOSED event. The stage follows the status and the
      event is projected a moment later; this was the earlier legacy flake.
    - The spring environment is deleted only after Chrome closes.
  - Results: legacy smoke 23/23, spring 23/23, both with 0 console messages. `dev.db` unchanged.
  - The legacy smoke now leaves the desktop before switching identity. Before, the open desktop polled staff routes as
    the newly signed-in employee, which was correctly refused but logged as console errors.
  - Legacy, after these changes: build OK, `npm test` 291/291, browser smoke 23/23, `prisma/dev.db` unchanged (same
    SHA before and after). One earlier legacy smoke run failed "closes automatically after 60 seconds": the tab saw
    CLOSED before the projector wrote TICKET_CLOSED. That is a pre-existing race; the rerun passed.
  - **Backend memory:** the container was OOM-killed at 768 MB (kernel cgroup OOM: heap 60%, plus metaspace, code
    cache and threads). Dev compose is now 1 GB, with the heap at 50% (Dockerfile `MaxRAMPercentage=50`).

## Resume here
1. `docker compose up -d` (Postgres + backend), then `scripts/backend.sh -q -DskipTests package && docker compose up
   -d --build backend`. The backend is up when `/actuator/health` answers 401.
2. `node scripts/migration/parity/run-parity.mjs > <scratchpad>/parityN.log` (full run only: `--only` skips sign-in,
   so every case is a 401). Then `scripts/backend.sh test` and commit.
3. Then continue the remaining work, in this order:
   - Done: mistakes and `/risk`, monitoring, training. Run all three suites: `run-parity.mjs`, `--suite mistakes`, `--suite monitoring`.
   - Done: portal, access requests. Suites: main, `--suite mistakes`, `--suite monitoring`, `--suite portal`.
   - Done: Automated Support (`--suite automation`, backend with automation on; every other suite with it off).
   - Done: admin requester-policy, reset-organization.
   - Done: heartbeat jobs (arrivals + major incidents, sweep incl. late reports, monitoring polls, access expiry,
     requester audit). Engine check: `scenario-parity.mjs --incidents`.
   - Done: environment deletion + harness cleanup.
   - Done: frontend on Spring (route coverage, pages, spring browser smoke 23/23 incl. live).
   - Snapshots end-to-end, Playwright, acceptance tests §28/§29,
     Oracle Cloud/ARM64 deployment docs (no public deploy, no purchases without permission).

- **§28 multi-tenant acceptance test: 18/18** (`node scripts/migration/acceptance/tenant-acceptance.mjs [--keep]`,
  against the compose stack with Automated Support on).
  - Two trainees, each with its own cookie jars, work through the API as browsers do. Isolation is also checked
    from outside the app: an md5 fingerprint of each environment's people (AD/Entra state), group memberships,
    servers' services, device adapters and tickets, read as the owner role, which bypasses RLS.
  - Steps covered:
    - A ticket in A: absent from B's queue, 404 by id, no row in B.
    - DNS stopped in A while B stays Running.
    - A VPN-Users grant in B; the same ids stay untouched in A.
    - Two concurrent Automated Support access-request runs (Finance in A, Operations in B; same employee id in
      both): each grant stays in its own environment.
    - Snapshot, then four changes, then restore: A matches the snapshot's fingerprint, simulated sign-ins end and
      a safety snapshot is kept; B is unchanged and can't list A's snapshots.
    - `docker compose restart backend`: both fingerprints are unchanged.
  - Accounts: `acceptance-a/b@example.test`, registered on the first run. Each run deletes their previous
    environments and its own.
- Fix: an SSE stream's ASYNC completion dispatch re-ran `EnvironmentScopeInterceptor.preHandle`. When the
  environment had been deleted in between, it threw after the response was committed (5 ERROR logs per smoke
  cleanup). It now ends quietly in that one case; the first dispatch still enforces ownership. Backend tests
  66/66. Spring smoke 23/23 with 0 backend ERRORs.

- **§29 deployment acceptance test: 17/17** (`node scripts/migration/acceptance/deploy-acceptance.mjs`).
  - What the test does:
    - Builds the production images and starts `deploy/compose.prod.yml` as a throwaway project, `mrta-accept`,
      with its own volumes and generated passwords, on 127.0.0.1:8088 over plain HTTP. It removes the project
      afterwards.
    - Covers:
      - arm64 images, with the JVM and Node running aarch64;
      - a clean start in about 30 s and Flyway V1–V10;
      - baseline install;
      - two trainees and their environments;
      - the Service Desk lifecycle, where resolution needs a structured resolution and the fault fixed;
      - DNS troubleshooting with the monitoring sensor going UP → DOWN → UP;
      - an SSE event through Caddy in about 0.5 s;
      - snapshot restore;
      - restarting all containers;
      - backup and restore;
      - 14 security-boundary checks;
      - a secrets scan of images and tracked files;
      - measured resources.
  - New files:
    - `Dockerfile.frontend` (Next standalone, spring mode, non-root);
    - an allowlist `.dockerignore`, so `.env` and `dev.db` can't enter an image;
    - `deploy/compose.prod.yml`: only Caddy publishes ports, and there are no default passwords;
    - `deploy/Caddyfile`: security headers, `/actuator` blocked, the API sent straight to Spring so rate limits see
      the client's address;
    - `deploy/backup.sh` (pg_dump plus snapshot files plus SHA-256), `restore.sh` (needs `--yes`) and
      `install-baseline.sh` (streams the seed over stdin);
    - `docs/DEPLOYMENT.md` (OCI Always Free, 20 sections, measured resources);
    - `scripts/migration/acceptance/lib.mjs`, shared by §28 and §29.
  - Found and fixed while building it:
    - a Caddy global `email` with an empty value breaks the config, so it was removed;
    - a bind mount from macOS's temp directory is invisible to Colima, so the baseline now streams over stdin;
    - ESLint was linting `.next-spring`, so that directory is now ignored.
  - Measured idle (two environments): backend 423–435 MiB, postgres 77–83 MiB, frontend 64 MiB, caddy 12 MiB.
    Database 28 MB; backup 1.5 MB.
- Regression: §28 18/18 on the dev stack after the refactor; legacy build OK; lint 0 errors (2 old warnings in
  `export-catalogs.ts`); `dev.db` unchanged.

## 2026-12-02: Test-environment cleanup and the developer data import (user-approved)
- **Cleanup**, approved by the user on the condition that only disposable `@example.test` environments are deleted.
  - Before:
    - 51 accounts, all `@example.test` (0 real);
    - 260 environments: 211 DEVELOPER (the parity harness's imported copies), 48 TRAINEE, 1 TEMPLATE.
  - Backup first: `backups/dev-postgres-20261202T035925Z/` (pg_dump, 164 MB, plus snapshot files and SHA-256). I restored it to a scratch database:
    the environment, ticket, employee, audit and account counts were equal; the scratch database was then dropped.
  - New tool `run-tool.sh purge-test-environments`. It uses the API's own deletion path and dry-runs unless
    `--mrta.purge.execute=true`. Only `@example.test` owners are eligible; templates and accounts are never touched.
    - Dry run: 259 eligible, 0 others.
    - Executed: 259 deleted, 0 failed.
  - Afterwards:
    - only the template remains; no table holds orphaned rows;
    - the template matches the backup table for table, except `sensor_sample` and `monitor_alert` (the rolling
      6-hour monitoring window moving on between the backup and the stop);
    - `VACUUM FULL` took the database from 3.3 GB to 23 MB.
  - Found: the tools started the background jobs. `run-tool.sh` and `install-baseline.sh` now pass
    `--mrta.heartbeat.enabled=false`.
- **Developer import.**
  - Fresh copy: `backups/dev-db-20261202T041626Z/dev.db`, read-only (mode 400). SHA-256 matches the original; `integrity_check` ok; no foreign-key
    violations.
  - Owner: a platform account for the developer, registered in local Postgres. Its generated password is in
    `backups/developer-account.txt` (mode 600, gitignored).
  - Imported with the backend stopped into a new DEVELOPER environment, `0be3de07-46b7-42d6-b77a-a0b38febabe5`. No other environment was touched.
    The first import was discarded because the running backend had already simulated on top of it.
  - Validation, with new `scripts/migration/validate-import.mjs`: **78/78 tables identical value for value, 8,901
    rows**. That means the same ids (so relationships hold), and every column equal after normalizing storage
    formats only.
  - Usable: platform sign-in, then the environment is activated, then `kraval` signs in to the simulation with the
    existing password.
  - `prisma/dev.db` and `<local-backups>/pre-springboot.db` unchanged.

## 2026-12-02: Platform page completed (snapshots, environments, account)
- **Snapshots:** inline rename, and inline confirmations for restore, delete and reset (no browser `prompt` or
  `confirm` boxes). The quota is shown, with a message when it's full.
- **Environments:** create, and delete after typing the name. The imported developer environment is labelled
  "imported data", and resetting it shows a stronger warning.
- **Account:** password change, backed by the new `POST /api/v1/auth/password`.
  - It needs the current password, is rate limited, and follows the password policy.
  - The session id changes and everything is audited.
  - Covered by `AuthIT`.
  - `EnvironmentView` now includes `kind`.
- **Browser smoke (spring)** has five new steps:
  - save and rename;
  - restore: a ticket made after the snapshot is gone, simulated sign-ins ended, a safety snapshot is listed;
  - delete, back to 0 of 5;
  - the environment limit message, then delete after typing the name, then create to READY;
  - change the password, the old one refused, then change it back.
  - The smoke now closes the simulator tabs before the platform steps. A step can declare the exact refused
    request it provokes; any other console error still fails the run.
- **Results:**
  - spring smoke 28/28, no unexpected console messages;
  - legacy smoke 23/23;
  - backend 67/67;
  - build and lint clean (0 errors).

**Readiness:**
- The rehearsal passes every §29 step locally on arm64.
- Not proven until a real deployment, which needs your go-ahead:
  - Let's Encrypt issuance on a real domain (the rehearsal is plain HTTP);
  - OCI networking and firewall;
  - behaviour under many concurrent trainees.
- No public deployment and no cloud resources were created.

Next (Phase 9 cutover):
- snapshots in the browser (platform page);
- a rollback rehearsal (switch the frontend back to legacy);
- making spring mode the frontend default.

Retiring the legacy routes, and a final import of `dev.db` (copy), need the user's decision.

## 2026-12-02: Idle environments, log rotation, full-stack compose, environment customization
- **Inactive environments use no background resources.** `Heartbeat` skips TEMPLATE environments and any environment
  without a request for `mrta.heartbeat.idle-after` (default 30 min); the next request (`last_activity_at`) wakes it.
  `HeartbeatSchedulingTest` (Mockito, no database): only live environments are dispatched, each job inside its own
  `EnvironmentContext`.
- **Log rotation:** both compose files cap every container's logs at 3 × 10 MB (`x-logging` anchor).
- **`docker compose up --build` runs the whole app** (postgres, backend, frontend on `localhost:3000`, spring mode).
  `deploy/backup.sh` etc. also work on the dev stack with `MRTA_COMPOSE_FILE=docker-compose.yml` (bash 3.2 fix for
  empty arrays). `MRTA_HEARTBEAT_ENABLED` is passed through so harnesses can freeze an environment.
- **Environment customization (§11)**, port of `organizationMigrationService` per environment:
  - `OrganizationMigrationService` (plan/apply/verify, same rules, same text), `EnvironmentCustomizationService`
    (safety snapshot first, then apply + verification in one transaction with the environment row locked, epoch bumped
    so simulated sessions and in-flight jobs are fenced, platform audit `ENVIRONMENT_CUSTOMIZED`).
  - API: `POST /api/v1/environments/{id}/customization/preview` (read-only) and `/apply` (owner only; 409 on conflicts,
    no-op or failed verification, nothing written).
  - Platform page: "Customize" panel: form, preview (conflicts, counts, examples, what is kept), confirmation, verification lines.
  - Fixed in both implementations: with an unchanged prefix, open tickets got notes like "<prefix>-DT0036 is now <prefix>-DT0036".
  - Tests: `EnvironmentCustomizationIT` (2: rename + isolation + restore of the safety snapshot; invalid, no-op,
    collision, foreign owner). Parity `scripts/migration/parity/customization-parity.mjs`: five targets (full rename, names
    only, domains only, invalid, current) on the baseline (912 changes) and on a copy of the developer data (932 changes,
    7 ticket notes): plans, stored values, organization row, notes and audit identical. Needs the backend started with
    `MRTA_HEARTBEAT_ENABLED=false` (it checks).
- Results: backend 71/71; legacy `npm test` 291/291 (one run hit the known flaky `zz-operations.test.ts:99`, recorded in
  Phase 0; the rerun passed); spring browser smoke 29/29 (new customization step); `tsc`, `eslint` clean.

## 2026-12-02: Platform accounts (verification, recovery, settings, deletion, administration)
- Flyway **V11**: `platform_account.session_epoch`, `platform_mail_outbox`. Applied to the dev database after a verified
  backup (`backups/dev-postgres-before-V11-*`).
- **Mail:** `MailOutbox` (row in the caller's transaction) → `MailDispatcher` (SMTP via `MRTA_SMTP_*`; body removed once
  sent; 5 attempts; rows older than 2 days removed). No SMTP host: mail stays queued. Development outbox
  `GET /api/v1/dev/outbox` and `/platform/dev-outbox`, only with `MRTA_DEV_OUTBOX=true` (dev compose; forced off in prod).
- **Email verification:** a link at registration (24 h, one use, SHA-256 stored), resend, `POST /auth/verify-email`.
  `MRTA_REQUIRE_VERIFIED_EMAIL=true`: registration doesn't sign in, sign-in answers 403 `email_not_verified` (only after
  the password matched). Confirmation is a button, not a page load (mail scanners).
- **Password reset:** `POST /auth/password-reset/request` (always 202, rate limited) and `/confirm` (1 h, one use; ends
  every session; counts as verification; "your password was changed" mail).
- **Sessions follow the account:** `AccountSessionFilter` (every 10 s per session): disabled/deleted account or moved
  epoch (reset, change elsewhere, disable, delete) ends the session; role and name changes refresh the principal.
  A password change keeps the caller's own session and ends the others.
- **Account:** `GET/PATCH/DELETE /api/v1/account` (name; deletion needs the password and "DELETE", deletes every owned
  environment, anonymizes the row, keeps the audit history).
- **Platform Administrator:** `/api/v1/admin/{overview,accounts,accounts/{id}/status,accounts/{id}/role}` (SecurityConfig
  `hasRole` + service check; never any access to environments; at least one active administrator always remains).
  First administrator: `deploy/grant-admin.sh <email>` / `run-tool.sh grant-platform-admin` (promotes an existing account).
- UI: forgot/reset/verify pages, login notices, "check your email", account panel (name, confirmation status, deletion),
  `/platform/admin`.
- DEPLOYMENT.md: mail settings, first administrator, rolling back a failed update; log rotation text corrected.
- Results: backend 78/78 (new: `AccountLifecycleIT` 5, `RequiredEmailVerificationIT`, `MailDispatchIT` with Mailpit);
  spring smoke 32/32 (new: rename, forgot password via the dev outbox, admin page); legacy build and lint clean.

## 2026-12-02: Snapshot object storage, byte quota, retention
- `S3SnapshotStore` (AWS SDK v2 `s3` with the JDK URL-connection client; netty/apache excluded) behind the existing
  `SnapshotStore` interface; `MRTA_SNAPSHOT_STORE=s3` + `MRTA_S3_*` (OCI: the S3 compatibility endpoint, path-style,
  a Customer Secret Key). The local store stays the default.
- Byte quota per environment (`MRTA_SNAPSHOT_MAX_BYTES`, 500 MB): checked before upload and again under the environment
  lock; manual snapshots that don't fit are refused (`snapshot_storage_quota`), safety snapshots never. Retention:
  safety snapshots older than `MRTA_SNAPSHOT_SAFETY_RETENTION` (30 days) are removed hourly.
  `GET /snapshots/usage`; the platform page shows "x of 5 saved · n MB of 500 MB used".
- `deploy/backup.sh` records the store (`snapshot-store`); with S3 the archives are in the bucket, so bucket versioning
  is the documented safeguard. DEPLOYMENT.md "Snapshot files in OCI Object Storage".
- MinIO no longer publishes images; `S3SnapshotStoreIT` uses SeaweedFS 4.56's S3 gateway with SigV4 credentials (a wrong
  secret is refused): create, restore, damaged object refused, delete, quota, retention.
- §29 step 15 gained: admin API refused to a trainee, dev outbox 404 in production, `deploy/grant-admin.sh` bootstrap,
  an administrator still can't open another trainee's environment.
- Results: backend 81/81; spring smoke 32/32; §29 17/17 (backend image 215 MB, +11 MB for mail and S3); §28 18/18.

## 2026-12-02: Crash recovery and concurrency tests; connection-pool deadlock fixed
- `AutomationLeaseRecoveryIT`: a worker that dies holding a step's lease blocks every other worker until the lease
  (60 s) expires; the step then runs once (event keys unique, one ASSIGNED activity). A step that keeps dying ends
  the run as FAILED after 3 attempts.
- `ConcurrentTraineesIT`: 12 trainees at once (registration + provisioning, sim sign-in, 15 write/read rounds on the
  same row id, snapshot, restore, attempts on each other's environments, deletion). **It found a real defect:** the
  first run failed with HTTP 500 "Connection is not available" — every registration held a connection and waited
  for a second one for its REQUIRES_NEW audit row, so 10+ simultaneous registrations deadlocked the 10-connection
  pool until the timeout. The same shape exists for refused sign-ins, permission denials, portal sign-in, failed
  share access and scenario generation; with virtual threads request concurrency is unbounded.
- Fix: `EnvironmentAwareTransactionManager` admits at most pool − `mrta.db.nested-reserve` (2) outermost transactions
  at once (fair semaphore, wait `mrta.db.transaction-wait` 30 s); nested transactions never wait for a slot and
  always find a reserved connection. No change to any transaction's semantics.
- Results: backend 84/84; spring smoke 32/32.

## 2026-12-02: Spring Boot is the default backend; rollback rehearsed
- `MRTA_BACKEND` unset (or `spring`) = Spring: build in `.next`, `/api` rewritten to the backend, legacy startup tasks
  off. `MRTA_BACKEND=legacy` = the old route handlers on `prisma/dev.db`, built in `.next-legacy`. Any other value
  stops the build. Scripts: `dev`/`build`/`start`/`test:browser` (Spring) and `dev:legacy`/`build:legacy`/
  `start:legacy`/`test:browser:legacy`; `build:spring`/`test:browser:spring` stay as aliases. Every legacy-side
  harness (`npm test`, parity runners) now sets `MRTA_BACKEND=legacy` explicitly.
- `scripts/migration/rollback-rehearsal.mjs`: Spring walk-through 32/32 → legacy walk-through 23/23 and `npm test`
  291/291 → Spring 32/32 again; `prisma/dev.db` (SHA-1 32731e92eb136c18) and the developer environments' row counts
  identical before and after. 5/5.
- Data isn't carried between backends (documented in LOCAL-DEVELOPMENT.md §8): rollback means legacy on `dev.db` as
  it is. The legacy implementation is kept, per the user's condition, until they decide to retire it.
- README, CLAUDE.md and LOCAL-DEVELOPMENT.md describe Spring as the default.

## 2026-12-02: Final regression and report
- On the final code: backend 84/84; Spring walk-through 32/32; legacy walk-through 23/23; `npm test` 291/291;
  §28 18/18; §29 17/17 (backend image 215 MB; idle stack ≈ 580 MiB); rollback rehearsal 5/5.
- Report: `docs/migration/04-FINAL-REPORT.md` (implemented, limitations, results, resources, OCI readiness).

## 2026-12-02: Rebrand to Enterprise IT Simulator
- Product name fixed ("Enterprise IT Simulator", `src/lib/product.ts` / `Product.java`); default organization for new
  databases and environments is the fictional Northstar Technologies (`corp.northstar.test`, `NST`). Industry-specific
  wording from the former default neutralized in both backends; pre-rebrand app and site names in existing data stay recognized.
- Postgres backup `<local-backups>/pre-rebrand-pg/`, then baseline template v2 (Northstar) installed. Developer
  environment and template v1 verified content-identical; `dev.db` unchanged.
- Results: backend 88/88; `npm test` 297/297; Spring walk-through 33/33; legacy 24/24; §28 18/18; §29 17/17; scenario
  parity 0 differences; customization parity identical; rollback rehearsal 5/5.
- Full record and publication-readiness audit: `docs/REBRAND.md`.

## Porting conventions (for every module)
- Text ordering/comparison: rely on the C collation; never add locale-specific collations.
- Prisma `contains` on SQLite is ASCII case-insensitive (LIKE): use `lower(col) LIKE lower(?)`.
- Every service method that touches environment tables is `@Transactional` (RLS needs the transaction-scoped setting).
- Ordering: queries without a legacy `orderBy` use `ORDER BY id`; every ordered query adds `id` ascending as the
  final tie-breaker. SQLite returned ties and unordered rows in insertion (rowid) order, and ids are cuid v1
  (time-ordered), so this reproduces the legacy lists.
- Exception: Prisma loads an `include` relation with `WHERE fk IN (…)`, which SQLite answers from the
  FK's index. When that index is a composite UNIQUE (`NtfsPermission(shareId, groupId, type)`,
  `LicenseAssignment(employeeId, licenseId)`, `EntraRoleAssignment(employeeId, roleName)`,
  `DeviceService(deviceId, serviceName)`, …) legacy rows come back in the index's remaining columns,
  so the port orders by those columns, then id. List the unique indexes with
  `sqlite3 -readonly prisma/dev.db "select sql from sqlite_master where type='index'"`.
- Dates in messages use `LegacyFormat` (en-US, `mrta.display-time-zone`, default UTC).
- Plain `throw new Error(...)` in legacy services became HTTP 500 with the message unless the route caught it (400).
  Ports use 400 for those validation/conflict messages and 404 for missing records; the message text is kept.
- Legacy response shapes and error strings are kept exactly; routes map `/api/<x>` ↔ `/api/v1/environments/{environmentId}/<x>`.

## Known limitations / deferred
- Idempotency keys: Phase 3, with the first create endpoints.
- Composite-PK Hibernate spike and OpenAPI → TS generation: Phase 2.
- Prod compose (`deploy/compose.prod.yml`), frontend container, reverse proxy: Phase 10.

## Git checkpoints
| Commit | Phase | Notes |
|---|---|---|
| `71f8d46` | pre-migration | baseline |
| `334d6df` | 0 | audit docs |
| `f5e47f6` | 0 | Next.js security patch |
| `8b7b55b` | 1 | Spring Boot foundation |
| `c9e2b72` | 2/3 | platform auth, environments, provisioning, simulated sign-in, KB backend |
| `18348b6` | 3 | schema generator, importer, baseline template, sim admin setup |
| `5b048f9` | 4 | generated entities |
| `4cb2640` | 5 | snapshots, restore, reset |
| `73ee598` | 2 (frontend) | spring mode, platform pages, C collation |
| `89d6c8e` | 6 | scenario engine + 139 scenarios, scenario parity |
| `a4f5ec3` | 6 | simulation sessions + ticket generator, session parity |
| `6afad83` | 6 | ticket hints |
| `d60cdfb` | 6 | timeline + SSE, attachments, employee conversations, printers, repairs |
| `01c103d` | 6 | assets, GPOs, Intune configuration policies |
| `666de19` | 6 | operators, staff provisioning, account lifecycle, computer assignment, V9 |

## Rollback
See `01-PHASE0-AUDIT.md` §5. For Phase 1: `docker compose down -v` removes only the new
Postgres volume; `git revert` the Phase 1 commit. The legacy app does not depend on any of it.
