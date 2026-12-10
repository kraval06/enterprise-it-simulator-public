# Local development Postgres (docker-compose.yml): the stock image plus the role setup, copied in at build time rather
# than bind-mounted, so it works wherever the repository is (a bind mount silently becomes an empty directory when the
# Docker VM can't see the folder, e.g. Colima outside the home directory, and the roles are then never created).
FROM postgres:17-alpine
COPY init-roles.sql /docker-entrypoint-initdb.d/init-roles.sql
