#!/usr/bin/env bash
# Sends one test message through the SMTP relay configured in deploy/.env (docs/EMAIL.md).
# Exit code 0 only if the relay accepted it. Changes nothing in the database.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
to="${1:?usage: deploy/mail-test.sh <recipient address>}"
dc run --rm --no-deps -T --entrypoint java backend org.springframework.boot.loader.launch.JarLauncher \
  --spring.main.web-application-type=none --mrta.heartbeat.enabled=false --mrta.retention.scheduler-enabled=false \
  --mrta.tool=mail-test "--mrta.mail.test-to=$to"
