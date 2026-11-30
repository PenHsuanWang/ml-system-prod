# Reproduce local Serving recovery in Compose

This test mounts the checkout read-only into Linux Control and Gateway
containers. It trains and approves a synthetic CPU model, interrupts the
verified Serving child, recreates both containers, then rolls back through
the deployment service and confirms release of the original generation's
capacity. Keep this harness on a disposable Docker daemon or test network.
The complete release-image Compose backend acceptance uses a separate
workflow.

## Prerequisites

Use a non-root Linux shell with Docker Compose v2 and the repository's
Python 3.12 training and developer dependencies. Build a local image with the
runtime dependencies or use an equivalent prebuilt development image.

```sh
docker build -f Dockerfile.ml --target ebm -t ml-serving-recovery-dev:local .
export PRB_COMPOSE_IMAGE=ml-serving-recovery-dev:local
```

Set up disposable PostgreSQL 17 and MongoDB 7 on a dedicated bridge. The
fixture connections use loopback ports from the host and the `pg` and `id`
aliases inside the bridge. The following example uses an ephemeral password
and Docker-selected ports.

```sh
set -eu
suffix=$(python -c 'import uuid; print(uuid.uuid4().hex[:12])')
export PRB_COMPOSE_NETWORK="serving-fixture-$suffix"
pg="serving-pg-$suffix"
mongo="serving-mongo-$suffix"
export POSTGRES_PASSWORD=$(python -c 'import secrets; print(secrets.token_hex(24))')
docker network create --label purpose=serving-recovery-fixture "$PRB_COMPOSE_NETWORK"
docker run --rm -d --name "$pg" --network "$PRB_COMPOSE_NETWORK" --network-alias pg \
  -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_USER=fixture -e POSTGRES_DB=fixture -e POSTGRES_PASSWORD postgres:17
docker run --rm -d --name "$mongo" --network "$PRB_COMPOSE_NETWORK" --network-alias id \
  -p 127.0.0.1::27017 --tmpfs /data/db --tmpfs /data/configdb mongo:7

for attempt in $(seq 1 30); do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U fixture -d fixture >/dev/null &&
    docker exec "$mongo" mongosh --quiet --eval 'db.runCommand({ping:1}).ok' >/dev/null; then
    break
  fi
  sleep 1
done
pg_address=$(docker port "$pg" 5432/tcp)
mongo_address=$(docker port "$mongo" 27017/tcp)
export ML_TEST_DATABASE_URL="postgresql+psycopg://fixture:$POSTGRES_PASSWORD@$pg_address/fixture"
export ML_TEST_SERVING_MONGO_URI="mongodb://$mongo_address"
export PRB_COMPOSE_OUTPUT=$(mktemp -d /tmp/serving-recovery.XXXXXX)
unset POSTGRES_PASSWORD

python -m scripts.qualify_serving_compose
```

The script requires a fresh output path without a prior `var` tree. It
starts a uniquely named Compose project and generates its own Identity
database, JWT signing key and PostgreSQL schema. It removes the project
and fixture records on exit and writes `qualified.json` on success. The
sample evidence was produced using a development Python environment mounted
read-only in the containers. Sites with an existing development runtime can
use `PRB_COMPOSE_OVERRIDE` for its additional read-only mounts and
`PRB_COMPOSE_PYTHON` for its interpreter path.

After collecting the record, clean up the two disposable database containers
and their bridge.

```sh
docker stop "$pg" "$mongo"
docker network rm "$PRB_COMPOSE_NETWORK"
```

The fixture checks the same postmaster start time and execution lock inode
across recreation. The evidence records the three physical instance
identities, the two sets of container IDs, HTTP statuses, duration and
SQL identity. It excludes credentials, local listener endpoints, request
payloads and raw service logs. [Sanitized result](compose-result.json)

For the release-image procedure, use the existing `backend-stack` job
instructions. [ML workflow](../../../.github/workflows/ml-ci.yml)
