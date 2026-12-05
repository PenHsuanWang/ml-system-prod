#!/bin/sh
# Fresh volume init and explicit re-enrollment use the same approved local roles.
(
set -eu
export PGUSER="${POSTGRES_USER:?}"
export PGDATABASE="${POSTGRES_DB:?}"
export PGPASSWORD="${POSTGRES_PASSWORD:?}"
psql -X -q -v ON_ERROR_STOP=1 -f "${ML_DB_ENROLL_SQL:-/run/ml-db-enrollment/enroll.sql}"
)
