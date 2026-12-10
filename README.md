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

## Quick start (Windows, macOS and Linux)

You need two things:

- **Node.js 22 or newer**: [nodejs.org](https://nodejs.org) (the LTS installer).
- **Docker Desktop**: [docker.com](https://www.docker.com/products/docker-desktop/), installed and **running**. On
  Windows, use the default WSL 2 backend and Linux containers. Give Docker at least 4 GB of memory (Settings >
  Resources) and expect about 10 GB of disk for the images. On Linux, Docker Engine with the Compose plugin (2.20 or
  newer) works too, and so does Colima on macOS.

A JDK is only needed to run the backend's own tests outside Docker (`scripts/backend.sh`).

Then, in a terminal (PowerShell on Windows, Terminal on macOS or Linux), with the same commands everywhere:

```bash
git clone https://github.com/kraval06/enterprise-it-simulator-public.git   # or download and unzip the repository
cd enterprise-it-simulator-public
npm install
npm run setup
```

`npm run setup` builds and starts PostgreSQL, the backend and the web app in Docker, creates the database, installs the
baseline training organization the first time, and opens **http://localhost:3000/platform/login**. The first run takes
several minutes, mostly building the images. Later runs take seconds. You don't install Java or PostgreSQL, and you
don't configure anything: there is no `.env` to create for this.

1. **Create Account** (any email address and a password of 12+ characters), or **Try Guest Demo**.
2. On the platform page, set your environment's simulated administrator password, then **Open the simulator** and sign
   in as `admin`.
3. Pick a workload (Easy, Medium or Hard) and start working tickets.

### Day to day

| Command | What it does |
|---|---|
| `npm run setup` | Starts everything (again). Safe to repeat; your data is kept. |
| `npm run stop` | Stops everything. Accounts, environments and snapshots are kept. |
| `npm run status` | Shows what is running and on which ports. |
| `npm run reset` | **Deletes** this installation's containers and data, after you type its name to confirm. Then `npm run setup` starts fresh. |
| `npm run dev:outbox` | Shows the email the simulator would have sent (see below). |

The installation is its own Docker Compose project (`enterprise-it-simulator`, recorded in the git-ignored
`.local-setup.json`) with its own volumes. These commands never stop, change or delete any other Docker container,
volume or project, and they act only on containers created from this folder.

### Email, verification and forgotten passwords

A local installation has no mail server, so messages stay in a local outbox. They contain one-time links, so only
your own computer can read them:

```bash
npm run dev:outbox                       # every message, newest first
npm run dev:outbox -- you@example.com    # only messages to that address
```

**Forgot your password?** On the sign-in page, choose **Forgot your password?** and enter your address. Then run
`npm run dev:outbox -- you@example.com` and open the **reset-password** link it prints (it works once, for one hour).
Choose a new password, then sign in. Email verification is off locally, so a new account can sign in straight away.
Other devices on your network can't read the outbox or its links. See [docs/EMAIL.md](docs/EMAIL.md).

### Ports

The app uses `localhost` ports **3000** (web app), **8080** (backend) and **5433** (PostgreSQL), reachable only from
your computer. If one is taken, `npm run setup` says which and by what, and changes nothing. Free it, or choose others,
which are remembered:

```bash
npm run setup -- --frontend-port 3100 --backend-port 8180 --db-port 5533
```

### Working on the code

`npm run setup` runs the complete application. `npm run dev` is the web app alone with hot reload, for frontend work:
it needs a backend that is already running, and port 3000 free. For example, start everything with `npm run setup`,
then run `npm run dev -- -p 3001` and open http://localhost:3001. Without a backend, pages show "The simulator's
backend isn't responding" with these instructions. Backend work, tests and the other development setups:
[docs/LOCAL-DEVELOPMENT.md](docs/LOCAL-DEVELOPMENT.md).

### Troubleshooting

| Problem | What to do |
|---|---|
| "Docker isn't running" | Start Docker Desktop and wait until it reports that it's running, then `npm run setup` again. |
| "Docker is in Windows-containers mode" | Docker Desktop tray menu > **Switch to Linux containers…** |
| "These ports are already in use" | Stop the program named in the message, or use `--frontend-port` / `--backend-port` / `--db-port`. |
| The first build stops with an out-of-memory error | Give Docker more memory (Settings > Resources, 4 GB or more), then `npm run setup` again. |
| "The backend isn't responding" | It may still be starting: wait a minute and reload. Then `npm run status`. Logs: `docker compose -p enterprise-it-simulator logs backend`. |
| `npm run dev` says port 3000 is in use | The setup's web app is running there: use it, `npm run stop`, or `npm run dev -- -p 3001`. |
| A new environment says "Setting up your environment failed" | Run `npm run setup` again: it installs the baseline organization if it's missing. |
| Start over completely | `npm run reset`, then `npm run setup`. |


### Known limitations

- **Tested platforms.** The full Docker installation (`npm run setup`, sign-up, guest demo, password reset, restart) is
  rehearsed on macOS. On Windows, CI covers the installer scripts, the baseline build and the test suite, but GitHub's
  Windows runners can't run Linux containers, so the Docker part on Windows Docker Desktop isn't tested automatically.
- **Resources.** The first `npm run setup` builds three images: allow 10–20 minutes, about 4 GB of memory for Docker
  and about 10 GB of disk.
- **Mail.** There is no mail server locally: verification and reset messages are read with `npm run dev:outbox`, on
  the same computer only.
- **Developer scripts.** `scripts/backend.sh`, `scripts/migration/run-tool.sh` and `deploy/*.sh` need a Unix shell
  (macOS, Linux or WSL). Installing, running and `npm test` don't.
- **Organization rename tools** (`npm run org:migrate` / `org:restore`, legacy backend) refuse to run when they can't
  check that nothing else has the database open: they need `lsof` on macOS/Linux and Windows PowerShell on Windows.

### Legacy backend (rollback only)

```bash
cp .env.example .env                              # set AUTH_SECRET and MRTA_ADMIN_PASSWORD
npx prisma migrate deploy && npm run db:seed      # creates and seeds prisma/dev.db (db:seed wipes an existing one)
npm run dev:legacy                                # http://localhost:3000/login
```

The legacy backend has one organization and simulated logins only: the administrator (`admin`, "IT Administrator",
password from `MRTA_ADMIN_PASSWORD`; the identity can be changed with `MRTA_ADMIN_USERNAME`, `MRTA_ADMIN_FIRST_NAME` and
`MRTA_ADMIN_LAST_NAME`, see `.env.example`) and a technician (`tech` / `Tech123!`).
`npm run dev` and `npm run dev:legacy` (on Windows, macOS and Linux) also print the addresses at which other computers on
your network can reach the development server.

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
