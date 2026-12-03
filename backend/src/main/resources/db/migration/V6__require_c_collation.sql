-- V6: the database must use the C collation (byte-order text comparison and sorting), the
-- same as the legacy SQLite BINARY collation, so ported ORDER BY / uniqueness / range
-- comparisons on text give exactly the legacy results. Locale-aware collations would
-- silently reorder lists (case, accents, punctuation). Create the database with
-- `initdb --locale=C --encoding=UTF8` (docker: POSTGRES_INITDB_ARGS), see DEPLOYMENT.md.
DO $$
BEGIN
    IF (SELECT datcollate FROM pg_database WHERE datname = current_database()) NOT IN ('C', 'POSIX') THEN
        RAISE EXCEPTION 'Database % uses collation %, the simulator requires C (initdb --locale=C)',
            current_database(), (SELECT datcollate FROM pg_database WHERE datname = current_database());
    END IF;
    IF pg_encoding_to_char((SELECT encoding FROM pg_database WHERE datname = current_database())) <> 'UTF8' THEN
        RAISE EXCEPTION 'Database % must be UTF8', current_database();
    END IF;
END $$;
