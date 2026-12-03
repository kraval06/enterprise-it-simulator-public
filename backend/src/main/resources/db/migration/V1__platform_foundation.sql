-- V1: platform-level tables (NOT environment-scoped) and the tenancy helpers every
-- environment-scoped table will use.
--
-- Two database roles (created outside Flyway, see docker/postgres/init-roles.sql):
--   * owner role: runs these migrations, owns every table
--   * ${appRole}: the role the running application uses; DML only, no DDL, no BYPASSRLS
-- Row-level security policies apply to ${appRole} because it does not own the tables.

-- ── Tenancy helper ──────────────────────────────────────────────────────────────────
-- The environment the current transaction is acting for. The application sets it with
-- set_config('app.environment_id', <uuid>, true) at the start of every transaction
-- (EnvironmentAwareTransactionManager). Unset or empty means NULL, so RLS policies
-- comparing against it match nothing: fail closed.
CREATE FUNCTION app_current_environment() RETURNS uuid
    LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.environment_id', true), '')::uuid $$;

-- ── Platform accounts (real people who use the hosted simulator) ────────────────────
CREATE TABLE platform_account (
    id                 uuid        PRIMARY KEY,
    email              text        NOT NULL,
    display_name       text        NOT NULL,
    password_hash      text        NOT NULL,
    role               text        NOT NULL CHECK (role IN ('TRAINEE', 'PLATFORM_ADMIN')),
    email_verified_at  timestamptz,
    disabled_at        timestamptz,
    deleted_at         timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    version            bigint      NOT NULL DEFAULT 0
);
-- Case-insensitive uniqueness among live accounts.
CREATE UNIQUE INDEX platform_account_email_uq ON platform_account (lower(email)) WHERE deleted_at IS NULL;

-- One-time tokens (email verification, password reset). Only a SHA-256 hash is stored.
CREATE TABLE platform_account_token (
    id           uuid        PRIMARY KEY,
    account_id   uuid        NOT NULL REFERENCES platform_account (id) ON DELETE CASCADE,
    purpose      text        NOT NULL CHECK (purpose IN ('VERIFY_EMAIL', 'RESET_PASSWORD')),
    token_hash   text        NOT NULL UNIQUE,
    expires_at   timestamptz NOT NULL,
    used_at      timestamptz,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_account_token_account_idx ON platform_account_token (account_id, purpose);

-- ── Baseline templates (versioned, sanitized starting points for new environments) ──
CREATE TABLE environment_template (
    id           uuid        PRIMARY KEY,
    code         text        NOT NULL,
    version      integer     NOT NULL,
    description  text        NOT NULL,
    schema_version text      NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (code, version)
);

-- ── Training environments (one private simulated enterprise per trainee) ────────────
CREATE TABLE training_environment (
    id                 uuid        PRIMARY KEY,
    owner_account_id   uuid        NOT NULL REFERENCES platform_account (id),
    name               text        NOT NULL,
    status             text        NOT NULL CHECK (status IN ('PROVISIONING', 'READY', 'FAILED', 'RESTORING', 'DELETING')),
    template_id        uuid        REFERENCES environment_template (id),
    -- Incremented by every restore/reset. Background work stamps the epoch it started
    -- under and aborts if it changed, so stale jobs can never write into restored data.
    epoch              bigint      NOT NULL DEFAULT 0,
    provisioning_step  text,
    provisioning_error text,
    last_activity_at   timestamptz NOT NULL DEFAULT now(),
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    version            bigint      NOT NULL DEFAULT 0
);
CREATE INDEX training_environment_owner_idx ON training_environment (owner_account_id);
CREATE INDEX training_environment_activity_idx ON training_environment (status, last_activity_at);

-- ── Platform audit (account and environment lifecycle; simulated-world audit is separate) ─
CREATE TABLE platform_audit_event (
    id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at     timestamptz NOT NULL DEFAULT now(),
    actor_account_id uuid,
    action          text        NOT NULL,
    target_type     text,
    target_id       text,
    success         boolean     NOT NULL DEFAULT true,
    remote_addr     text,
    details         text
);
CREATE INDEX platform_audit_event_actor_idx ON platform_audit_event (actor_account_id, occurred_at DESC);

-- ── Privileges for the application role ─────────────────────────────────────────────
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${appRole};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${appRole};
GRANT EXECUTE ON FUNCTION app_current_environment() TO ${appRole};
-- Tables created by later migrations get the same DML grants automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${appRole};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${appRole};
-- Audit is append-only for the application.
REVOKE UPDATE, DELETE ON platform_audit_event FROM ${appRole};
