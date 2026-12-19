# Local serving runtime recovery

Current local Linux runtime contract. This does not extend Kubernetes or qualify multi-host storage.


When [dynamic MLflow authentication](deployment/dynamic-mlflow-authentication.md#runtime-configuration-and-role-ownership)
is configured, local Control keeps its lifetime lock while it materializes and verifies
the exact bundle within the rollout deadline. It releases SQL locks for
the remote download, then checks SQL authority and the deadline again
before spawning. The Serving child receives only the prepared cache
context, verifies the exact digest and exits if the prepared bundle is
missing. A candidate's authentication failure leaves the healthy ACTIVE
route in place. Standalone legacy static startup and native Kubernetes retain their
existing configuration.

## Design before implementation

A PID marker loses ownership evidence when a controller dies before the child
publishes its marker or when the owning PID namespace becomes inaccessible.
A SQL lease can serialize controllers, but its expiry cannot prove a child
has stopped. The inherited flock covers physical lifetime, while the existing
SQL route and deployment rows fence logical authorization.

Each physical runtime has a UUID, its own loopback socket, start timestamp and
process marker. The generation directory holds an immutable spec, stable lock
inode and an enrolment record binding that inode to the spec digest. The
controller locks the inode before committing instance metadata or spawning.
The child inherits the locked open file description through `pass_fds`.
The parent closes only its reference and never calls LOCK_UN on the shared
description. The child marks inherited descriptors non-inheritable across exec.
Only the child writes its atomically published identity. An already-bound
socket is inherited too, so a different listener cannot claim the selected port
between selection and spawn.

An acquired lock proves the prior managed lifetime is gone only when the
enrolment record agrees with the private, stable inode. A launch interruption
before enrolment cannot have spawned; committed enrolment before spawn is
recoverable once the lock is free. Instance/spec publication before spawn
is inert while the allocated socket has no serving handler. After spawn,
including before the child marker, the child retains the lock. Readiness
and materialization therefore cannot give another controller launch authority.
Later crashes release the lock through the kernel, with no finally dependency.

SQL route serialization and current deployment validation cover the short
metadata publication and spawn window. PostgreSQL locks the route before a
NOWAIT deployment row lookup to avoid blocking behind a mutation which already
holds the deployment row. SQLite uses its existing immediate transaction.
Driver errors return the existing safe database failure. No transaction spans
model loading or an HTTP probe. Retiring deployments cannot become launch
eligible after the authoritative transition. Retirement validates the
assignment before signaling and releases capacity only after lock acquisition
proves the child is gone. pidfd targeting additionally requires the same
PID namespace, boot, start time and inherited lock evidence. Unknown owners
are blocked without signaling.

Legacy files do not grant flock authority. A valid old no-child launch failure
record can permit enrolment. Ambiguous old intent/process records are preserved
for operator qualification. A healthy legacy instance can continue subject to
existing full readiness/identity and local endpoint checks. A cross-container
legacy marker cannot prove termination.

The supported topology is one Linux kernel, a private execution root on a
local filesystem with Linux flock and same-inode semantics, and a shared
network namespace for Control/Gateway. Namespace and lifetime descriptors
avoid inferring death from hostname, failed probes or invisible PIDs.
Distributed filesystems and multi-host active Control are outside this design.

## Runtime metadata and supported behavior

| File | Writer and lifetime | Use |
| --- | --- | --- |
| `deployment.json` | Control creates it once with the exact SQL spec bytes | Immutable artifact, approval, model, generation and qualification contract. An existing file must match SQL. |
| `lifetime.lock` | Control creates a private regular file, acquires exclusive flock, and transfers the open description to the child across exec | The inode stays in place for the logical deployment. The kernel releases the lock when the final owner closes it. |
| `launch.json` | Control atomically enrolls the spec digest and lock inode before spawn | Durable proof that future managed children use this inode. Its creation timestamp bounds pre-activation retries. |
| `instance.json` | Control atomically publishes each new runtime ID, bound loopback address, startup time, spec digest, boot and network namespace | Gateway and readiness verify the full immutable identity and the private response header. The file alone grants no readiness. |
| `process.json` | The child atomically publishes its own identity after verifying the inherited lock | Boot, start ticks, PID namespace, runtime ID and locked descriptor select the physical owner for retirement. |
| `home/` | Control creates or reuses a private directory for this logical deployment | The credential environment and qualified model loading boundary remain the same. |
| `serving-<runtime_id>.log` | Control opens an exclusive private log for each new child | Keep up to five managed logs per deployment. The legacy `serving.log` is retained separately. |

Control bounds metadata reads and opens regular, same-UID files without following
symlinks. Mutable metadata is written to a fresh private file and atomically
renamed. A managed runtime ID accompanies both private Serving readiness and
prediction replies. Gateway validates the local instance again with its existing
final SQL route check, and returns the existing unavailable response during
interruption or a mismatched instance. Clients continue to use the existing public
request and response schemas.

The concurrent Control and child processes must run under the expected Linux UID
and share a trusted execution store with stable cross-container flock and inode
semantics. Retirement additionally requires Linux pidfd and same-namespace
`/proc` inspection for a live owner. A foreign live owner retains its lock and
reserves capacity. Control can recover once that owner actually exits and the
lock becomes available on the enrolled inode. If an ACTIVE deployment's
enrolment evidence is absent, an empty directory alone cannot authorize launch.
A changed storage mount or replaced lock inode therefore needs operator
qualification. Active-active multi-host Control and network filesystem locking
semantics remain outside the qualified topology.

| Interruption point | Durable evidence | Next observation |
| --- | --- | --- |
| Before enrolment | No launch authorization has been published | A fresh candidate can proceed with current SQL authority. A previously ACTIVE assignment with absent ownership evidence stays blocked. |
| After enrolment, before the spec | Enrolled lock inode and SQL digest | With the lock free and SQL eligible, finish writing the exact spec and proceed. |
| After spec or instance publication, before spawn | Enrolment and possibly a staged address | A later process with the lock and SQL authority can publish a new instance. Health needs the actual child identity header. |
| After spawn, before child marker | Live child inherits the locked description | A contender cannot launch. Retirement waits for a verifiable owner or for the lock to become free. |
| During model materialization | Child ownership marker and lock | Wait for readiness and unchanged SQL assignment. Artifact, image or code verification failures keep Serving unavailable. |
| After verified readiness | Immutable identity and matching physical runtime ID | Continue using the live owner. After confirmed exit, recover only under current SQL authority. |

A managed local attempt uses its own readiness timestamp and a two-second
loopback probe with proxies and redirects disabled for that call. Control polls
at one second when its cycle is making progress. A failed instance imposes at
most five seconds between managed spawn attempts. The default startup observation
window is 60 seconds. A pre-activation candidate also preserves its original
60-second rollout deadline across interrupted launches. An ACTIVE child that
holds the lock stays owned even after a readiness timeout. A timeout cannot
authorize its replacement. Provisioning time and slow external
dependencies can extend operational downtime. External dependency initialization and synchronous Control cycle limits require separate qualification.

## Operator procedure

1. Confirm the intended Compose project, approved source/image and execution
   storage. Capture the SQL deployment ID, generation, expected spec and
   manifest digests, current route revision, and the existing instance and
   Control logs. Keep tokens and storage addresses out of incident records.
2. Recreate the two services during an approved maintenance window using the
   existing Compose arguments and preserving PostgreSQL, model artifacts and
   the execution store. Gateway must join the new Control network namespace.
   Follow the documented commands, then verify an authenticated prediction
   and compare its provenance and the SQL route revision.
   [Day-one deployment runbook](deployment/day1-deployment-runbook.md#重建-control-與-gateway)
3. For `RUNTIME_OWNER_UNKNOWN`, validate that the intended private persistent
   store is mounted. Preserve its directory and lock inode. For
   `LEGACY_OWNER_UNKNOWN`, preserve the original files and locate the
   authoritative host/container that ran the previous child. A trusted
   legacy launch failure that explicitly recorded no child creation can
   enroll automatically. An ambiguous old PID or an unreachable address
   cannot authorize enrollment.
4. If a legacy owner remains ambiguous, schedule an offline single-deployment
   qualification. Stop all controllers capable of writing the store. Verify
   termination of the original runtime using its owning container or host
   service manager and attest exclusive control of the store. Archive a copy
   of the original generation directory and verify the immutable SQL spec
   against the persisted copy. Under the release maintainer's review, enroll
   only that deployment on the stable private lock inode from the Control
   mount, using the launch record contract above. Preserve the old launch
   record as `legacy-launch.json`, preserve the immutable spec and keep the
   existing inode when present. The new flock only applies after verified
   offline enrollment. Neither a changed hostname, a missing PID nor an
   initially available lock establishes that the legacy process exited.
5. For an `ACTIVE` deployment, verify its authorized route and bring up
   Control before Gateway. Control restores the same generation and approval.
   For `RETIRING` or `FAILED`, first verify SQL no longer assigns the old
   deployment to the endpoint. Resume normal Control reconciliation on the
   enrolled inode. Control confirms an unowned lock and releases the
   reservation through the SQL retirement guard. A `RETIRING` deployment
   transitions to `RETIRED`, and a `FAILED` deployment retains its failure
   state. Use the normal reconciliation path for release.
6. If the previous host or namespace cannot be accounted for, retain the
   reservation and escalate. Usual managed recoveries reuse the existing
   enrollment without manual intervention.

## Activation and regression gates

The original enrollment deadline is checked before returning from a busy lock and before and after readiness probing. Local Control passes the same deadline to SQL activation; uncommitted route/deployment updates roll back if expired. Never activate a late candidate, spawn a third child, or release capacity before physical exit is proven. An already ACTIVE generation can recover after its historical rollout deadline under unchanged route authority.

Run `tests/ml/test_serving_runtime.py` and the required PostgreSQL/TCP lane (`ML_REQUIRE_SERVING_RECOVERY=1`) in the [ML workflow](../.github/workflows/ml-ci.yml). The isolated [Compose recovery procedure](../scripts/fixtures/serving-recovery/README.md) uses separate SQL session readers and tests real child termination and Control/Gateway recreation while keeping SQL and execution storage. Verify authenticated 200 → 503 → 200, unchanged authoritative identity and rollback/retirement. Synthetic results qualify the disposable fixture environment.

The isolated Compose setup and cleanup procedure is documented with its [fixture](../scripts/fixtures/serving-recovery/README.md).
