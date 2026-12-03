-- V5: environment snapshots (D5). Metadata only; the data lives in the SnapshotStore
-- (gzip JSONL, local disk or S3-compatible). Platform-level: not environment-scoped
-- through RLS, access is checked by ownership in the service.
CREATE TABLE environment_snapshot (
    id             uuid        PRIMARY KEY,
    environment_id uuid        NOT NULL REFERENCES training_environment (id) ON DELETE CASCADE,
    kind           text        NOT NULL CHECK (kind IN ('MANUAL', 'SAFETY')),
    name           text        NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    description    text        CHECK (length(description) <= 500),
    schema_version text        NOT NULL,
    format_version integer     NOT NULL,
    row_count      bigint      NOT NULL,
    size_bytes     bigint      NOT NULL,
    sha256         text        NOT NULL,
    storage_key    text        NOT NULL UNIQUE,
    created_by     uuid        REFERENCES platform_account (id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX environment_snapshot_env_idx ON environment_snapshot (environment_id, created_at DESC);
-- At most one safety snapshot per environment.
CREATE UNIQUE INDEX environment_snapshot_one_safety ON environment_snapshot (environment_id) WHERE kind = 'SAFETY';
