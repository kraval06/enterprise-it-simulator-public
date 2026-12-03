-- V2: tenancy machinery every environment-scoped table uses, plus the first scoped
-- tables (simulated operators and the Knowledge Base).
--
-- Conventions for EVERY environment-scoped table (docs/migration/01-PHASE0-AUDIT.md D1):
--   * PRIMARY KEY (environment_id, id): legacy cuid ids are kept, identical ids may exist
--     in different environments, and template cloning or snapshot restore copies rows
--     without remapping ids.
--   * Foreign keys are composite (environment_id, x_id), so a row can only reference a
--     row in its own environment: the database itself prevents cross-environment links.
--     They are DEFERRABLE INITIALLY DEFERRED, so clone and restore can insert in any order.
--   * Business uniques are (environment_id, ...).
--   * SELECT register_environment_table('<name>') enables row-level security and adds
--     the table to the registry that clone, snapshot and reset iterate over.

-- ── Environment kinds ──────────────────────────────────────────────────────────────
-- TEMPLATE environments hold a baseline and are owned by no one. DEVELOPER holds the
-- data imported from the legacy SQLite database.
ALTER TABLE training_environment ADD COLUMN kind text NOT NULL DEFAULT 'TRAINEE'
    CHECK (kind IN ('TRAINEE', 'TEMPLATE', 'DEVELOPER'));
ALTER TABLE training_environment ALTER COLUMN owner_account_id DROP NOT NULL;
ALTER TABLE training_environment ADD CONSTRAINT training_environment_owner_ck
    CHECK ((kind = 'TEMPLATE') = (owner_account_id IS NULL));
ALTER TABLE environment_template ADD COLUMN environment_id uuid REFERENCES training_environment (id);

-- ── Registry of environment-scoped tables ──────────────────────────────────────────
CREATE TABLE environment_table_registry (
    table_name    text PRIMARY KEY,
    registered_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON environment_table_registry TO ${appRole};

CREATE FUNCTION register_environment_table(tbl text) RETURNS void
    LANGUAGE plpgsql
AS $$
BEGIN
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
        'CREATE POLICY environment_isolation ON %I USING (environment_id = app_current_environment()) '
        'WITH CHECK (environment_id = app_current_environment())', tbl);
    INSERT INTO environment_table_registry (table_name) VALUES (tbl);
END $$;
-- Only migrations (the owner) may call it.
REVOKE ALL ON FUNCTION register_environment_table(text) FROM PUBLIC;

-- ── Per-environment counters (KB0001, INC0001001, EMP10042...) ──────────────────────
-- Replaces the legacy "max + 1" lookups, which could race. One row per environment and
-- counter. UPDATE ... RETURNING serializes concurrent callers on the row lock.
CREATE TABLE environment_counter (
    environment_id uuid   NOT NULL REFERENCES training_environment (id) ON DELETE CASCADE,
    id             text   NOT NULL, -- counter name, e.g. 'KB'
    value          bigint NOT NULL,
    PRIMARY KEY (environment_id, id)
);
SELECT register_environment_table('environment_counter');

-- ── Simulated operators (the in-simulation sign-in accounts) ───────────────────────
-- NOT platform accounts. Their roles are simulated enterprise roles and never grant
-- platform authority (D2).
CREATE TABLE sim_operator (
    environment_id       uuid        NOT NULL REFERENCES training_environment (id) ON DELETE CASCADE,
    id                   text        NOT NULL,
    username             text        NOT NULL,
    password_hash        text        NOT NULL,
    display_name         text        NOT NULL,
    role                 text        NOT NULL CHECK (role IN ('ADMIN', 'TECHNICIAN', 'EMPLOYEE')),
    is_system            boolean     NOT NULL DEFAULT false,
    employee_id          text,
    must_change_password boolean     NOT NULL DEFAULT false,
    created_at           timestamptz NOT NULL DEFAULT now(),
    staff_employee_id    text,
    deleted_at           timestamptz,
    deleted_username     text,
    disabled_at          timestamptz,
    disabled_ad_account  boolean     NOT NULL DEFAULT false,
    PRIMARY KEY (environment_id, id),
    UNIQUE (environment_id, username)
);
-- employee_id / staff_employee_id get their composite FKs when the employee table arrives (Phase 4).
SELECT register_environment_table('sim_operator');

-- ── Simulated-world audit log (legacy AuditEvent) ──────────────────────────────────
-- Everything a simulated operator does, inside one environment. Platform-level actions
-- (sign-ups, environment lifecycle) go to platform_audit_event instead.
CREATE TABLE audit_event (
    environment_id uuid        NOT NULL REFERENCES training_environment (id) ON DELETE CASCADE,
    id             text        NOT NULL,
    timestamp      timestamptz NOT NULL DEFAULT now(),
    actor_id       text,
    actor_name     text        NOT NULL,
    action         text        NOT NULL,
    target_type    text        NOT NULL,
    target_id      text,
    details        text,
    success        boolean     NOT NULL DEFAULT true,
    related_id     text,
    PRIMARY KEY (environment_id, id),
    FOREIGN KEY (environment_id, actor_id) REFERENCES sim_operator (environment_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX audit_event_time_idx ON audit_event (environment_id, timestamp DESC);
CREATE INDEX audit_event_target_idx ON audit_event (environment_id, target_id);
SELECT register_environment_table('audit_event');

-- ── Knowledge Base ─────────────────────────────────────────────────────────────────
CREATE TABLE knowledge_article (
    environment_id      uuid        NOT NULL REFERENCES training_environment (id) ON DELETE CASCADE,
    id                  text        NOT NULL,
    article_id          text        NOT NULL, -- KB0001
    title               text        NOT NULL,
    category            text        NOT NULL,
    symptoms            text        NOT NULL,
    prerequisites       text,
    procedure           text        NOT NULL,
    commands            text,
    expected_results    text,
    alternatives        text,
    escalation_criteria text,
    is_draft            boolean     NOT NULL DEFAULT false,
    last_updated        timestamptz NOT NULL DEFAULT now(),
    created_at          timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (environment_id, id),
    UNIQUE (environment_id, article_id)
);
CREATE INDEX knowledge_article_category_idx ON knowledge_article (environment_id, category);
SELECT register_environment_table('knowledge_article');

CREATE TABLE article_bookmark (
    environment_id uuid NOT NULL REFERENCES training_environment (id) ON DELETE CASCADE,
    id             text NOT NULL,
    operator_id    text NOT NULL,
    article_id     text NOT NULL,
    PRIMARY KEY (environment_id, id),
    UNIQUE (environment_id, operator_id, article_id),
    FOREIGN KEY (environment_id, operator_id) REFERENCES sim_operator (environment_id, id)
        ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (environment_id, article_id) REFERENCES knowledge_article (environment_id, id)
        ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
);
SELECT register_environment_table('article_bookmark');

-- ── Template cloning ───────────────────────────────────────────────────────────────
-- Copies every registered table's rows from a TEMPLATE environment into a new,
-- still-empty environment that is PROVISIONING. It runs as the owner (SECURITY DEFINER)
-- because it reads one environment and writes another, which RLS forbids the app role.
-- The checks below are what keep it from becoming a way to copy someone else's
-- environment: the source must be a template, and the target must be provisioning and empty.
CREATE FUNCTION clone_environment_from_template(source_env uuid, target_env uuid) RETURNS integer
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
AS $$
DECLARE
    tbl    text;
    cols   text;
    copied integer := 0;
    n      integer;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM training_environment WHERE id = source_env AND kind = 'TEMPLATE') THEN
        RAISE EXCEPTION 'source % is not a template environment', source_env;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM training_environment WHERE id = target_env AND kind <> 'TEMPLATE' AND status = 'PROVISIONING') THEN
        RAISE EXCEPTION 'target % is not a provisioning environment', target_env;
    END IF;
    SET CONSTRAINTS ALL DEFERRED;
    FOR tbl IN SELECT table_name FROM environment_table_registry ORDER BY table_name LOOP
        EXECUTE format('SELECT count(*) FROM %I WHERE environment_id = $1', tbl) INTO n USING target_env;
        IF n > 0 THEN
            RAISE EXCEPTION 'target % already has rows in %', target_env, tbl;
        END IF;
        SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) INTO cols
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = tbl AND column_name <> 'environment_id';
        EXECUTE format('INSERT INTO %I (environment_id, %s) SELECT $1, %s FROM %I WHERE environment_id = $2',
                       tbl, cols, cols, tbl) USING target_env, source_env;
        GET DIAGNOSTICS n = ROW_COUNT;
        copied := copied + n;
    END LOOP;
    RETURN copied;
END $$;
REVOKE ALL ON FUNCTION clone_environment_from_template(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clone_environment_from_template(uuid, uuid) TO ${appRole};
