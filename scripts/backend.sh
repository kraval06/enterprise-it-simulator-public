#!/usr/bin/env bash
# Runs the Spring Boot backend's Maven wrapper with Docker wired up for Testcontainers.
# Works with Colima or Docker Desktop: the socket comes from the active docker context.
#
#   scripts/backend.sh test            all backend tests (unit + Testcontainers integration)
#   scripts/backend.sh run             run against docker compose Postgres (127.0.0.1:5433)
#   scripts/backend.sh <maven args>    anything else is passed to ./mvnw
set -euo pipefail
cd "$(dirname "$0")/../backend"

if command -v docker >/dev/null 2>&1; then
  host="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)"
  if [[ -n "$host" ]]; then export DOCKER_HOST="${DOCKER_HOST:-$host}"; fi
  # Inside the Colima/Docker Desktop VM the socket is always here (Ryuk mounts it).
  export TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE="${TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE:-/var/run/docker.sock}"
fi

case "${1:-}" in
  test)
    shift
    # LegacyImportIT imports the real legacy baseline; build it (seconds, throwaway DB) if missing.
    if [[ ! -f target/legacy-baseline.db ]]; then node ../scripts/migration/build-baseline.mjs target/legacy-baseline.db >/dev/null; fi
    exec ./mvnw test "$@" ;;
  run) shift; exec ./mvnw spring-boot:run "$@" ;;
  *) exec ./mvnw "$@" ;;
esac
