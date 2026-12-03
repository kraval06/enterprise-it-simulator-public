#!/usr/bin/env bash
# Makes a registered platform account a Platform Administrator (the first one, or another one, from the server).
#   deploy/grant-admin.sh you@example.com
# The account must exist (register it in the browser first). Recorded in the platform audit log.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
email="${1:?usage: deploy/grant-admin.sh <email of a registered account>}"
dc run --rm --no-deps -T --entrypoint java backend org.springframework.boot.loader.launch.JarLauncher \
  --spring.main.web-application-type=none --mrta.heartbeat.enabled=false \
  --mrta.tool=grant-platform-admin "--mrta.admin.email=$email"
