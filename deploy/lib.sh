# Shared by the deploy/*.sh scripts. They work on the production stack by default; for the local development stack
# set MRTA_COMPOSE_FILE=docker-compose.yml (no env file needed: it has development defaults).
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
compose_file="$root/${MRTA_COMPOSE_FILE:-deploy/compose.prod.yml}"
env_args=()
if [[ -z "${MRTA_COMPOSE_FILE:-}" || -n "${MRTA_ENV_FILE:-}" ]]; then
  env_file="${MRTA_ENV_FILE:-$root/deploy/.env}"
  [[ -f "$env_file" ]] || { echo "missing $env_file (copy deploy/env.example)" >&2; exit 1; }
  env_args=(--env-file "$env_file")
fi
dc() { docker compose -f "$compose_file" ${env_args[@]+"${env_args[@]}"} "$@"; }
