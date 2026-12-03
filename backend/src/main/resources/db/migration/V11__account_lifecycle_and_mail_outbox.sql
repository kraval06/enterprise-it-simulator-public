-- Platform account lifecycle: sessions that end when the account's credentials change, and outgoing mail.

-- Bumped when a password is reset, or the account is disabled or deleted: every session signed in before that ends
-- on its next request (AccountSessionFilter). A password change by the signed-in user keeps that one session.
ALTER TABLE platform_account ADD COLUMN session_epoch integer NOT NULL DEFAULT 0;

-- Outgoing mail (verification links, password resets). Written in the same transaction as the change that sends it;
-- MailDispatcher delivers PENDING rows over SMTP when SMTP is configured. The body (it holds a one-time link) is
-- cleared once sent; unsent rows are removed after mrta.mail.retention.
CREATE TABLE platform_mail_outbox (
    id          uuid        PRIMARY KEY,
    to_address  text        NOT NULL,
    subject     text        NOT NULL,
    body        text,
    status      text        NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
    attempts    integer     NOT NULL DEFAULT 0,
    last_error  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    sent_at     timestamptz
);
CREATE INDEX platform_mail_outbox_pending_idx ON platform_mail_outbox (created_at) WHERE status = 'PENDING';

-- (The application role's access comes from V1's default privileges. Platform tables have no RLS: they belong to no environment.)
