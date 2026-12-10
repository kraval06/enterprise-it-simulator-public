# Outgoing email (production)

The Spring backend sends three kinds of mail, all through one SMTP relay:

| Mail | When | Needed for |
|---|---|---|
| Confirm your email address | registration; "resend" on the platform page | `MRTA_REQUIRE_VERIFIED_EMAIL=true` (new accounts can't sign in until confirmed) |
| Reset your password | "Forgot password" | password resets |
| Your account will be deleted soon | ~24 h before inactivity deletion (verified addresses only) | the reminder (deletion happens on schedule with or without it) |

Guests have no address and never get mail.

## How it works

Mail is written to `platform_mail_outbox` in the same transaction as the change that caused it, and
`MailDispatcher` sends pending rows every 15 seconds (up to 5 attempts; a sent message's body is removed; rows are
kept 2 days). With no `MRTA_SMTP_HOST`, mail stays queued and is never sent, and nothing else breaks: people can
register and sign in, but can't reset a forgotten password and aren't reminded before deletion.

## Configuration (`deploy/.env`, never committed)

| Variable | Example | |
|---|---|---|
| `MRTA_SMTP_HOST` | `smtp.email.<region>.oci.oraclecloud.com` | empty = mail off |
| `MRTA_SMTP_PORT` | `587` | |
| `MRTA_SMTP_STARTTLS` | `true` | keep `true` for any relay on the internet |
| `MRTA_SMTP_USERNAME` | the relay's SMTP user name | |
| `MRTA_SMTP_PASSWORD` | the relay's SMTP password | a secret: only in `deploy/.env` (mode 600) |
| `MRTA_MAIL_FROM` | `Enterprise IT Simulator <no-reply@sim.example.com>` | must be a sender the relay allows |
| `MRTA_PUBLIC_URL` | `https://sim.example.com` | already required; used for the links in the mail |
| `MRTA_REQUIRE_VERIFIED_EMAIL` | `true` | only after `deploy/mail-test.sh` succeeds |

## Choosing a relay

Any SMTP relay with STARTTLS on port 587 works; nothing in the code is provider-specific. **Nothing has been bought or
configured.** Choose and approve a provider yourself, and check its current free allowance before relying on it.

- **OCI Email Delivery** (same cloud as the VM). In the OCI console:
  1. *Developer Services → Email Delivery → Email Domains*: create the domain you send from (e.g. `sim.example.com`),
     add the DKIM record it shows to your DNS, and add the SPF record it describes.
  2. *Approved Senders*: add the exact address of `MRTA_MAIL_FROM` (e.g. `no-reply@sim.example.com`).
  3. *Identity → your user → SMTP Credentials*: generate a credential; the user name and password go in `deploy/.env`.
     The password is shown once.
  4. *Email Delivery → Configuration*: the SMTP endpoint for your region is `MRTA_SMTP_HOST`.
  5. Check Oracle's current Free Tier page for the Email Delivery allowance on your account type; keep within it.
- **The mail provider of your domain**, if it offers authenticated SMTP submission on port 587.

Whatever you choose: SPF and DKIM on the sending domain, or the messages go to spam.

## Turning it on

```bash
nano deploy/.env                                   # the MRTA_SMTP_* and MRTA_MAIL_FROM lines
docker compose -f deploy/compose.prod.yml --env-file deploy/.env up -d backend
deploy/mail-test.sh you@example.com                # "SENT…" and exit 0, or "FAILED: <reason>"
# check the inbox (and spam); then make verification mandatory:
#   MRTA_REQUIRE_VERIFIED_EMAIL=true  in deploy/.env, and restart the backend as above
```

Then: register a throwaway account (confirmation mail arrives), use "Forgot password" on it (reset mail arrives), and
delete it. The platform administration page shows mail status (pending / sent / failed counts); the backend log has one
line per failed attempt (`docker compose -f deploy/compose.prod.yml logs backend | grep Mail`).

## Typical failures (`deploy/mail-test.sh` output)

| Message | Cause |
|---|---|
| `NOT CONFIGURED` | `MRTA_SMTP_HOST` empty, or the backend wasn't restarted with the new `.env` |
| `AuthenticationFailedException` | wrong SMTP user name or password (OCI: the SMTP credential, not your console password) |
| `MailConnectException` / timeout | wrong host or port, or outbound 587 blocked |
| `SendFailedException … sender` / `550` | `MRTA_MAIL_FROM` isn't an approved sender |

## Locally

A local installation (`npm run setup`, or `docker compose`) has no SMTP; mail goes to the development outbox (`MRTA_DEV_OUTBOX`, never enabled in
production). Its messages contain one-time links, so the backend shows it **only to the computer it runs on**:

```bash
npm run dev:outbox                     # every queued message (macOS, Linux, Windows)
npm run dev:outbox -- you@example.com  # only mail to that address
```

The command asks the backend directly (`http://127.0.0.1:8080/dev/outbox?format=json`). If the backend is in Docker,
the command runs the same request inside the container (`docker compose exec backend curl …`). With the backend
on the host (`scripts/backend.sh run`), you can also open `http://127.0.0.1:8080/dev/outbox` in a browser on that
computer. `/platform/dev-outbox` just points there.

The outbox is protected the same way as the local mail links below:
- It sits outside `/api`, and the frontend never fetches it.
- It requires a loopback TCP peer, no proxy headers and a loopback `Host`.
- The backend refuses to start with it on under the `prod` profile or with a non-localhost `MRTA_FRONTEND_ORIGIN`.

Another device on your network, including one going through `npm run dev` on `0.0.0.0`, gets a 403 and no links. The
old `/api/v1/dev/outbox` always answers 404. The delivery code is tested against a throwaway SMTP
server (`MailDispatchIT`: verification, reset, the inactivity reminder, and `mail-test`).

### Local mail links (backend outside Docker)

On your own computer, without SMTP, the sign-up, sign-in and forgot-password pages can open the verification or reset
link directly, so you don't have to copy it out of the outbox. Turn it on explicitly when starting the backend:

```bash
# macOS / Linux
docker compose up -d postgres
MRTA_DEV_LOCAL_MAIL_LINKS=true MRTA_REQUIRE_VERIFIED_EMAIL=true scripts/backend.sh run
```

```powershell
# Windows (PowerShell), from the backend folder
$env:MRTA_DEV_LOCAL_MAIL_LINKS = "true"; $env:MRTA_REQUIRE_VERIFIED_EMAIL = "true"; .\mvnw.cmd spring-boot:run
```

(`MRTA_REQUIRE_VERIFIED_EMAIL=true` is optional: it makes local sign-up behave like production. Without it, a new
account is signed in straight away and only password resets need the link.) Then run the frontend as usual (`npm run
dev`). After **Forgot password** or **Create account**, a yellow "Local development" box offers **Continue**. It opens
`http://127.0.0.1:8080/dev/local-mail-link`, which redirects to the normal reset or confirmation page with the normal
one-time token. Nothing else changes: the same token issuance, 1-hour (reset) / 24-hour (verification) expiry, single
use, password rules and rate limits apply.

What makes it local-only (enforced by the backend, `LocalMailLinkController`):

- It is off unless `MRTA_DEV_LOCAL_MAIL_LINKS=true`. `NODE_ENV` and a missing SMTP host never turn it on.
- The backend **refuses to start** with it on if SMTP is configured, the `prod` profile is active, or
  `MRTA_FRONTEND_ORIGIN` isn't `localhost`/`127.0.0.1`/`[::1]` (every real deployment, Oracle Cloud included). The
  production compose file doesn't pass the variable at all.
- The address is outside `/api`, so neither the Next.js dev server nor Caddy ever routes a request to it.
- The connection's own TCP peer must be loopback. `X-Forwarded-For`, `Forwarded`, `X-Real-IP` and the like are never
  believed. A request carrying any proxy header is refused, and so is one whose `Host` isn't loopback (DNS rebinding).
  Another device on your network (even through `npm run dev` on `0.0.0.0`) gets a 403.
- The token only goes back to that browser in a `303` redirect (`Cache-Control: no-store`, `Referrer-Policy:
  no-referrer`). It is never in a JSON response, the audit log or the backend log. Every use and refusal is audited
  (`DEV_LOCAL_MAIL_LINK`).

**Inside Docker** (`docker compose up`), the backend sees your browser's connection coming from the Docker gateway, not
from loopback, so it can't prove the browser is on your computer: don't enable the links there. Use
`npm run dev:outbox -- you@example.com` and open the link it prints.
