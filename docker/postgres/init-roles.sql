-- Runs once, when the Postgres data volume is first created (docker-entrypoint-initdb.d).
-- The superuser created by POSTGRES_USER is only used here. Two roles:
--   mrta_owner: owns the schema; Flyway migrates as this role
--   mrta_app:   what the running backend uses; DML only, subject to row-level security
-- Passwords come from the container environment (see .env.example); dev defaults only.
\set owner_pw `echo "${MRTA_DB_OWNER_PASSWORD:-mrta_owner_dev}"`
\set app_pw `echo "${MRTA_DB_APP_PASSWORD:-mrta_app_dev}"`
CREATE ROLE mrta_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE mrta_app LOGIN PASSWORD :'app_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
ALTER DATABASE :"DBNAME" OWNER TO mrta_owner;
\connect :"DBNAME"
ALTER SCHEMA public OWNER TO mrta_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO mrta_app;
