# Learning guide: how the simulator's backend works

This guide teaches the technologies behind the simulator using its own code. Each section explains one idea, points
at the files that use it, and ends with something to try. Read it top to bottom once; afterwards use it as a map.

Paths below are relative to `backend/src/main/java/io/mrta/simulator/` unless they start with `backend/`, `src/`,
`docs/`, `deploy/` or `scripts/`.

Contents:

1. The big picture
2. Spring Boot: the application and its beans
3. Controllers: HTTP in, JSON out
4. Services and transactions
5. Repositories and JPA
6. Flyway: the database schema as code
7. PostgreSQL features we rely on
8. Multi-tenancy: one isolated environment per trainee
9. Spring Security: platform accounts, sessions, CSRF
10. Snapshots and reset
11. Background jobs
12. Real-time events (SSE)
13. How the Next.js frontend talks to Spring
14. Testing
15. Deployment
16. Following one request end to end

---

## 1. The big picture

```
Browser ──► Next.js (src/, the UI) ──rewrite /api/*──► Spring Boot (backend/) ──► PostgreSQL
                                                              │
                                                              ├── background jobs (heartbeat, automation, mail)
                                                              └── snapshot store (disk volume or S3-compatible bucket)
```

- **Next.js** renders the desktop UI (windows, Service Desk, ADUC, …). It doesn't own data any more: every `/api/*`
  call is forwarded to Spring (section 13).
- **Spring Boot** holds all business rules: tickets, validators, Active Directory, monitoring, automation, and the
  platform itself (accounts, environments, snapshots).
- **PostgreSQL** stores everything. Every simulated table carries `environment_id`, and the database itself refuses
  to show one environment's rows to a transaction acting for another (section 8).

Two kinds of identity never mix:

| | Platform account | Simulated account |
|---|---|---|
| Who | A real person using the hosted simulator | A fictional employee or operator inside one organization |
| Table | `platform_account` | `sim_operator`, `employee` (per environment) |
| Sign-in | `/platform/login` (email + password) | `/login` inside the chosen environment |
| Code | `platform/` | `simidentity/`, `operators/`, `directory/` |

Being "Domain Admin" in the simulation gives no platform rights at all. Only `PLATFORM_ADMIN` on a platform account
reaches `/api/v1/admin/**`, and even that role never opens another trainee's environment.

## 2. Spring Boot: the application and its beans

**Spring** is a dependency-injection container. You write classes; Spring creates one instance of each (a *bean*),
works out what each constructor needs, and passes it in. **Spring Boot** adds auto-configuration: put
`spring-boot-starter-web` on the classpath and you get an embedded Tomcat, JSON conversion and error handling
without writing any setup.

- `SimulatorBackendApplication.java`: `@SpringBootApplication` plus `main`. Everything under `io.mrta.simulator` is
  scanned for beans.
- A class becomes a bean through an annotation: `@RestController`, `@Service`, `@Component`, `@Repository`, or a
  `@Bean` method in a `@Configuration` class (e.g. `config/PersistenceConfig.java` builds the transaction manager).
- **Constructor injection** everywhere: `KnowledgeController(KnowledgeService knowledge)`. No `@Autowired` fields
  in production code, so every dependency is visible and tests can construct classes by hand
  (`jobs/HeartbeatSchedulingTest` does exactly that with Mockito mocks).
- **Configuration** lives in `backend/src/main/resources/application.yml`. Values are read with `@Value("${...}")`
  and can be overridden by environment variables: `mrta.snapshots.store: ${MRTA_SNAPSHOT_STORE:local}` means "the
  env var if set, else `local`". The test profile overrides some in `backend/src/test/resources/application-test.yml`.
- **Conditional beans**: `snapshots/LocalSnapshotStore` and `snapshots/S3SnapshotStore` implement the same interface;
  `@ConditionalOnProperty(name = "mrta.snapshots.store", havingValue = "s3")` decides which one exists. The rest of
  the code only knows `SnapshotStore`.

*Try it:* find every bean that needs `SnapshotService` (search for `SnapshotService snapshots` in constructors). Then
set `MRTA_SNAPSHOT_STORE=s3` without the other S3 settings and start the backend: the constructor's check stops
startup with a clear message. That's "fail at startup, not at the first request".

## 3. Controllers: HTTP in, JSON out

A controller maps URLs to methods. Look at `knowledge/KnowledgeController.java`:

```java
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/articles")
class KnowledgeController {
    @GetMapping
    ArticleList list(SimActor actor, @RequestParam(required = false) String q, ...) { ... }
}
```

- `@GetMapping`, `@PostMapping`, `@PatchMapping`, `@DeleteMapping` choose the HTTP method.
- `@PathVariable`, `@RequestParam` and `@RequestBody` bind parts of the request to parameters. `@Valid` runs the Bean
  Validation annotations (`@NotBlank`, `@Size`, …) on a request record before your code sees it.
- The return value (a Java `record`) is turned into JSON by Jackson (version 3, package `tools.jackson`).
- `SimActor actor` isn't part of the request at all: `simidentity/SimActorArgumentResolver` supplies the signed-in
  simulated operator, or refuses the request with 401. Argument resolvers keep "who is calling" out of every method body.
- **Controllers stay thin.** They translate HTTP to a service call and back. `ArchitectureTest` (in `backend/src/test`)
  fails the build if a controller uses a repository directly.
- **Errors** are thrown as `ApiException` (`common/`) and become RFC 9457 *problem details*:
  `{"status":409,"code":"snapshot_quota","detail":"..."}`. The frontend reads `code`, never the English text.

*Try it:* open `snapshots/SnapshotController.java` and follow `GET /snapshots/usage` into `SnapshotService.usage`.

## 4. Services and transactions

Services hold the rules. `@Transactional` on a method means: begin a database transaction before it runs, commit if
it returns, roll back if it throws a runtime exception. Everything the method does to the database succeeds or fails
together.

- `tickets/` shows the shape most modules follow: one service per responsibility, transactions around each public
  operation, an audit record for every change (`simaudit/SimAuditService.log`, which joins the caller's transaction).
- **Propagation.** `REQUIRED` (the default) joins an existing transaction. `REQUIRES_NEW` suspends it and starts a
  separate one: `SimAuditService.logIndependently` and `platform/audit/PlatformAuditService.record` use it so a
  refused action is still recorded even though the request rolls back.
- **Connection pool.** A `REQUIRES_NEW` inside a transaction needs a *second* database connection. With many
  requests at once, every connection could be held by an outer transaction waiting for its inner one. That deadlock
  really happened (12 simultaneous registrations, pool of 10). `common/tenancy/EnvironmentAwareTransactionManager`
  now admits at most "pool size − 2" outermost transactions at a time, so nested ones always find a connection;
  `environments/ConcurrentTraineesIT` is the test that found and now guards it.
- **Self-invocation.** `@Transactional` works through a proxy, so calling a transactional method *from the same
  class* skips it. Where a class needs its own transaction boundaries it uses a `TransactionTemplate` instead
  (`automation/AutomationService.inTx`).

*Try it:* in `automation/AutomationService.advance`, list the separate transactions one step uses and explain why the
step isn't one big transaction (hint: a crash between them must leave a state another worker can recover from).

## 5. Repositories and JPA

**JPA** (implemented by **Hibernate**) maps Java classes to tables. An `@Entity` class is a row; a repository
interface gives you queries without writing JDBC.

- Entities live in `domain/model/` and in module packages (e.g. `knowledge/KnowledgeArticle.java`).
- **Composite keys:** every simulated table's primary key is `(environment_id, id)`. Entities extend
  `EnvScopedEntity` and use `EnvKey` as the id class, so an id alone can never address another environment's row.
- **Repositories:** `knowledge/KnowledgeArticleRepository extends JpaRepository<KnowledgeArticle, EnvKey>`. Spring
  writes the implementation. Method names become queries (`findByEnvironmentIdAndId`); `@Query` holds JPQL when the
  name would be unreadable.
- **`Db` helper** (`common/tenancy/Db.java`): much of the ported code uses it for short JPQL queries that always add
  `environmentId = :env` from the current environment.
- **Hibernate never changes the schema.** `spring.jpa.hibernate.ddl-auto` is `validate` (it only checks the mapping matches); the schema belongs to
  Flyway (next section). `open-in-view` is off: a connection is held only inside a transaction, never for a whole
  HTTP request.

*Try it:* add `countByEnvironmentId(UUID env)` to `KnowledgeArticleRepository`, call it from a test, and look at
the SQL Hibernate logs (`logging.level.org.hibernate.SQL: debug`).

## 6. Flyway: the database schema as code

Every schema change is a numbered SQL file in `backend/src/main/resources/db/migration/`:

| File | What it introduced |
|---|---|
| `V1__platform_foundation.sql` | platform accounts, environments, audit, `app_current_environment()` |
| `V2__tenancy_machinery_and_knowledge_base.sql` | the RLS policy generator, `environment_table_registry` |
| `V3__legacy_domain_schema.sql` | all simulated tables, ported from `prisma/schema.prisma` |
| `V4`–`V10` | import support, snapshots, C collation, session fixes |
| `V11__account_lifecycle_and_mail_outbox.sql` | session epoch, mail outbox |

- Flyway runs them in order at startup, records each in `flyway_schema_history`, and refuses to start if an
  already-applied file was edited (checksum). **Never edit a migration that has run; add the next number.**
- Migrations run as the *owner* role; the application runs as `mrta_app`, which can't change the schema
  (`docker/postgres/init-roles.sql`).
- Prisma (`prisma/schema.prisma`) still describes the legacy SQLite database only. Never point it at Postgres.

*Try it:* write `V12__example.sql` that adds a nullable column to a simulated table, run
`scripts/backend.sh test -Dtest=ProvisioningIT`, then delete the file before it reaches any real database.

## 7. PostgreSQL features we rely on

- **Row-level security (RLS):** a policy on each simulated table, `USING (environment_id = app_current_environment())`
  (generated in V2). The app role is subject to it; the owner role (migrations, tools) is not.
- **Transaction-local settings:** `set_config('app.environment_id', <id>, true)`: the `true` makes it vanish at
  commit or rollback, so a pooled connection can't carry it into the next request.
- **Composite foreign keys** `(environment_id, x_id) REFERENCES x (environment_id, id)`: a row can only point at rows
  of its own environment, even if the code had a bug.
- **`DEFERRABLE INITIALLY DEFERRED`** foreign keys let provisioning and snapshot restore insert rows in any order and
  check them all at commit.
- **REPEATABLE READ** for snapshot export: the whole environment is read from one consistent point in time.
- **`C` collation** (V6): sorting matches the legacy SQLite byte order exactly.
- **`FOR UPDATE`** row locks: an environment's row is locked while it is restored, reset or customized, so two
  operations on the same environment run one after the other.

*Try it:* `docker compose exec postgres psql -U mrta_app -d mrta`, then `SELECT count(*) FROM employee;` (0 rows:
no environment set), then `BEGIN; SELECT set_config('app.environment_id', '<your env id>', true); SELECT count(*)
FROM employee; COMMIT;`.

## 8. Multi-tenancy: one isolated environment per trainee

Isolation is enforced three times, so one mistake isn't enough to leak data:

1. **Ownership check.** `environments/EnvironmentScopeInterceptor` runs before any
   `/api/v1/environments/{environmentId}/**` handler. The id in the URL is only trusted after
   `EnvironmentService.requireUsable(id, currentUser)` confirms the signed-in platform account owns it and it is
   READY. Otherwise: 404 (not 403, so it doesn't even confirm the environment exists).
2. **Scoped queries.** The interceptor puts the id in `common/tenancy/EnvironmentContext` (a thread-local) for the
   rest of the request. Repositories and `Db` filter by it, and composite keys make cross-environment ids impossible.
3. **The database.** `EnvironmentAwareTransactionManager` copies the context into `app.environment_id` at the start
   of every transaction, and RLS hides every other environment's rows. With no environment in scope it matches
   nothing (fail closed).

Other pieces:

- **Provisioning** (`environments/ProvisioningService`): a new environment is a copy of the *baseline template*
  environment, table by table (`environment_table_registry` lists them), with ids kept so scenarios behave the same.
- **Epoch fencing:** `training_environment.epoch` increases on restore, reset and customization. Simulated sessions
  and background jobs remember the epoch they started with and stop if it moved.
- Tests: `common/TenancyTransactionIT`, `knowledge/KnowledgeTenantIsolationIT`, `environments/ConcurrentTraineesIT`,
  and the acceptance suite `scripts/migration/acceptance/tenant-acceptance.mjs` (§28).

## 9. Spring Security: platform accounts, sessions, CSRF

`config/SecurityConfig.java` builds two filter chains:

- **Management** (actuator on its own port 8081, never published): stateless, health only.
- **API**: everything else.
  - **Sessions.** After sign-in the platform principal is stored in the HTTP session (cookie `MRTA_PLATFORM_SESSION`,
    `HttpOnly`, `SameSite=Lax`, `Secure` in production, persistent for 7 days). Since V12 sessions live in PostgreSQL
    (Spring Session JDBC: `spring_session` tables), so a restart signs nobody out, and every session of an account
    can be deleted at once (indexed by account id: `PlatformPrincipal.toString()`). A session ends 7 days after
    sign-in however active (`AccountSessionFilter`, `MRTA_SESSION_MAX_AGE`).
  - **Guests.** "Try Guest Demo" creates a GUEST platform account with its own environment (`platform/guest/`);
    `GuestRestrictionFilter` refuses what a guest can't do. See `docs/ACCOUNTS-AND-RETENTION.md`.
  - **Activity.** `QualifyingActivityFilter` records a signed-in account's successful state-changing requests in
    `platform_account.last_activity_at`; reads (all polling) never count. The inactivity policy is measured from it.
  - **CSRF.** `csrf.spa()`: the server sets an `XSRF-TOKEN` cookie; the browser echoes it in an `X-XSRF-TOKEN`
    header on every state-changing request. A form posted from another site can't read the cookie, so it can't send
    the header.
  - **Authorization.** `/api/v1/auth/**` is open; `/api/v1/admin/**` needs `ROLE_PLATFORM_ADMIN`; everything else
    needs a signed-in account.
  - **`platform/auth/AccountSessionFilter`** re-checks the account every 10 seconds per session. A disabled or
    deleted account, or a password change or reset elsewhere (the session epoch moved), ends the session; a role
    change takes effect.
- **Passwords:** BCrypt hashes only; login is rate-limited per IP and per email (`LoginRateLimiter`); every failure
  says the same "Invalid email or password".
- **Tokens** for email verification and password reset (`platform/account/AccountTokenService`): 32 random bytes,
  only their SHA-256 stored, single use, expiring.
- **Simulated sign-in** is a second layer *inside* an environment (`simidentity/`): the simulated operator's
  username, password and role (ADMIN, TECHNICIAN, EMPLOYEE), as the legacy app had them.

*Try it:* `curl -i -X POST localhost:8080/api/v1/environments` without a cookie (401), then with a session cookie
but no CSRF header (403).

## 10. Snapshots and reset

`snapshots/SnapshotService.java`:

- **Create:** read every registered table of the environment in one REPEATABLE READ transaction, write it as gzip'd
  JSON lines (`SnapshotArchive`), store it (`SnapshotStore`: local volume, or an S3-compatible bucket such as OCI
  Object Storage), and record its SHA-256 and the schema version.
- **Restore:** check the hash and schema version, take an automatic *safety* snapshot first, lock the environment,
  delete its rows, load the archive, bump the epoch. One transaction: a failure leaves the environment as it was.
- **Reset** is a restore from the baseline template.
- **Limits:** 5 manual + 1 safety snapshot per environment, at most 500 MB in total; safety snapshots older than 30
  days are removed by a scheduled job.
- Tests: `SnapshotIT`, `S3SnapshotStoreIT` (against an S3 server in a container).

## 11. Background jobs

`jobs/Heartbeat.java` is the legacy app's timers, ported:

- `@Scheduled(fixedDelay = 1000)` methods (enabled by `@EnableScheduling`) wake every second or five seconds.
- `dispatch(job, work)` runs the job once **per live environment**, each inside `EnvironmentContext.enter(env)`, on
  a small bounded thread pool, with at most one run per (job, environment) in flight. Templates and environments
  idle for 30 minutes are skipped, so an idle server does almost nothing.
- **Automation leases** (`automation/AutomationService`): a worker claims a step with a conditional `UPDATE … SET
  lock_token = …, locked_until = now + 60 s WHERE (locked_until IS NULL OR locked_until < now)`. If the backend dies
  mid-step, the lease expires and another worker picks the step up; a step that keeps failing ends the run after 3
  attempts. Proven by `automation/AutomationLeaseRecoveryIT`.
- **Mail** (`platform/mail/`): the message is written to `platform_mail_outbox` in the same transaction as the change
  that caused it (the *outbox pattern*); `MailDispatcher` sends pending rows over SMTP later. A crash between the two
  can't lose or invent an email.
- **Account cleanup** (`platform/retention/AccountCleanupService`, every 15 minutes): deletes expired guest demos and
  registered accounts inactive for 7 days. A **database lease** (`platform_job_lease`) keeps runs from overlapping;
  each account is decided under its row lock (the same lock a sign-in takes, so the two can't interleave), marked
  (`deletion_started_at`), and finished step by step, so an interrupted run is completed by the next. Snapshot files
  go through another outbox, `snapshot_object_deletion`: queued in the transaction that deletes the rows, removed
  after commit, retried until gone. Tests drive it with a **test clock** (`TestClock`, an injectable `java.time.Clock`
  bean) instead of waiting days.

## 12. Real-time events (SSE)

Server-Sent Events: one long HTTP response the server keeps writing `data:` lines into.

- `timeline/TimelineController` and `timeline/TimelineStreams` return an `SseEmitter`; each stream polls the persisted `ticket_event` rows once a second and sends only rows newer than its cursor. The stream is authenticated
  like any request and scoped to its environment.
- Every event is also a row (`ticket_event`) with an id. A reconnecting browser sends `Last-Event-ID` and receives
  what it missed, so nothing is lost across a network blip or a backend restart.
- With virtual threads a waiting stream costs almost nothing.

## 13. How the Next.js frontend talks to Spring

- `next.config.ts` rewrites `/api/v1/**` to Spring unchanged, and the UI's legacy-style `/api/<x>` to
  `/api/v1/sim/<x>`. So the existing UI code didn't need to change its URLs.
- `config/SimCompatForwardFilter` turns `/api/v1/sim/<x>` into `/api/v1/environments/<active environment>/<x>`,
  taking the environment from the server-side session, never from the browser. The forwarded request then goes
  through the normal ownership check.
- Server components read through `src/lib/backend.ts` (`backendGet`), forwarding the browser's cookies.
- The platform pages (`src/app/platform/*`, `src/components/platform/*`) talk to `/api/v1` directly through
  `src/components/platform/platformApi.ts`.
- `MRTA_BACKEND=legacy` switches all of this off and the old Next.js route handlers on SQLite answer instead
  (`docs/LOCAL-DEVELOPMENT.md` §8).

## 14. Testing

| Kind | Tooling | Example |
|---|---|---|
| Unit | JUnit 5, AssertJ | `scenarios/RngTest`, `terminal/TerminalParsingTest` |
| Unit with mocks | Mockito | `jobs/HeartbeatSchedulingTest` |
| Integration | `@SpringBootTest` + Testcontainers (a real Postgres in Docker) | `PostgresIntegrationTest`, `SnapshotIT` |
| HTTP as a browser would | `support/ApiClient` (cookies + CSRF) | `platform/AuthIT` |
| Architecture rules | ArchUnit | `ArchitectureTest` |
| Same behaviour as legacy | parity harness, both backends side by side | `scripts/migration/parity/run-parity.mjs` |
| Whole UI | headless Chrome over DevTools | `npm run test:browser` |
| Whole system | acceptance scripts | `scripts/migration/acceptance/` (§28, §29) |

Run them: `docs/LOCAL-DEVELOPMENT.md` §3.

## 15. Deployment

- `backend/Dockerfile` and `Dockerfile.frontend` are multi-stage builds: compile with the full toolchain, then copy
  only the result into a small runtime image that runs as a non-root user. Both are built for ARM64 (Oracle Cloud's
  Ampere A1).
- `deploy/compose.prod.yml` runs Postgres, the backend, the frontend and Caddy (HTTPS with automatic certificates).
  Only Caddy publishes ports.
- Operations scripts: `deploy/backup.sh`, `deploy/restore.sh`, `deploy/grant-admin.sh`, `deploy/install-baseline.sh`.
- The whole procedure, from an empty OCI tenancy to a running site: `docs/DEPLOYMENT.md`.

## 16. Following one request end to end

A trainee edits a knowledge article's title in the Knowledge Base window:

1. The UI sends `PATCH /api/articles/KB-id` with the `X-XSRF-TOKEN` header.
2. Next.js rewrites it to `http://backend:8080/api/v1/sim/articles/KB-id`.
3. Spring Security: the session cookie identifies the platform account; the CSRF token matches;
   `AccountSessionFilter` confirms the account is still active.
4. `SimCompatForwardFilter` reads the active environment from the session and forwards to
   `/api/v1/environments/<env>/articles/KB-id`.
5. `EnvironmentScopeInterceptor` checks this account owns `<env>` and that it is READY, then enters
   `EnvironmentContext`.
6. `SimActorArgumentResolver` supplies the simulated operator signed in to that environment.
7. `KnowledgeController.update` calls `KnowledgeService`, whose `@Transactional` method begins a transaction;
   `EnvironmentAwareTransactionManager` runs `set_config('app.environment_id', <env>, true)`.
8. The repository loads the article by `(environment_id, id)`; RLS would hide it anyway if it belonged elsewhere. The
   title changes, an audit row is added, and both commit together.
9. `MutationSweepFilter` runs the post-change sweeps (ticket lifecycle, mistake detection) before the response leaves,
   as the legacy app did.
10. The JSON response travels back through Next.js to the window, which re-renders.

*Try it:* set a breakpoint in step 5 and step 8 (`scripts/backend.sh run` with your IDE's debugger attached), click
through the UI, and watch the same environment id appear in both places.
