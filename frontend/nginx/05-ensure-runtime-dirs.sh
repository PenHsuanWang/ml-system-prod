#!/bin/sh
# Runs before nginx-unprivileged's 20-envsubst-on-templates.sh.
# Creates writable runtime directories inside the ephemeral /tmp tmpfs mount
# and validates configured upstream authorities fail-closed.
set -eu

output_dir="${NGINX_ENVSUBST_OUTPUT_DIR:-/tmp/nginx-conf.d}"
mkdir -p \
  "$output_dir" \
  /tmp/client_temp \
  /tmp/proxy_temp \
  /tmp/fastcgi_temp \
  /tmp/uwsgi_temp \
  /tmp/scgi_temp

validate_upstream() {
  name="$1"
  value="$2"
  case "$value" in
    ""|*" "*|*"/"*|*"@"*|*"?"*|*"#"*|*";"*)
      echo "ERROR: $name must be a valid host:port authority (got invalid value)" >&2
      exit 1
      ;;
  esac
  if ! printf '%s' "$value" | grep -Eq '^[A-Za-z0-9._-]+:[0-9]{1,5}$'; then
    echo "ERROR: $name must match host:port (e.g. management:8000)" >&2
    exit 1
  fi
}

validate_upstream "ML_MANAGEMENT_UPSTREAM" "${ML_MANAGEMENT_UPSTREAM:-}"
validate_upstream "ML_PREDICTION_UPSTREAM" "${ML_PREDICTION_UPSTREAM:-}"
