#!/usr/bin/env bash
# Runs the backend test suite from a clean report directory and prints an honest summary:
# fails loudly on compilation errors (no stale reports can be mistaken for a pass).
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
rm -rf "$root/backend/target/surefire-reports"
out=$("$root/scripts/backend.sh" test "$@" 2>&1); status=$?
echo "$out" | grep -E "COMPILATION ERROR|\[ERROR\] .*\.java|<<< (FAILURE|ERROR)|expected:|but was:|Caused by" | head -30
if ls "$root"/backend/target/surefire-reports/*.txt >/dev/null 2>&1; then
  grep -h "Tests run" "$root"/backend/target/surefire-reports/*.txt | awk '{t+=$3; f+=$5; e+=$7; s+=$9} END {printf "tests %d, failures %d, errors %d, skipped %d\n", t, f, e, s}'
fi
echo "$out" | grep -E "BUILD (SUCCESS|FAILURE)" | tail -1
exit $status
