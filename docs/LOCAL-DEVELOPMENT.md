# Local development

How to run, test and inspect the simulator on your own computer. Production deployment is in
[DEPLOYMENT.md](DEPLOYMENT.md); the migration history is in [migration/PROGRESS.md](migration/PROGRESS.md).

The Spring Boot backend is the default. The legacy backend is kept, unchanged, so the app can be switched back
(see "Switching backends" below):

| | Spring Boot backend (default) | Legacy backend (rollback) |
|---|---|---|
| Server | `backend/` (Java 21, Spring Boot) | Next.js API routes (`src/app/api`) |
| Database | PostgreSQL in Docker, one isolated environment per trainee | SQLite `prisma/dev.db` (one organization) |
| Sign-in | Platform account (`/platform/login`), then the simulated organization | Simulated organization only (`/login`) |
| Frontend | `npm run dev` / `npm run build` (into `.next`) | `npm run dev:legacy` / `npm run build:legacy` (into `.next-legacy`) |

The UI is the same code in both modes; only where `/api/*` goes differs. `MRTA_BACKEND` is `spring` (or unset) or
`legacy`; any other value stops the build.

## Requirements

- Node.js 22.
- A Docker engine with Compose (Colima or Docker Desktop). Java isn't needed on the host for `docker compose`;
  `scripts/backend.sh` (tests, `run`) uses the Maven wrapper and needs a JDK 21.
- `npm install` once (and again whenever `package.json` changes).

## 1. The whole application with one command

```bash
npm install
npm run setup                    # Windows, macOS, Linux: needs only Node.js 22+ and Docker Desktop
```

`npm run setup` (`scripts/local-stack.mjs`) builds and starts Postgres, the backend and the frontend as their own Compose
project (`enterprise-it-simulator`, in the git-ignored `.local-setup.json`, with its own volumes), waits until they're
healthy, installs the baseline template if the database has none, and opens `http://localhost:3000/platform/login`.
It's safe to repeat. Other commands: `npm run stop` (data kept), `npm run status`, and `npm run reset` (deletes this
project's containers and volumes after you type its name). Busy ports are reported, never freed:
`npm run setup -- --frontend-port 3100 --backend-port 8180 --db-port 5533` (remembered). The scripts check that the
project's containers were created from this folder, and they refuse the `mrta` project name.

Read verification and password-reset mail with `npm run dev:outbox` (local computer only).

### Plain `docker compose` (the `mrta` project)

The commands below use `docker-compose.yml` directly, under its own project name `mrta` (separate from `npm run
setup`'s). Only one of the two can hold the default ports at a time.

```bash
docker compose up --build        # Postgres, Spring Boot backend, Next.js frontend
open http://localhost:3000/platform/login
```

- Register a platform account (any email address and a 12+ character password). Your first environment is built from
  the baseline. Set the simulated administrator's password on the platform page, then **Open the simulator**.
- Every port binds to 127.0.0.1 only: frontend `3000`, backend `8080`, Postgres `5433` (`MRTA_FRONTEND_PORT`,
  `MRTA_BACKEND_PORT`, `MRTA_POSTGRES_PORT` change them).
- Passwords in `docker-compose.yml` are development defaults; override them in a gitignored `.env`.
- The very first start of an empty database needs the baseline template: `MRTA_COMPOSE_FILE=docker-compose.yml
  deploy/install-baseline.sh` (bash), or use `npm run setup`, which does it on every platform. Without it, a new
  environment shows "Setting up your environment failed: No 'baseline' template is installed" (install it, then
  **Try again**).
- `npm run dev:outbox -- --project mrta` reads this stack's outbox.

Stop and start:

```bash
docker compose stop              # stop, keep everything
docker compose start
docker compose down              # remove the containers; data stays in the named volumes
docker compose down -v           # ALSO deletes the database and the snapshots: only for a throwaway setup
```

## 2. Working on one part with hot reload

**Frontend, against the Spring backend** (fast refresh):

```bash
docker compose up -d backend     # Postgres + backend
docker compose stop frontend     # free port 3000
npm run dev                      # Spring is the default
```

With `npm run setup`'s stack instead: leave it running and use another port (`npm run dev -- -p 3001`). Its backend is on
`127.0.0.1:8080`, which `npm run dev` uses by default. `npm run dev` is only the web app: it checks that its port is free,
and it warns when no backend answers. Pages then show a "backend isn't responding" notice instead of an error.

**Backend outside Docker** (debugger, quick restarts):

```bash
docker compose up -d postgres
docker compose stop backend
scripts/backend.sh run           # ./mvnw spring-boot:run against 127.0.0.1:5433
```

Without SMTP, verification and password-reset mail is only queued: read it with `npm run dev:outbox` (works with the
backend in Docker or on the host; local computer only). Add `MRTA_DEV_LOCAL_MAIL_LINKS=true` to
`scripts/backend.sh run` to get a "Continue" button on the sign-up and forgot-password pages. It works only in a
browser on this computer, and never in Docker or production. See [EMAIL.md](EMAIL.md#local-mail-links-backend-outside-docker).

**Legacy backend** (the old single-database app, unchanged):

```bash
npm run dev:legacy               # http://localhost:3000/login, SQLite prisma/dev.db
```

Never point Prisma at the Postgres database: Flyway alone owns that schema.

## 3. Tests

| What | Command | Notes |
|---|---|---|
| Backend unit + integration | `scripts/backend.sh test` | Testcontainers starts its own Postgres; ~3 min |
| One backend test class | `scripts/backend.sh test -Dtest=SnapshotIT` | |
| Legacy TypeScript tests | `npm test` | throwaway SQLite in the temp dir; never touches `prisma/dev.db`. Needs `MRTA_ADMIN_PASSWORD` (any value, in `.env` or the shell) for the seeded administrator; not `AUTH_SECRET`, Docker or other services |
| Type check, lint | `npx tsc --noEmit -p .`, `npx eslint src prisma/seed.ts tests` | |
| Browser walk-through, Spring | `npm run build && npm run test:browser` | needs the compose backend; creates and deletes its own account's environment |
| Browser walk-through, legacy | `npm run build:legacy && npm run test:browser:legacy` | on a copy of `dev.db` |
| Rollback rehearsal | `node scripts/migration/rollback-rehearsal.mjs` | Spring → legacy → Spring walk-throughs and `npm test`; checks no data changed |
| Multi-tenant acceptance (§28) | `node scripts/migration/acceptance/tenant-acceptance.mjs` | two trainees, isolation, restarts |
| Deployment acceptance (§29) | `node scripts/migration/acceptance/deploy-acceptance.mjs` | builds and runs the production stack locally |
| Parity with legacy | `node scripts/migration/parity/run-parity.mjs --suite main` (also `mistakes`, `monitoring`, `portal`, `automation`) | some suites need the backend started with particular settings: the script says which. The backend's heartbeat must be on (`MRTA_HEARTBEAT_ENABLED` not `false`): legacy's scheduler always runs |
| Customization parity | `MRTA_HEARTBEAT_ENABLED=false docker compose up -d backend`, then `node scripts/migration/parity/customization-parity.mjs [copy.db]`, then `docker compose up -d backend` | |
| Route coverage | `node scripts/migration/route-coverage.mjs` | every legacy route has a Spring handler |

The parity and acceptance harnesses only use throwaway `@example.test` accounts and delete the environments they create.

## 4. Database migrations

- Schema changes are Flyway files in `backend/src/main/resources/db/migration/`, named `V<next number>__description.sql`.
  They run automatically when the backend starts. Never edit a migration that has already run; add a new one.
- Every simulated table has `environment_id`, composite keys and RLS; a new simulated table must be added to
  `environment_table_registry` (see V2/V3) or snapshots and environment deletion will miss it.
- Look at the database:

```bash
docker compose exec postgres psql -U mrta_owner -d mrta       # owner role: sees every environment (bypasses RLS)
docker compose exec postgres psql -U mrta_app -d mrta         # the application's role: RLS applies
```

## 5. Logs and health

```bash
docker compose ps                                  # state and health of each container
docker compose logs -f backend                     # follow the backend (also: frontend, postgres)
docker compose logs --since 10m backend | grep -i error
docker compose exec backend curl -s localhost:8081/actuator/health    # management port, never published
docker stats --no-stream                           # memory and CPU per container
```

Container logs are rotated at 3 × 10 MB. The backend's background jobs skip environments nobody has used for 30
minutes (`mrta.heartbeat.idle-after`), so an idle laptop stack stays quiet.

## 6. Backups

```bash
MRTA_COMPOSE_FILE=docker-compose.yml deploy/backup.sh backups/my-backup     # pg_dump + snapshot files + SHA256SUMS
(cd backups/my-backup && shasum -a 256 -c SHA256SUMS)                       # verify
MRTA_COMPOSE_FILE=docker-compose.yml deploy/restore.sh backups/my-backup --yes   # REPLACES the database: be sure
```

`backups/` is gitignored. Each trainee can also take snapshots of their own environment on the platform page (5 manual
plus 1 automatic safety snapshot).

The legacy database is separate: `prisma/dev.db` (SQLite). Copy it while no legacy server is writing to it, or use
`sqlite3 prisma/dev.db ".backup backups/dev-copy.db"`. Never delete it. Keep longer-lived backups (for example a
verified copy taken before a migration) outside the repository, in a private directory of your own; the project's
records refer to that directory as `<local-backups>/`.

## 7. Importing legacy data

```bash
cp prisma/dev.db /some/private/copy.db
scripts/migration/run-tool.sh import-developer --mrta.import.source=/some/private/copy.db --mrta.import.owner-email=<your platform email>
node scripts/migration/validate-import.mjs /some/private/copy.db <environment id>    # value-by-value comparison, all 78 tables
```

The import goes into a new DEVELOPER environment owned by that account; nothing else is touched.

## 8. Switching backends (rollback)

The legacy backend stays in the repository until the Spring backend has been the default long enough to retire it.

```bash
# back to legacy
docker compose stop frontend                      # the compose frontend is the Spring build
npm run build:legacy && npm run start:legacy      # or npm run dev:legacy; http://localhost:3000/login
# forward to Spring again
npm run build && npm run start                    # or docker compose up -d frontend; /platform/login
```

What switching does and doesn't do:

- It changes only where the browser's `/api/*` goes. Both builds live side by side (`.next`, `.next-legacy`).
- **Data isn't carried across.** The legacy backend uses `prisma/dev.db` as it is; Postgres keeps the trainees'
  environments and the imported developer environment. Work done in one backend doesn't appear in the other. Moving
  legacy data into Postgres again is the import in section 7 (a new developer environment); there is no export from
  Postgres back to SQLite.
- `scripts/migration/rollback-rehearsal.mjs` proves both directions work and that neither changes `dev.db` or the
  developer data in Postgres.

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| New environment failed: "No 'baseline' template is installed" | Install the baseline (section 1), then **Try again** on the platform page |
| Port 3000 already in use | `docker compose stop frontend`, or `lsof -i :3000` and stop that process by PID |
| The page shows the old UI after a change | The compose frontend is a production build: `docker compose up -d --build frontend` |
| Backend `unhealthy` | `docker compose logs backend`; usually Postgres not ready or a failed Flyway migration |
| Testcontainers can't find Docker | Run tests through `scripts/backend.sh` (it sets `DOCKER_HOST` from the active context) |
| `next build` lint errors in `.next-legacy` / `.next-spring` | Ignored by `eslint.config.mjs`; don't lint build output (`.next-spring` is the old Spring build directory and can be deleted) |
| `MRTA_BACKEND must be "spring" (the default) or "legacy"` | A typo in `MRTA_BACKEND`; unset it for Spring |
