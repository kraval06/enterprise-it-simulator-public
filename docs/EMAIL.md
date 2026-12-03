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

`docker compose` (development) has no SMTP; mail goes to the development outbox, readable at
`http://localhost:3000/platform/dev-outbox` (never enabled in production). The delivery code is tested against a throwaway SMTP
server (`MailDispatchIT`: verification, reset, the inactivity reminder, and `mail-test`).
