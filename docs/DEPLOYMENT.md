# Deploying the simulator (Oracle Cloud Always Free, ARM64)

This guide runs the production stack (`deploy/compose.prod.yml`) on one Oracle Cloud Infrastructure (OCI) Ampere A1
virtual machine. Nothing in this repository creates cloud resources or deploys anything by itself. Every step below
is one you run, in your own OCI tenancy, when you decide to.

Before deploying for real, rehearse the whole thing locally:
`node scripts/migration/acceptance/deploy-acceptance.mjs` (§29, section 20).

> **Validation status.** This procedure has **not yet been validated on a live OCI instance.** The production stack
> has been exercised only by the local rehearsal in section 20: the same compose file and ARM64 images, on an Apple
> Silicon (arm64) machine under Docker. The OCI-specific steps (instance creation, VCN security lists, host firewall,
> Email Delivery, Object Storage) are written from OCI's documentation and have not been run end to end. Expect to
> adjust details on a first real deployment, and please report what differed.

## 1. Architecture

```
browser ──HTTPS──▶ Caddy :443 ─┬─ /api/v1/*  ───────────────▶ backend :8080 (Spring Boot) ──▶ Postgres 17
                               ├─ /api/<x>  → /api/v1/sim/<x> ▶ backend                       (RLS per environment)
                               └─ everything else ──────────▶ frontend :3000 (Next.js, spring mode)
```

- **Caddy** is the only container that publishes ports (80 and 443). It obtains and renews the Let's Encrypt
  certificate, adds the security headers, and sends API calls straight to Spring, so the backend sees the client's
  address for rate limits and SSE streams aren't buffered. `/actuator` is never routed.
- **frontend** serves the pages. Server-rendered pages call the backend directly on the compose network.
- **backend** is the only service that talks to Postgres. It migrates as `mrta_owner` (Flyway) and serves requests
  as `mrta_app`, which can't bypass row-level security. Snapshot files are kept in the `snapshots` volume.
- **postgres** keeps its data in the `pgdata` volume.

## 2. What you need

- An OCI account. The Always Free tier includes Ampere A1 compute: up to 4 OCPUs and 24 GB of memory in total, and
  200 GB of block volume.
- A domain name, or a subdomain, whose DNS you can edit.
- Your own computer with `ssh`. To build the baseline there instead of on the server, it also needs Node 22 and
  this repository (section 11).

## 3. Cost and limits

- Use only Always Free resources: an A1 Flex shape within the free OCPU/memory allowance, a boot volume within
  200 GB, and no paid add-ons (load balancer, managed database).
- OCI can reclaim idle Always Free instances. A trainee using the simulator counts as activity.
- Recommended shape: **2 OCPUs, 12 GB**. The stack is capped at about 3.2 GB (memory limits in the compose file), so
  this leaves room for the OS, builds and growth. 1 OCPU and 6 GB also works for a few trainees; builds are slower.

## 4. Create the virtual machine

1. In the OCI console go to **Compute → Instances → Create instance**.
2. **Image:** Canonical Ubuntu 24.04, the aarch64 build. **Shape:** VM.Standard.A1.Flex, 2 OCPUs, 12 GB.
3. **Networking:** create or choose a VCN with a public subnet, and assign a public IPv4 address.
4. **SSH keys:** upload your public key.
5. **Boot volume:** 50–100 GB.
6. Create the instance and note its public IP.

If A1 capacity is "out of host capacity", try another availability domain or retry later.

## 5. Network access

1. In the VCN's security list (or a network security group on the instance), add ingress rules:
   - TCP 22 from **your own IP only**;
   - TCP 80 and TCP 443 from `0.0.0.0/0`;
   - optionally UDP 443 from `0.0.0.0/0` (HTTP/3).
2. Ubuntu images on OCI also ship host firewall rules that allow only SSH. Docker inserts its own rules for
   published ports, which normally makes them reachable. If ports 80/443 still time out once the stack is up, add
   rules on the host:
   ```sh
   sudo iptables -I INPUT 5 -p tcp -m multiport --dports 80,443 -j ACCEPT
   sudo netfilter-persistent save
   ```
3. Never open 5432, 8080, 8081 or 3000. The compose file doesn't publish them, so keep it that way.

## 6. Install Docker

```sh
ssh ubuntu@<public-ip>
sudo apt-get update && sudo apt-get -y upgrade
curl -fsSL https://get.docker.com | sudo sh      # Docker Engine + compose plugin (arm64)
sudo usermod -aG docker ubuntu && exit           # sign in again for the group to apply
docker version && docker compose version
```

Enable unattended security updates: `sudo dpkg-reconfigure -plow unattended-upgrades`.

## 7. Get the code

```sh
git clone <your repository URL> enterprise-it-simulator && cd enterprise-it-simulator
```

Only the repository is needed on the server. It contains no database and no secrets: `.env`, `deploy/.env`,
`prisma/dev.db` and backups are all gitignored.

## 8. Configure `deploy/.env`

```sh
cp deploy/env.example deploy/.env && chmod 600 deploy/.env
for v in SUPERUSER OWNER APP; do echo "MRTA_DB_${v}_PASSWORD=$(openssl rand -base64 32 | tr -d '/+=')"; done
```

1. Paste the three generated lines into `deploy/.env`.
2. Set `MRTA_SITE_ADDRESS` (for example `sim.example.com`) and `MRTA_PUBLIC_URL` (`https://sim.example.com`).
3. Compose refuses to start while any password is empty. There are no default passwords in production.

**Mail** (account confirmation, password reset, inactivity reminders). Set `MRTA_SMTP_HOST`, `MRTA_SMTP_PORT`, `MRTA_SMTP_USERNAME`,
`MRTA_SMTP_PASSWORD` and `MRTA_MAIL_FROM` (see `deploy/env.example`). Any SMTP relay with STARTTLS will do; on OCI that is Email Delivery
(`smtp.email.<region>.oci.oraclecloud.com`, port 587, SMTP credentials from the console, an approved sender for the
From address; not tested here: the delivery code is tested against a local SMTP server). Without an SMTP host, mail is queued in the database and never sent: people can still register and sign
in, but "forgot password" can't reach them. Once mail is delivered, set `MRTA_REQUIRE_VERIFIED_EMAIL=true` so a new
account has to confirm its address before signing in. The development outbox page is always off in production.
Step by step, including the OCI Email Delivery setup, DNS records and a test: `docs/EMAIL.md`. Check the relay with
`deploy/mail-test.sh you@example.com` before making verification mandatory. Mail also carries the inactivity reminder.

The database passwords are written into the Postgres volume when it is first created
(`docker/postgres/init-roles.sql`). Changing them in `deploy/.env` later doesn't change them in the database.
Change them with `ALTER ROLE … PASSWORD` first.

## 9. DNS and HTTPS

1. Create an `A` record for `MRTA_SITE_ADDRESS` pointing at the instance's public IP. Wait until
   `dig +short sim.example.com` returns it.
2. Caddy requests the certificate on its first start. This needs ports 80 and 443 to be reachable (section 5).
   Renewal is automatic. Certificates are kept in the `caddy_data` volume.

## 10. Build and start

```sh
docker compose -f deploy/compose.prod.yml up -d --build
docker compose -f deploy/compose.prod.yml ps        # wait for backend and frontend to report (healthy)
```

- The images are built for the server's own architecture, arm64 on A1.
- To build elsewhere, use `docker buildx build --platform linux/arm64`. See the comments at the top of
  `backend/Dockerfile` and `Dockerfile.frontend`.
- On first start, Flyway creates the schema. The backend logs `Successfully applied N migrations`.

## 11. Install the baseline organization

New training environments are cloned from a baseline template, and a new database has none.

**Option A: on the server.** This needs Node 22 and `npm ci`:
```sh
deploy/install-baseline.sh
```

**Option B: build the baseline on your computer and copy it.**
```sh
node scripts/migration/build-baseline.mjs /tmp/baseline.db     # on your computer
scp /tmp/baseline.db ubuntu@<ip>:~/baseline.db
deploy/install-baseline.sh ~/baseline.db                       # on the server
```

Either way, the baseline is a fresh deterministic seed, never a developer's database. Running the script again
installs a new template version. Existing environments are not changed.

## 12. First sign-in and checks

1. Open `https://sim.example.com`, register a platform account, create an environment and wait until it's READY.
2. Set its simulated administrator password, then sign in to the simulation as `admin`.
3. Check:
   - `curl -sI https://sim.example.com/login` shows the security headers;
   - `curl -s -o /dev/null -w '%{http_code}' https://sim.example.com/actuator/health` returns `404`.

### The first Platform Administrator

Nobody is an administrator after installation, and registration never makes one. Register your own account in the
browser, then on the server:

```sh
deploy/grant-admin.sh you@example.com
```

Within 10 seconds your session shows **Platform administration** (`/platform/admin`): accounts, environment and
snapshot totals, mail status; disable or enable accounts, make or remove administrators. The tool only promotes an
account that already exists; it never creates one or sets a password. Every change is in the platform audit log
(`platform_audit_event`). There is always at least one active administrator: the last one can't be disabled, demoted or
deleted. Administrators can't open anyone's environment.

## 13. Backups

```sh
deploy/backup.sh                    # → deploy/backups/<UTC timestamp>/
```

- **Contents:** an online `pg_dump` (custom format) of the whole database, a tarball of the snapshot files, the
  schema version, and SHA-256 sums.
- **Schedule it** with `crontab -e`:
  ```
  15 3 * * * cd ~/enterprise-it-simulator && deploy/backup.sh >> deploy/backups/backup.log 2>&1
  ```
- **Copy backups off the server.** OCI Object Storage has an Always Free allowance. Use the `oci os object put`
  CLI or rclone.
- **Prune old ones:** `find deploy/backups -maxdepth 1 -mtime +14 -exec rm -rf {} +`.
- **Backups contain every trainee's data.** Keep them private, and encrypt them before uploading (for example
  `age` or `gpg`).

### Snapshot files in OCI Object Storage (optional)

By default snapshot archives are files in the `snapshots` volume on the instance's boot volume. To keep them in
Object Storage instead (they then survive the instance and don't fill its disk):

1. Create a private bucket (for example `mrta-snapshots`) and turn on **Object Versioning** for it, so an archive
   deleted after a database backup can still be recovered with that backup.
2. Create a **Customer Secret Key** for a user that may only manage objects in that bucket (a policy such as
   `allow group mrta-snapshots to manage objects in compartment <c> where target.bucket.name='mrta-snapshots'`).
3. In `deploy/.env`: `MRTA_SNAPSHOT_STORE=s3`, `MRTA_S3_ENDPOINT=https://<namespace>.compat.objectstorage.<region>.oraclecloud.com`,
   `MRTA_S3_REGION=<region>`, `MRTA_S3_BUCKET`, `MRTA_S3_ACCESS_KEY`, `MRTA_S3_SECRET_KEY` (see `deploy/env.example`).
   The namespace is shown by `oci os ns get`.
4. `docker compose -f deploy/compose.prod.yml up -d backend`. The log says `Snapshots: S3-compatible bucket …`.

Snapshots taken before the switch stay in the volume and can't be restored after it: switch before trainees start,
or ask them to take new snapshots. The S3 client is tested against an S3-compatible server with signature checking
(SeaweedFS), not against OCI itself; take one snapshot and restore it after switching.

Limits for every store: 5 manual snapshots plus 1 safety snapshot per environment, and at most
`MRTA_SNAPSHOT_MAX_BYTES` (500 MB) of snapshots per environment (a manual snapshot that doesn't fit is refused; safety
snapshots never are). Safety snapshots older than `MRTA_SNAPSHOT_SAFETY_RETENTION` (30 days) are removed.

## 14. Restore

```sh
deploy/restore.sh deploy/backups/<timestamp> --yes
```

The script:
1. checks the SHA-256 sums;
2. stops the frontend and backend;
3. restores the database in one transaction (`pg_restore --clean`);
4. replaces the snapshot files;
5. starts the services again.

Without `--yes` it only explains what it would do. Restore into the same application version that made the backup
(see `schema-version`). Signed-in users have to sign in again afterwards.

## 15. Updating

```sh
deploy/backup.sh
git pull
docker compose -f deploy/compose.prod.yml up -d --build
```

- Flyway applies new migrations on start.

### Rolling back a failed update

Flyway migrations only go forward, so the old version can't run on a database the new one has migrated. Roll back
the code *and* the data together, to the backup taken just before the update:

1. Note what's running: `git log -1 --oneline` and `docker compose -f deploy/compose.prod.yml logs --tail 200 backend`
   (keep the log: it says why the update failed).
2. Return to the previous version: `git checkout <previous commit>` (the one you noted before `git pull`).
3. Rebuild it: `docker compose -f deploy/compose.prod.yml build`.
4. Restore the pre-update backup: `deploy/restore.sh deploy/backups/<timestamp> --yes`. It checks the checksums,
   stops the application, restores the database and the snapshot files in one go, and starts the (old) application.
5. Check: `docker compose -f deploy/compose.prod.yml ps` shows everything healthy; sign in; open an environment.

Anything trainees did between the backup and the rollback is lost, which is why the backup comes immediately before
the update. If the backend never became healthy, nothing was written after the backup except Flyway's own changes.

## 16. Logs and health

- Logs: `docker compose -f deploy/compose.prod.yml logs -f backend`. The same works for `frontend`, `caddy` and
  `postgres`. Each container's log is rotated at 3 × 10 MB (`x-logging` in the compose file).
- **Health.** The compose healthchecks restart nothing by themselves; they gate startup order and show in
  `ps`. The containers use `restart: unless-stopped`, and the JVM exits on out-of-memory so Docker restarts it.
- **Readiness** is served on the management port 8081 inside the backend container only:
  `docker compose -f deploy/compose.prod.yml exec backend curl -s localhost:8081/actuator/health`.

## 17. Resource consumption

Measured by the local rehearsal (§29 step 17). The setup was Apple Silicon running Colima (2 vCPU, 4 GB, arm64),
two trainee environments, idle after the workflows.

| | Measured | Limit (compose.prod.yml) |
|---|---|---|
| backend (Spring Boot, JVM) | 422 MiB, ~8% of one CPU idle | 1.5 GiB (rehearsal: 1 GiB) |
| postgres | 80 MiB | 1 GiB |
| frontend (Next.js) | 64 MiB | 512 MiB |
| caddy | 12 MiB | 128 MiB |
| **Total** | **≈ 580 MiB** | ≈ 3.2 GiB |
| Database, two environments + baseline | 27 MB | |
| One backup (`deploy/backup.sh`) | 1.4 MB | |
| Images | backend 215 MB, frontend 143 MB | |
| Cold start (all services healthy) | 24–31 s | |

Notes:
- **Backend memory.** It is capped at 1.5 GB in production (`MRTA_BACKEND_MEMORY`) with a heap of 50% of that.
  Each extra environment costs database rows, not much memory. The background jobs work through environments with
  small, fixed thread pools.
- **Database.** A new environment adds about the baseline's 5,000 rows and grows with use (tickets, events, audit).
  A long-used environment can reach around 33,000 rows. Snapshot files are gzip-compressed: roughly 0.1–0.8 MB each,
  depending on the environment's size. The quota is 5 manual snapshots plus 1 safety snapshot per environment.
- **CPU.** The background jobs run every 1–5 s, but only for environments used in the last 30 minutes
  (`mrta.heartbeat.idle-after`); idle and template environments cost nothing. Expect a light load per trainee who is
  actually working.
- **Database connections.** The pool has 10 connections (`MRTA_DB_POOL_SIZE`); at most 8 outermost transactions run
  at once and 2 are kept for nested audit writes, so a burst of requests queues briefly instead of deadlocking.

## 17a. Accounts, guest demos and data retention

Full description: `docs/ACCOUNTS-AND-RETENTION.md`. On a server:

- **Sessions** are stored in PostgreSQL and survive restarts and updates; they end 7 days after sign-in.
- **Guest demos** are on by default, with limits sized for an Always Free VM (20 live demos, 3 per address and 30 in
  total per hour, at most 2 being created at once, none while the database is over 10 GiB). Each live demo is a full
  environment (a few MB of rows plus its share of memory when active): lower `MRTA_GUESTS_MAX_ACTIVE` on a smaller
  machine, or `MRTA_GUESTS_ENABLED=false` to switch the demo off.
- **Inactivity cleanup** runs every 15 minutes (`MRTA_RETENTION_*`). Before relying on it on a new server:
  1. Set `MRTA_SMTP_HOST` etc. if you want reminder e-mails (without SMTP, nobody is warned).
  2. Optionally start with `MRTA_RETENTION_DRY_RUN=true` and read the backend log line `Account cleanup (DRY RUN…)`.
  3. Accounts that existed before this feature (an upgraded server) are not subject to the policy until reviewed:
     `deploy/retention-review.sh` lists them and changes nothing; `deploy/retention-review.sh --apply` initializes
     them with a full 7-day period from that moment (Platform Administrators and developer-environment owners stay
     protected). Locally: `scripts/migration/run-tool.sh retention-review [--mrta.retention.apply=true]`.
- A cleanup that was interrupted (restart, crash) is finished by the next run; nothing needs doing by hand.

## 18. Security checklist

- **Exposure:** only 80/443 are public; SSH is limited to your IP. Postgres, the backend and the management port are
  internal.
- **Secrets:** they live only in `deploy/.env` (mode 600, gitignored). The images contain no env files or databases
  (the frontend build context is an allowlist, `.dockerignore`).
- **Authentication:**
  - Platform sign-in and sign-up are rate limited per client address; Caddy passes the real one.
  - Cookies are `Secure`, `HttpOnly` and `SameSite=Lax`; platform sessions are stored server-side (PostgreSQL), end
    7 days after sign-in, and are deleted with their account.
  - Guest demos need a proof of work and are rate limited per address and overall; capacity answers never reveal
    how many people are using the site.
  - State-changing calls need the CSRF token.
- **Isolation:**
  - Every simulator request runs inside the trainee's own environment under row-level security, as `mrta_app`
    (NOBYPASSRLS).
  - A simulated administrator has no platform powers: the platform account stays a TRAINEE.
- **Interfaces:** OpenAPI/Swagger UI is disabled in production (`MRTA_OPENAPI_ENABLED=false`).
- **Containers:** both application images run as an unprivileged user (uid 10001).

## 19. Troubleshooting

| Symptom | Check |
|---|---|
| Certificate not issued | Does DNS resolve to the instance? Are ports 80/443 open in the security list and the host firewall? Read `docker compose … logs caddy`. |
| `required variable … is missing` | `deploy/.env` is missing a password (section 8). |
| Backend restarts repeatedly | `logs backend`: is it a database password mismatch (section 8) or an out-of-memory error? Raise `MRTA_BACKEND_MEMORY`. |
| New environments stay PROVISIONING or FAIL | The baseline isn't installed (section 11). |
| Sign-up returns 429 | The per-address sign-up limit was reached. Wait for the window to pass. |

## 20. Local rehearsal (deployment acceptance test)

```sh
node scripts/migration/acceptance/deploy-acceptance.mjs [--keep] [--report report.json]
```

- **What it does.** It builds the production images and starts this same compose file as a throwaway project,
  `mrta-accept`, on `127.0.0.1:8088` over plain HTTP. The passwords are generated for the run. It then runs the
  prompt's §29 checks:
  - ARM64;
  - a clean start and migrations;
  - two trainees and their environments;
  - Service Desk and infrastructure workflows;
  - monitoring;
  - SSE through Caddy;
  - snapshot restore;
  - a container restart;
  - backup and restore;
  - security boundaries;
  - a secrets scan;
  - resource figures.
- **Clean-up.** It removes the project and its volumes afterwards. It never touches the development stack or
  `prisma/dev.db`.
