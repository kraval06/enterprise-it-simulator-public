#!/usr/bin/env bash
# Online backup: the whole database (pg_dump, custom format) and the snapshot files, with SHA-256 sums.
#   deploy/backup.sh [output-dir]        default: deploy/backups/<UTC timestamp>/
# Keep copies off the server (e.g. OCI Object Storage). Backups contain every trainee's data: protect them.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
umask 077
out="${1:-$root/deploy/backups/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$out"
dc exec -T postgres pg_dump -U postgres -d mrta -Fc --no-password > "$out/mrta.dump"
dc exec -T backend tar czf - -C /data/snapshots . > "$out/snapshots.tar.gz"
dc exec -T postgres psql -U postgres -d mrta -Atc "select max(version) from flyway_schema_history where success" > "$out/schema-version"
# Where snapshot archives live. With an S3-compatible store they are in the bucket, not in this backup: keep object
# versioning on in the bucket so archives deleted after this backup can still be recovered (docs/DEPLOYMENT.md).
store="$(dc exec -T backend sh -c 'echo "${MRTA_SNAPSHOT_STORE:-local}"' | tr -d '\r')"
echo "$store" > "$out/snapshot-store"
(cd "$out" && shasum -a 256 mrta.dump snapshots.tar.gz schema-version snapshot-store > SHA256SUMS)
echo "backup written to $out ($(du -sh "$out" | cut -f1))"
[[ "$store" == "s3" ]] && echo "note: snapshot archives are in the S3 bucket (not in this backup); keep bucket versioning on" >&2
exit 0
