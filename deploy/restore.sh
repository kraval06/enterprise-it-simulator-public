#!/usr/bin/env bash
# Restores a deploy/backup.sh backup, REPLACING the current database and snapshot files.
#   deploy/restore.sh <backup-dir> --yes
# Checks the SHA-256 sums first; stops the frontend and backend while it runs, then starts them again.
# Restore into the same application version that made the backup (schema-version must match the image's migrations).
set -euo pipefail
source "$(dirname "$0")/lib.sh"
dir="${1:?usage: deploy/restore.sh <backup-dir> --yes}"
[[ "${2:-}" == "--yes" ]] || { echo "This replaces ALL current data with the backup in $dir. Re-run with --yes to proceed." >&2; exit 2; }
(cd "$dir" && shasum -a 256 -c SHA256SUMS)
dc stop frontend backend
dc exec -T postgres pg_restore -U postgres -d mrta --clean --if-exists --single-transaction --exit-on-error --no-password < "$dir/mrta.dump"
dc run --rm --no-deps -T --entrypoint sh backend -c 'find /data/snapshots -mindepth 1 -delete && tar xzf - -C /data/snapshots' < "$dir/snapshots.tar.gz"
dc start backend frontend
echo "restored from $dir"
if [[ "$(cat "$dir/snapshot-store" 2>/dev/null || echo local)" == "s3" ]]; then
  echo "note: this backup's snapshot archives live in the S3 bucket; a snapshot whose object was deleted after the backup" >&2
  echo "      can't be restored unless the bucket keeps old versions" >&2
fi
