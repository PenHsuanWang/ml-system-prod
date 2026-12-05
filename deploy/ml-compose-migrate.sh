#!/bin/sh
# The local migration service receives only the migration owner's URL.
set -eu
python -m bootstrap.ml_cli migrate
exec python -m bootstrap.ml_compose_grants
