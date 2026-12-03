-- Persistent platform sessions, guest demo accounts, and the registered-account inactivity policy.
-- Additive only: no existing row is deleted, and no existing account becomes subject to automatic deletion here.

-- ── Platform sessions (Spring Session JDBC, its standard PostgreSQL schema) ────────────────────────────────────────
-- Sessions live in the database, so a backend restart no longer signs everyone out. PRINCIPAL_NAME is the platform
-- account id (PlatformPrincipal.toString), which lets every session of an account be revoked at once.
CREATE TABLE spring_session (
    primary_id            char(36)     NOT NULL,
    session_id            char(36)     NOT NULL,
    creation_time         bigint       NOT NULL,
    last_access_time      bigint       NOT NULL,
    max_inactive_interval int          NOT NULL,
    expiry_time           bigint       NOT NULL,
    principal_name        varchar(100),
    CONSTRAINT spring_session_pk PRIMARY KEY (primary_id)
);
CREATE UNIQUE INDEX spring_session_ix1 ON spring_session (session_id);
CREATE INDEX spring_session_ix2 ON spring_session (expiry_time);
CREATE INDEX spring_session_ix3 ON spring_session (principal_name);

CREATE TABLE spring_session_attributes (
    session_primary_id char(36)     NOT NULL,
    attribute_name     varchar(200) NOT NULL,
    attribute_bytes    bytea        NOT NULL,
    CONSTRAINT spring_session_attributes_pk PRIMARY KEY (session_primary_id, attribute_name),
    CONSTRAINT spring_session_attributes_fk FOREIGN KEY (session_primary_id) REFERENCES spring_session (primary_id) ON DELETE CASCADE
);

-- ── Guest accounts ──────────────────────────────────────────────────────────────────────────────────────────────
-- A guest is a real, separate platform account (its own id, environment and sessions) with no address or password,
-- created by "Try Guest Demo" and deleted, with everything it owns, at expires_at.
ALTER TABLE platform_account DROP CONSTRAINT platform_account_role_check;
ALTER TABLE platform_account ADD CONSTRAINT platform_account_role_check CHECK (role IN ('TRAINEE', 'PLATFORM_ADMIN', 'GUEST'));
ALTER TABLE platform_account ADD COLUMN expires_at timestamptz;
ALTER TABLE platform_account ADD CONSTRAINT platform_account_guest_expiry_ck CHECK ((role = 'GUEST') = (expires_at IS NOT NULL));
CREATE INDEX platform_account_guest_expiry_idx ON platform_account (expires_at) WHERE role = 'GUEST';

-- ── Registered-account inactivity policy ────────────────────────────────────────────────────────────────────────
-- last_activity_at: the last QUALIFYING activity (an interactive sign-in, or a successful state-changing request the
--   signed-in person made). Polling, event streams and background jobs never set it. UTC (timestamptz).
-- retention_applies_from: when the policy started applying to this account. NULL = not subject to automatic deletion.
--   New registrations get it at once; accounts that existed before this migration keep NULL until an operator reviews
--   and initializes them (run-tool.sh retention-review), which also restarts their clock with a full grace period.
-- retention_exempt: never deleted for inactivity (set below for the owners of imported developer environments).
-- inactivity_warning_sent_at: the reminder mail for the current inactive stretch was queued (cleared by activity).
-- deletion_started_at: automatic deletion began (the account can no longer sign in); a run that is interrupted
--   resumes from here. Also set while a guest is being removed.
ALTER TABLE platform_account ADD COLUMN last_activity_at timestamptz;
ALTER TABLE platform_account ADD COLUMN retention_applies_from timestamptz;
ALTER TABLE platform_account ADD COLUMN retention_exempt boolean NOT NULL DEFAULT false;
ALTER TABLE platform_account ADD COLUMN inactivity_warning_sent_at timestamptz;
ALTER TABLE platform_account ADD COLUMN deletion_started_at timestamptz;
CREATE INDEX platform_account_retention_idx ON platform_account (last_activity_at)
    WHERE deleted_at IS NULL AND retention_applies_from IS NOT NULL AND NOT retention_exempt;

-- The imported developer environment's owner is never deleted for inactivity.
UPDATE platform_account SET retention_exempt = true
WHERE id IN (SELECT owner_account_id FROM training_environment WHERE kind = 'DEVELOPER' AND owner_account_id IS NOT NULL);

-- ── Cluster-wide job leases (one cleanup run at a time, even across instances or after a crash) ─────────────────
CREATE TABLE platform_job_lease (
    name        text        PRIMARY KEY,
    holder      text        NOT NULL,
    expires_at  timestamptz NOT NULL
);

-- ── Snapshot files waiting to be removed from storage ───────────────────────────────────────────────────────────
-- Written in the same transaction that deletes the snapshot rows, removed once the file is gone, retried until then:
-- a crash between the database delete and the storage delete can't leave an orphaned archive.
CREATE TABLE snapshot_object_deletion (
    storage_key   text        PRIMARY KEY,
    queued_at     timestamptz NOT NULL DEFAULT now(),
    attempts      integer     NOT NULL DEFAULT 0,
    last_error    text
);

-- (Access for the application role comes from V1's default privileges. These are platform tables: no RLS.)
