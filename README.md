# Enterprise IT Simulator

An interactive enterprise IT training platform for realistic help desk troubleshooting, systems administration, and
infrastructure management.

Created by **Krish Raval**.

Every trainee works in their own simulated company. By default that is **Northstar Technologies**, a fictional
organization (domain `corp.northstar.test`, computers such as `NST-LT0148`). Every supported action is a real,
persisted change to that organization's state, not a decorative mockup: a ticket is resolved by fixing the actual
simulated fault, and a validator checks the fix against the stored state.

> **Disclaimer.** Enterprise IT Simulator is an independent, non-commercial training project. It is not affiliated
> with, endorsed by, or sponsored by Microsoft, ServiceNow, Workday, SAP Concur, Oracle, or any other vendor whose
> products are named or imitated in the simulation. Windows, Active Directory, Microsoft Entra ID, Intune and
> Microsoft 365 are trademarks of Microsoft Corporation; other product names are trademarks of their respective owners
> and are used only to describe what the simulation models. The organizations, people, devices and data in the
> simulator are fictional; any resemblance to real organizations or persons is coincidental. No real systems are
> contacted or changed.

## Features

- **Windows 11-style desktop**: draggable, resizable windows, taskbar, Start menu and search, notifications, window
  snapping and context menus.
- **Directory and identity**: an Active Directory Users and Computers console (OUs, groups, nested groups, Group
  Policy, `gpupdate`), an Entra-style admin center (users, sign-in logs, roles, enterprise apps, What If), and
  AD-to-Entra synchronization rules.
- **Endpoint management**: an Intune-style console with a real compliance-evaluation engine and configuration
  policies; Windows Update, BitLocker, drivers, registry, services, `sfc`/`DISM`.
- **Service Desk**: ticket queue, SLAs, work notes, attachments, requester conversations, major incidents and access
  requests. Tickets come from 100+ scenarios, each applying a real fault and carrying a resolution check, so a ticket
  resolves itself when the underlying problem is fixed and reopens if it comes back.
- **Troubleshooting tools**: Remote Desktop sessions with a per-device desktop, Task Manager, Device Manager, Event
  Viewer, File Explorer and Settings; a PowerShell/CMD terminal; network administration and monitoring; printers;
  file shares with share and NTFS permissions.
- **Training**: Easy/Medium/Hard help desk sessions with adaptive ticket arrival, hints, a scored results dashboard,
  Automated Support, a knowledge base and a self-service employee portal.
- **Platform**: accounts with email verification and password reset, one isolated environment per trainee
  (PostgreSQL row-level security), snapshots and restore, temporary guest demos, and an inactivity-based data
  retention policy.

`CHECKLIST.md` lists what is implemented, item by item; `CHANGELOG.md` is the chronological record.

## Architecture

```
browser ──▶ Next.js 16 frontend (React 19, TypeScript, Tailwind CSS 4)
              │  /api/* is forwarded to the backend
              ▼
           Spring Boot 4.2 backend (Java 21) ─────────▶ PostgreSQL 17
              Spring Security, Spring Session JDBC         Flyway migrations, row-level security per environment
              background jobs, server-sent events          snapshots on a volume or S3-compatible storage
```

- **Backend** (`backend/`): Spring Boot on Java 21. Business logic lives in services (ticket lifecycle, resolution
  validator, scenario engine, compliance evaluation, automation, monitoring, file server). Environments are isolated
  by composite keys, scoped queries and PostgreSQL row-level security, which the application's database role cannot
  bypass.
- **Frontend** (`src/`): Next.js App Router. The UI is the same code for both backends; only where `/api/*` goes
  differs.
- **Production** (`deploy/compose.prod.yml`): Caddy (HTTPS), the frontend, the backend and PostgreSQL. The images
  build for amd64 and arm64.
- **Legacy backend** (kept for rollback): the original implementation as Next.js route handlers with Prisma 6 and
  SQLite. It is still built and tested, and selected with `MRTA_BACKEND=legacy`.

Internal identifiers (the `io.mrta` Java package, `MRTA_*` environment variables, the `mrta` database and compose
project name) date from the project's original name and are intentionally unchanged.

Further reading: `docs/LEARNING-GUIDE.md` (how the backend works), `docs/LOCAL-DEVELOPMENT.md`,
`docs/DEPLOYMENT.md`, `docs/ACCOUNTS-AND-RETENTION.md`, `docs/EMAIL.md`, and the migration record in `docs/migration/`.

## Prerequisites

- **Docker** with the Compose plugin (Docker Desktop, Colima, or Docker Engine on Linux), with about 4 GB of memory.
- **Node.js 22** and npm (the frontend in development, the tests, and building the baseline organization).
- **JDK 21** only to run the backend or its tests outside Docker (`scripts/backend.sh`).

## Quick start (local)

```bash
git clone <repository URL> enterprise-it-simulator
cd enterprise-it-simulator
npm ci
cp .env.example .env        # set AUTH_SECRET and MRTA_ADMIN_PASSWORD to your own local values

docker compose up -d --build   # PostgreSQL, Spring Boot backend, Next.js frontend (the first build takes a while)

# Once, on a new database: build and install the baseline organization that environments are cloned from.
MRTA_COMPOSE_FILE=docker-compose.yml deploy/install-baseline.sh
```

Then open `http://localhost:3000/platform/login`:

1. Register a platform account, or use **Try Guest Demo**. Locally, verification and password-reset mail is shown at
   `http://localhost:3000/platform/dev-outbox` instead of being sent.
2. Your environment is created from the baseline. Set the simulated administrator's password on the platform page,
   then **Open the simulator**.
3. Pick a workload (Easy, Medium or Hard) and start working tickets.

Every port binds to `127.0.0.1` only (frontend 3000, backend 8080, PostgreSQL 5433). The passwords in
`docker-compose.yml` are development defaults; override them in your gitignored `.env`.

Frontend work with hot reload, the legacy backend and every test command are described in `docs/LOCAL-DEVELOPMENT.md`.

### Legacy backend (rollback only)

```bash
cp .env.example .env                              # set AUTH_SECRET and MRTA_ADMIN_PASSWORD
npx prisma migrate deploy && npm run db:seed      # creates and seeds prisma/dev.db (db:seed wipes an existing one)
npm run dev:legacy                                # http://localhost:3000/login
```

The legacy backend has one organization and simulated logins only: the administrator (`admin`, "IT Administrator",
password from `MRTA_ADMIN_PASSWORD`; the identity can be changed with `MRTA_ADMIN_USERNAME`, `MRTA_ADMIN_FIRST_NAME` and
`MRTA_ADMIN_LAST_NAME`, see `.env.example`) and a technician (`tech` / `Tech123!`).

## Accounts, guest demos and data retention

- **Create Account**: email and password, email verification, password reset; each account gets its own private
  environment. Sessions are stored in PostgreSQL and end 7 days after sign-in.
- **Try Guest Demo**: a temporary, private account and environment, deleted automatically after 24 hours.
- **Inactivity policy**: an account with no qualifying activity (signing in, or saving or changing something) for 7
  consecutive days is deleted with its data. Platform Administrators are never deleted automatically.

Details, configuration and safeguards: `docs/ACCOUNTS-AND-RETENTION.md`.

## Testing

```bash
scripts/backend.sh test        # backend unit and integration tests (Testcontainers PostgreSQL; Docker and JDK 21)
npm test                       # legacy service tests on a throwaway seeded SQLite database
npm run build                  # type-check, lint and build the frontend (Spring mode)
npm run build:legacy           # the same for the legacy backend
npm run test:browser           # after a build: headless Chrome walk-through against a running Spring backend
node scripts/migration/acceptance/deploy-acceptance.mjs   # production-stack rehearsal in a throwaway compose project
```

`docs/LOCAL-DEVELOPMENT.md` lists every test command, the acceptance suites and the legacy/Spring parity harness.

## Deployment

`docs/DEPLOYMENT.md` describes a production deployment on an Oracle Cloud Infrastructure (OCI) Always Free Ampere A1
(ARM64) virtual machine with Docker Compose and Caddy, including backups, restore, updates and a security checklist.

**Status: deployment on a live OCI instance has not yet been validated.** The production stack has been exercised
only by the local rehearsal (`deploy-acceptance.mjs`: the same compose file and ARM64 images, on an arm64 machine
under Docker). The OCI-specific steps have not been run end to end.

## Project status

The feature set is complete for the project's original scope, and the migration from the original Next.js/SQLite
backend to Spring Boot and PostgreSQL is finished (`docs/migration/04-FINAL-REPORT.md`). This is a personal learning
project, not a supported product: there are no releases, and interfaces and data formats may change. Known
simplifications and open items are tracked in `CHECKLIST.md`.

## License

[MIT](LICENSE) © 2026 Krish Raval. Third-party dependencies are under their own licenses (mostly MIT, Apache-2.0,
BSD and ISC).
