#!/usr/bin/env bash
# Runs a backend command-line tool (no web server) against the Postgres configured by the
# MRTA_DB_* variables (default: docker compose Postgres on 127.0.0.1:5433).
#   scripts/migration/run-tool.sh install-baseline --mrta.import.source=backend/target/legacy-baseline.db
#   scripts/migration/run-tool.sh import-developer --mrta.import.source=/path/copy.db --mrta.import.owner-email=you@example.com
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
tool="$1"; shift
jar=$(ls "$root"/backend/target/simulator-backend-*.jar 2>/dev/null | grep -v plain | head -1 || true)
if [[ -z "$jar" ]]; then (cd "$root" && scripts/backend.sh -q -DskipTests package); jar=$(ls "$root"/backend/target/simulator-backend-*.jar | head -1); fi
args=()
for a in "$@"; do
  # Resolve relative source paths against the repository root.
  if [[ "$a" == --mrta.import.source=* && "${a#*=}" != /* ]]; then a="--mrta.import.source=$root/${a#*=}"; fi
  args+=("$a")
done
# Tools never run the simulation's background jobs: they would change the environments being imported or checked.
exec java -jar "$jar" --spring.main.web-application-type=none --mrta.heartbeat.enabled=false --mrta.tool="$tool" ${args[@]+"${args[@]}"}
