-- V4: support for the legacy importer.

-- Moves an identity column's sequence past the highest id in ANY environment, so rows
-- created later never collide with imported or cloned ones. Runs as the owner because
-- RLS would hide other environments' rows from the app role. Only registered tables.
CREATE FUNCTION sync_identity_sequence(tbl text) RETURNS bigint
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
AS $$
DECLARE
    seq text;
    top bigint;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM environment_table_registry WHERE table_name = tbl) THEN
        RAISE EXCEPTION '% is not an environment table', tbl;
    END IF;
    seq := pg_get_serial_sequence(quote_ident(tbl), 'id');
    IF seq IS NULL THEN
        RAISE EXCEPTION '% has no identity id', tbl;
    END IF;
    EXECUTE format('SELECT coalesce(max(id), 0) FROM %I', tbl) INTO top;
    -- Never move a sequence backwards (ids of deleted rows may still live in snapshots).
    RETURN setval(seq, greatest(top, 1, coalesce(
        (SELECT last_value FROM pg_sequences WHERE format('%I.%I', schemaname, sequencename) = seq), 0)));
END $$;
REVOKE ALL ON FUNCTION sync_identity_sequence(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sync_identity_sequence(text) TO ${appRole};
