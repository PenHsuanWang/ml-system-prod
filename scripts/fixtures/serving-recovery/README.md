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

Use an approved disposable PostgreSQL 17 instance on a dedicated Compose
network, available through a host loopback port and the `pg` network alias.
Apply the current migration and enroll the existing scoped Identity roles
using the [PostgreSQL cutover guide](../../../docs/deployment/postgresql-identity-cutover.md).
Connect all four test URLs to the same disposable database and use different
logins. Use the bootstrap test login only on this disposable instance. It creates
and removes the fixture's ML schema and removes its own synthetic Identity rows.
The Management writer seeds the account and session. Gateway and Serving use
independently enrolled session-view readers.

```sh
# Supply these through the approved disposable fixture configuration.
# ML_TEST_DATABASE_URL, ML_TEST_WRITER_IDENTITY_DATABASE_URL,
# ML_TEST_GATEWAY_IDENTITY_DATABASE_URL, ML_TEST_SERVING_IDENTITY_DATABASE_URL,
# PRB_COMPOSE_NETWORK (the existing disposable network with the pg alias).
export PRB_COMPOSE_OUTPUT="$(mktemp -d /tmp/serving-recovery.XXXXXX)"

python -m scripts.qualify_serving_compose
```

The script requires a fresh output path without a prior `var` tree. It
starts a uniquely named Compose project and generates its own Identity
account, JWT signing key and PostgreSQL schema. It removes the project
and fixture records on exit and writes `qualified.json` on success. Sites with an existing development runtime can
use `PRB_COMPOSE_OVERRIDE` for its additional read-only mounts and
`PRB_COMPOSE_PYTHON` for its interpreter path.

After collecting the record, use the approved fixture teardown for the
disposable database and network.

The fixture checks the same postmaster start time and execution lock inode
across recreation. The evidence records the three physical instance
identities, the two sets of container IDs, HTTP statuses, duration and
SQL identity. It excludes credentials, local listener endpoints, request
payloads and raw service logs.

For the release-image procedure, use the existing `backend-stack` job
instructions. [ML workflow](../../../.github/workflows/ml-ci.yml)
