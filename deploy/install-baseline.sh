#!/usr/bin/env bash
# Installs the baseline organization that new training environments are cloned from (a new version each run;
# existing environments are untouched). Needed once on a new database.
#   deploy/install-baseline.sh [baseline.db]
# Without an argument it builds one with scripts/migration/build-baseline.mjs (needs Node and `npm ci` here): a fresh
# deterministic seed, never the developer's prisma/dev.db.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
src="${1:-}"
if [[ -z "$src" ]]; then
  src="$root/backend/target/legacy-baseline.db"
  node "$root/scripts/migration/build-baseline.mjs" "$src"
fi
[[ -s "$src" ]] || { echo "no baseline database at $src" >&2; exit 1; }
# Streamed in over stdin rather than bind-mounted: works whatever the Docker host can see (remote daemons, VMs).
dc run --rm --no-deps -T --entrypoint sh backend -c \
  'cat > /tmp/baseline.db && exec java org.springframework.boot.loader.launch.JarLauncher --spring.main.web-application-type=none --mrta.heartbeat.enabled=false --mrta.tool=install-baseline --mrta.import.source=/tmp/baseline.db' \
  < "$src"
