#!/usr/bin/env bash
# Accounts that existed before the inactivity policy (docs/ACCOUNTS-AND-RETENTION.md §4) are not subject to it until
# reviewed. Without arguments: lists them (id, role, created, last sign-in, environments, protected) and changes
# nothing. With --apply: initializes the unprotected ones, each with the full inactivity period from now.
# Platform Administrators and owners of developer/template environments are never initialized.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
apply=false
[[ "${1:-}" == "--apply" ]] && apply=true
dc run --rm --no-deps -T --entrypoint java backend org.springframework.boot.loader.launch.JarLauncher \
  --spring.main.web-application-type=none --mrta.heartbeat.enabled=false \
  --mrta.tool=retention-review "--mrta.retention.apply=$apply"
