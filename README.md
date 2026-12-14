# Enterprise IT Simulator

An interactive enterprise IT training platform for realistic help desk troubleshooting, systems administration, and
infrastructure management.

Created by **Krish Raval**.

Every trainee works in their own simulated company. By default that is **Northstar Technologies**, a fictional
organization (domain `corp.northstar.test`, computers such as `NST-LT0148`). Every supported action is a real,
persisted change to that organization's state, not a decorative mockup: a ticket is resolved by fixing the actual
simulated fault, and a validator checks the fix against the stored state.

It is meant for people learning or practicing IT support and systems administration: help desk trainees, students,
and anyone who wants hands-on practice with directory, endpoint, network and ticketing work without access to a real
corporate environment. Everything runs on your own computer; the whole IT environment is simulated.

> **Disclaimer.** Enterprise IT Simulator is an independent training project. It is not affiliated with, endorsed by,
> or sponsored by Microsoft, Google, Salesforce (Slack), Zoom, Adobe, ServiceNow, Workday, SAP, Oracle, or any other
> company whose products are named or represented in the simulation. Microsoft, Windows, Active Directory, Microsoft
> Entra, Microsoft Intune, Microsoft 365, Outlook, Teams, OneDrive, PowerShell and Power BI are trademarks of the
> Microsoft group of companies; other names are trademarks of their respective owners and are used only to identify
> the products the simulation represents. The simulator shows generic icons, not vendor logos. The organizations,
> people, devices and data in the simulator are fictional; any resemblance to real organizations or persons is
> coincidental. The enterprise environment is entirely simulated: its directory, devices, network and tools never
> connect to or change real Active Directory, Entra ID, Intune, network equipment or workstations. (The application
> itself uses ordinary connections for its own services, such as its database and, if configured, email.)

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
- **Administration**: an Admin Control Panel for the simulated organization, with administrator and technician staff
  logins, employee portal accounts and a ticket generator.
- **Platform**: accounts with email verification and password reset, one isolated environment per trainee
  (PostgreSQL row-level security), snapshots and restore, temporary guest demos, and an inactivity-based data
  retention policy.

All of these act on simulated data only: the simulator does not connect to real Active Directory, Entra ID, Intune,
printers, networks or computers.

Releases are published on [GitHub Releases](https://github.com/kraval06/enterprise-it-simulator-public/releases);
[CHANGELOG.md](CHANGELOG.md) describes what changed in each version.

`CHECKLIST.md` lists what is implemented, item by item, including partial items (🟡) and known simplifications;
`CHANGELOG.md` is the chronological record. Some early `CHECKLIST.md` sections were written before the move to Spring
Boot and PostgreSQL and describe the legacy backend.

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
  SQLite. It is still built and tested; `npm run dev:legacy`, `npm run build:legacy` and `npm run start:legacy`
  select it.

Further reading: `docs/LEARNING-GUIDE.md` (how the backend works), `docs/LOCAL-DEVELOPMENT.md`,
`docs/DEPLOYMENT.md`, `docs/ACCOUNTS-AND-RETENTION.md`, `docs/EMAIL.md`, and the migration record in `docs/migration/`.

## Quick start (Windows, macOS and Linux)

You need two things:

- **Node.js 22 or newer** (includes npm): [nodejs.org](https://nodejs.org) (the LTS installer).
- **Docker Desktop**: [docker.com](https://www.docker.com/products/docker-desktop/), installed and **running**, with
  Docker Compose 2.20 or newer (current Docker Desktop includes it). On Windows, use the default WSL 2 backend and Linux
  containers. Give Docker at least 4 GB of memory (Settings > Resources) and expect about 10 GB of disk for the images.
  On Linux, Docker Engine with the Compose plugin works too, and so does Colima on macOS.

Git is optional (you can download the repository as a ZIP instead). You don't install Java, Maven, PostgreSQL or
Prisma: Java, Maven and PostgreSQL run inside the Docker images, and `npm install` provides Prisma. A JDK 21 is only
needed to run the backend's own tests outside Docker (`scripts/backend.sh`). See [Known limitations](#known-limitations)
for which platforms have been tested end to end.

Then, in a terminal (PowerShell on Windows, Terminal on macOS or Linux), with the same commands everywhere:

```bash
git clone https://github.com/kraval06/enterprise-it-simulator-public.git   # or download and unzip the repository
cd enterprise-it-simulator-public
npm install
npm run setup
```

`npm run setup` builds and starts PostgreSQL, the backend and the web app in Docker, creates the database, installs the
baseline training organization the first time, and opens **http://localhost:3000/platform/login**. The first run takes
10–20 minutes, mostly building the images. Later runs take seconds. You don't configure anything: there is no `.env`
to create for this. (Add `-- --no-open` to skip opening the browser.)

1. **Create Account** (any email address and a password of 12+ characters), or **Try Guest Demo**, which signs you
   straight into a temporary simulator and skips step 2.
2. On the platform page, set your environment's simulated administrator password, then **Open the simulator** and sign
   in as `admin`.
3. Pick a workload (Easy, Medium or Hard) and start working tickets.

Each new account's environment is a private copy of the baseline organization, which `npm run setup` installs into
the database on the first run. Running `npm run setup` again later keeps every account, environment and snapshot; it
installs the baseline only when the database doesn't have one.

### Day to day

| Command | What it does |
|---|---|
| `npm run setup` | Starts everything (again); also the way to restart after `npm run stop`. Safe to repeat; your data is kept. |
| `npm run stop` | Stops everything. Accounts, environments and snapshots are kept. |
| `npm run status` | Shows the Docker project name, the ports, and the state of each container. |
| `npm run reset` | **Deletes** this installation's containers and volumes (every account, environment and snapshot), after you type its name to confirm. The built images and your files in this folder are kept. Then `npm run setup` starts fresh. |
| `npm run dev:outbox` | Shows the email the simulator would have sent (see below). |

The installation is its own Docker Compose project (`enterprise-it-simulator`, or `enterprise-it-simulator-2` and so
on if that name is already used on your computer; recorded in the git-ignored `.local-setup.json`) with its own
volumes. These commands never stop, change or delete any other Docker container, volume or project, and they act only
on containers created from this folder. The containers restart automatically when Docker starts, unless you stopped
them with `npm run stop`.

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
| "The backend isn't responding" | It may still be starting: wait a minute and reload. Then `npm run status`. Logs: `docker compose -p enterprise-it-simulator logs backend` (use the project name `npm run status` shows). |
| `npm run dev` says port 3000 is in use | The setup's web app is running there: use it, `npm run stop`, or `npm run dev -- -p 3001`. |
| A new environment says "Setting up your environment failed" | Run `npm run setup` again: it installs the baseline organization if it's missing. |
| Start over completely | `npm run reset`, then `npm run setup`. |


### Known limitations

- **Tested platforms.**
  - *macOS:* the full fresh installation with Docker (`npm install`, `npm run setup`, sign-up, guest demo, password
    reset, restart) has been rehearsed end to end.
  - *Windows:* automated CI on GitHub's Windows runners covers `npm install`, the installer scripts and their checks,
    the baseline build and `npm test`. Those runners can't run Linux containers, so the Docker part of
    `npm run setup` on Windows Docker Desktop has **not yet been validated end to end**. Reports are welcome.
  - *Linux:* CI runs the lint, builds and both test suites on Linux, but a fresh `npm run setup` installation on Linux
    has not been rehearsed end to end either.
- **Resources.** The first `npm run setup` builds three images: allow 10–20 minutes, about 4 GB of memory for Docker
  and about 10 GB of disk.
- **Mail.** There is no mail server locally: verification and reset messages are read with `npm run dev:outbox`, on
  the same computer only.
- **Developer scripts.** `scripts/backend.sh`, `scripts/backend-test-summary.sh`, `scripts/migration/run-tool.sh`,
  `deploy/*.sh` and the deployment acceptance test (which calls `deploy/*.sh`) need a Unix shell (macOS, Linux or WSL).
  Installing, running and `npm test` don't.
- **Local security.** The local installation is for one person on their own computer, not for hosting: its ports bind
  to `127.0.0.1` only, it uses fixed development database passwords from `docker-compose.yml`, and email verification
  is off. `npm run dev` and `npm run dev:legacy`, by contrast, listen on every network interface so other computers
  on your network can reach the development server; use them only on a network you trust.
- **Organization rename tools** (`npm run org:migrate` / `org:restore`, legacy backend) refuse to run when they can't
  check that nothing else has the database open: they need `lsof` on macOS/Linux and Windows PowerShell on Windows.

### Legacy backend (rollback only)

```bash
cp .env.example .env              # then edit .env: set AUTH_SECRET and the administrator password (see below)
npx prisma migrate deploy         # creates prisma/dev.db
npm run db:seed                   # seeds it (db:seed wipes an existing one)
npm run dev:legacy                # http://localhost:3000/login
```

In `.env`, replace the placeholder `replace-with-a-long-random-string` with a long random value of your own, and the
placeholder `choose-a-local-admin-password` with the administrator password you want; the comments in `.env.example`
describe each setting.

The legacy backend has one organization and simulated logins only: the administrator (`admin`, "IT Administrator",
with the password you set in `.env`; the optional administrator settings in `.env.example` change its username and
name) and a technician (`tech` / `Tech123!`, a fixed, publicly known password).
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

Run `npm install` first. `npm test` and `npm run test:browser` seed a simulated administrator, so they need the
administrator password setting from `.env.example` (any value of your choosing, used only for test data). Copy the
file (`cp .env.example .env`; it is git-ignored) and replace the placeholder `choose-a-local-admin-password`, or set
the same variable in your shell. Nothing generates it for you: without it `npm test` stops with an error saying the
administrator password is not set. `npm test` doesn't need `AUTH_SECRET`, Docker or any other service.

```bash
npm test                       # legacy service tests on a throwaway seeded SQLite database (Windows, macOS, Linux)
npm run lint                   # ESLint
npm run build                  # type-check and build the frontend (Spring mode); Next.js 16 builds don't lint
npm run build:legacy           # the same for the legacy backend
scripts/backend.sh test        # backend unit and integration tests: Unix shell, JDK 21 and a running Docker
npm run test:browser           # after a build: headless Chrome walk-through against a running Spring backend
node scripts/migration/acceptance/deploy-acceptance.mjs   # production-stack rehearsal in a throwaway compose project
```

`scripts/backend.sh test` uses Testcontainers, which starts its own PostgreSQL. `npm run test:browser` needs Google
Chrome (set `CHROME_PATH` if it isn't in the default macOS location) and serves the build on port 3100 (`SMOKE_PORT`
changes it). The deployment acceptance test needs Docker and a Unix shell. `docs/LOCAL-DEVELOPMENT.md` lists every
test command, the acceptance suites and the legacy/Spring parity harness.

## Deployment

`docs/DEPLOYMENT.md` describes a production deployment on an Oracle Cloud Infrastructure (OCI) Always Free Ampere A1
(ARM64) virtual machine with Docker Compose and Caddy, including backups, restore, updates and a security checklist.

**Status: deployment on a live OCI instance has not yet been validated.** The production stack has been exercised
only by the local rehearsal (`deploy-acceptance.mjs`: the same compose file and ARM64 images, on an arm64 machine
under Docker). The OCI-specific steps have not been run end to end.

## Project status

The feature set is complete for the project's original scope, and the migration from the original Next.js/SQLite
backend to Spring Boot and PostgreSQL is finished (`docs/migration/04-FINAL-REPORT.md`). This is a personal learning
project, not a supported product: there is no support commitment, and interfaces and data formats may change between
versions. Known simplifications and open items are tracked in `CHECKLIST.md`.

## License

[MIT](LICENSE) © 2026 Krish Raval. Third-party dependencies are under their own licenses (mostly MIT, Apache-2.0,
BSD and ISC).
