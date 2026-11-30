# Safe Serving runtime recovery

Development base `c674880bb8d149716ed15324bd62bf9d1d9796f9` is the verified
master merge of PR #27. The historical staging investigation was at `f63a650`.
Branch `fix/serving-runtime-recovery` starts at the current master tip.

| Finding | Source and verified condition | Preserved invariant and proposed fix | Evidence plan |
| --- | --- | --- | --- |
| SERV-01/02 | Local prepare returns on existing spec or exclusive intent | Stable inode flock held by Serving across exec; require enrolment before child creation | Reproduce dead child, interrupted intent and surviving child |
| SERV-03/08 | Local launch recreates home and truncates serving.log | Private reusable home and unique bounded per-runtime logs | File permissions, retained logs |
| SERV-04/07 | Local ready reads stale address and uses implicit proxy settings | Atomic private instance record and reserved loopback socket, bounded direct readiness | Corrupt record, malformed response, hostile proxy fixture |
| SERV-05 | Legacy PID identity omits namespaces; in-memory handles disappear after restart | Inherited lock proves managed termination, pidfd pins a validated same-namespace owner for retirement | Independent processes, PID reuse, foreign PID scope |
| SERV-06 | Controller reads route before irreversible prepare | Short SQL guard serializes launch/publication with route and deployment mutations | Real database overlapping activation and stale recovery |
| Gateway and Kubernetes | Existing immutable identity and final route checks; native owner checks | Match private local runtime identity while preserving existing public payload and native contracts | Existing native suite and authenticated loopback failure/recovery |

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
authorize its replacement. The isolated subprocess test imposes 25 seconds per
awaited operation, and the Compose harness uses 30 seconds to await HTTP
availability after each incident step. Provisioning time and slow external
dependencies can extend operational downtime. PR-C and PR-D track existing
external initialization and synchronous Control cycle limitations.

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
   [Day-one deployment runbook](../deployment/day1-deployment-runbook.md#重建-control-與-gateway)
3. For `RUNTIME_OWNER_UNKNOWN`, validate that the intended private persistent
   store is mounted. Preserve its directory and lock inode. For
   `LEGACY_OWNER_UNKNOWN`, preserve the original files and locate the
   authoritative host/container that ran the previous child. A trusted
   pre-PR-B launch failure that explicitly recorded no child creation can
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

## Code inventory

| File | Reason |
| --- | --- |
| `src/infrastructure/deployment/local_runtime.py` | Private atomic metadata, Linux inode/namespace evidence and internal instance header contract |
| `src/infrastructure/deployment/local_serving.py` | Lifetime ownership, bounded recovery, pidfd retirement, log retention and direct readiness |
| `src/infrastructure/deployment/endpoints.py` | Resolve controller-owned local metadata and validate runtime scope and loopback address |
| `src/infrastructure/persistence/ml_deployments.py` | Short transactional launch, instance verification and retirement guard |
| `src/domain/deployments/identity.py` | Map malformed persisted spec decoding to the existing conflict boundary |
| `bootstrap/ml_serving.py` | Verify child lock inheritance, publish the process marker and expose the internal instance correlation |
| `bootstrap/ml_serving_wiring.py`, `bootstrap/ml_cli.py` | Inject the SQL guard into the local executor at the composition root |
| `bootstrap/ml_gateway.py` | Verify local physical identity with existing SQL fencing and immutable model provenance |
| `src/shared_models/runtime_logging.py` | Preserve the safe runtime identifier in structured diagnostics |
| `tests/ml/test_local_serving_recovery.py` | Subprocess, PostgreSQL lock observation and authenticated HTTP regressions |
| `tests/ml/test_acceptance_failures.py`, `tests/ml/test_runtime_logging.py` | Preserve existing assertions under the real loopback and authority contracts |
| `scripts/check_serving_runtime.py` | Add new Serving code and tests to the existing lint, format and type gates |
| `docs/runtime-observability.md`, `docs/deployment/day1-deployment-runbook.md` | Runtime logs and coordinated service recreation |
| `FILE-MANIFEST.json` | Regenerate tracked identities |

## Verification environments

The implementation and test source verified below is
`eef355a828c7982bba57294abf0f604207e87dfc`. This report and the related
runbook edits are a subsequent documentation commit.

- **Application and integration** used Python 3.12 on Linux x86-64. Tests used
  SQLite or isolated PostgreSQL 17 schemas, disposable RabbitMQ and Redis,
  real local Serving processes, and a MongoDB 7 test database for Identity.
- **Compose recovery** used two real non-root containers sharing the Control
  network namespace, with a private persistent execution mount and
  separate PostgreSQL and MongoDB containers on a dedicated bridge. The
  harness mounted the tested tree and Python runtime read-only and used
  the local model artifact backend. This qualifies that topology's
  process and container recovery. The full release-image Compose stack
  with MLflow and artifact services is a separate run.
- **Kubernetes** qualified manifest rendering, ownership and route
  compatibility regressions. The disposable Minikube profile was absent
  and no cached cluster image was present. The Docker driver was VFS with
  approximately 2.9 GiB free during verification. Native governed
  acceptance remains blocked in this environment. The historical hosted
  failure remains unqualified. The workflow was left intact.
- **Enterprise** dependencies remained outside the qualification scope.
  Neither Databricks nor external MLflow endpoints or credentials were used.
  Production acceptance remains false.

The baseline reproduction used a real disposable child and a SQL ACTIVE route.
It failed on the unmodified baseline as expected (exit 1, one failed) because
a second child never launched after the first died. The first full local run
also encountered two RabbitMQ login failures with the disposable broker's
incorrect default credentials. The corrected regression uses the fixture's
actual test identity. The first Compose attempt used an internal-only bridge
and its host readiness probe timed out. The dedicated non-internal test bridge
with loopback-only publication passed both incident scenarios.

## Acceptance matrix

| AC | Status | Evidence | Limitation |
| --- | --- | --- | --- |
| 01 | PASS | Normal training, approval, rollout, authenticated prediction, rollback and retirement in real subprocess and Compose runs | Synthetic CPU model and local artifacts |
| 02 | PASS | Reconciliation by a new executor reused the healthy child and the unchanged instance metadata | Local Linux and isolated Compose |
| 03 | PASS | Actual child killed; Gateway returned 200, then 503, then 200 for the same SQL deployment | Synthetic input and disposable namespaces |
| 04 | PASS | Compose recreated both containers with the same PostgreSQL and execution store; one physical child after recovery | Development-mounted code/runtime, without full release-image stack |
| 05 | PASS | Independent controller exits after enrolment, before spawn and after spawn; live inherited lock blocks contenders | Remaining publication substeps analyzed above |
| 06 | PASS | Three qualifying independent processes on a fresh execution directory; exactly one spawn and one log | Linux local filesystem only |
| 07 | PASS | Absent enrolment and legacy foreign owner blocked; a live owner with foreign PID namespace retained capacity | Intentionally conservative |
| 08 | PASS | Retirement rejected a test-owned unrelated live PID and delivered no signal to it | Kernel pidfd plus identity proof |
| 09 | PASS | The complete SQL deployment and route compared equal before and after; matching prediction provenance | Prior to the separately authorized rollback |
| 10 | PASS | PostgreSQL reported activation blocked on the guarded route; stale attempts refused before and after resource release | SQLite transaction test also passed |
| 11 | PASS | Changed specification failed digest verification before replacement; existing bundle and runtime qualification regressions passed | Enterprise artifact server not exercised |
| 12 | PASS | Authenticated Gateway returned 503 while unavailable and 200 with matching model version and digests after recovery | No automatic inference retry |
| 13 | PASS | Staged instance orphan, missing marker, corrupt active instance and symlinked home tests failed closed | Intent and inode semantics depend on trusted filesystem |
| 14 | PASS | Verified legacy no-child record enrolled; ambiguous foreign legacy metadata preserved and blocked | Offline operator qualification for ambiguous ownership |
| 15 | PASS | Authenticated real loopback recovery with proxy variables enabled and no bypass list | External HTTP/TLS configuration unchanged |
| 16 | PASS | Ownership, creation and verified readiness use structured events; earlier logs preserved through both Compose replacements | Maximum five managed instance logs plus legacy log |
| 17 | BLOCKED | Native adapter ownership tests and Kubernetes manifest/contract checks passed | Native Kubernetes runtime unqualified; historical governed CI failure remains open |
| 18 | PASS | Architecture, scoped lint/types, credential allowlist and least-privilege Compose regression | No privileged container or extra capabilities |
| 19 | PASS | Subprocesses and Compose restored service within explicit test deadlines | Synthetic dependencies and responsive Control loop only |
| 20 | PASS | Executed local SQLite/PostgreSQL and static gates, tracked here by source SHA and environment | Full release-image stack, native Kubernetes and enterprise qualification reported separately |

## Failure scenarios

| Scenario | Expected | Observed | Status |
| --- | --- | --- | --- |
| R01 | Reuse healthy child | Instance address/identity and SQL route unchanged on repeat and after executor restart | PASS |
| R02 | Restore after real child exit | New child returned authenticated HTTP 200 | PASS |
| R03 | Surviving child retains ownership after parent exit | Detached test child held inherited lock without a process marker | PASS |
| R04 | Recreate Control and Gateway and recover | Both actual container IDs and the network namespace changed, SQL authority retained | PASS |
| R05 | Recover pre-spawn interruption | Enrolment survives abrupt exit before spec; later guarded launch takes free lock | PASS |
| R06 | Prevent duplicate after spawn without marker | Three independent contenders could not launch while detached child held the lock | PASS |
| R07 | Authorize one competing process | Exactly one launch and distinct log on fresh lock | PASS |
| R08 | Avoid signaling reused PID | Unrelated disposable PID remained live while old capacity stayed allocated | PASS |
| R09 | Deny ambiguous namespace | Foreign PID namespace was refused; empty ACTIVE store also blocked | PASS |
| R10 | Reject malformed instance metadata | Existing HTTP 503 without malformed content | PASS |
| R11 | Reject superseded ACTIVE deployment | Current route/deployment guard raised a conflict | PASS |
| R12 | Fence activation/retirement overlap | PostgreSQL lock wait observed; old owner retired only after physical confirmation | PASS |
| R13 | Deny a changed immutable spec | Corrupt spec could not start a replacement | PASS |
| R14 | Do not replace a possibly live runtime after startup timeout | Timeout is not stop evidence; real lifetime lock kept a child exclusive | PASS |
| R15 | Use direct trusted loopback despite proxy env | Actual readiness and prediction with proxy variables set succeeded | PASS |
| R16 | Fail closed during interruption | HTTP 503 | PASS |
| R17 | Resume authorized inference | HTTP 200 with identical provenance | PASS |
| R18 | Release only after verified stop | Different executor retired the recovered child and SQL released capacity | PASS |
| R19 | Fail closed for ambiguous legacy owner | Files preserved and bounded operator procedure documented | PASS |
| R20 | Preserve native Kubernetes behavior | Adapter and manifest regression passed | BLOCKED for live Kubernetes |

## Runtime evidence

On the final code/test source, Compose retained deployment
`bf29da86-0b30-4a84-8385-d75e0085d1ff` at generation **1**, route revision
**1**, with identical tenant, endpoint, binding, approval, model version,
spec digest, manifest digest and Gateway provenance through both recovery
events. The original runtime `2d6cea1f7da84b788fd00374f53a41a8` (PID 8)
was killed. Runtime `fe09f0de10ec4d49b15ad294f1a2b8c4` (PID 21) served
next. Recreating Control and Gateway installed runtime
`a7e0007bb06b4e579554fa4ed88c656c` (PID 8 in the new namespace). Predictions
were **200 → 503 → 200 → 200**. Process crash to first success took **5.02 s**.
Service recreation to first success took **5.36 s**. The new namespace
contained one authorized Serving process; three runtime logs were retained.
After a separate authorized rollback, the old runtime retired and released
its capacity.

The per-process evidence records individual timestamps for failure detection,
recovery start, replacement creation, verified readiness and first successful
prediction. The local Compose procedure and sanitized evidence are under
`/workspace/pr-b-evidence/compose/`. The subprocess runs recorded SQL and
runtime identity and duration in `runtime-sqlite.json` and
`runtime-postgres.json` in that evidence directory.

## Security and follow-up

Route and model authority remain in SQL. Lifetime enrollment gives physical
ownership only. Files do not approve models, choose logical routes or release
capacity. A verified lock and current SQL eligibility are required for an
irreversible local launch. Retirement checks the current SQL assignment,
verifies the live owner's inherited lock and PID identity before signaling,
and proves subsequent exit through the same lock. An unobservable owner
retains its reservation. The Gateway keeps its authentication and final SQL
route check and never exposes the private runtime header.

These changes preserve existing credentials, public schemas and deployment
generation. They add no service, migration, privilege or Kubernetes workflow
change. Full Kubernetes and the release-image Compose stack remain follow-up
qualification. MLflow dependency behavior is PR-C. Existing synchronous Control
liveness and Training handoff are PR-D. Configuration, tracking and canonical
transformation changes remain PR-E through PR-G.

**Readiness** `READY_FOR_REVIEW_WITH_ENVIRONMENT_QUALIFICATION_PENDING`.

## Commands and results

The checkout was `/workspace/ml-observability`, with
`/workspace/ml-system-prod/.venv/bin/python` as the Python executable. The
disposable fixture environment set the relevant `ML_TEST_*` variables in the
test process. No credentials are included in this report. The exact pytest
arguments, source and exit statuses are in `*.status.json`; console and JUnit
files are preserved under `/workspace/pr-b-evidence`.

| Suite | Exit | Passed | Failed | Skipped | Evidence |
| --- | --- | --- | --- | --- | --- |
| Baseline reproduction on `c674880` plus regression only | 1 | 0 | 1 | 0 | `before.log`, expected failure to launch a replacement |
| SQLite full | 0 | 1,618 | 0 | 3 | `full-sqlite.log`, `full-sqlite.xml` |
| PostgreSQL full | 0 | 1,618 | 0 | 3 | `full-postgres.log`, `full-postgres.xml` |
| PostgreSQL focused | 0 | 112 | 0 | 0 | `focus-postgres.log`, `focus-postgres.xml` |
| Kubernetes Foundation regressions | 0 | 81 | 0 | 0 | `k8s/regression.log`, `k8s/static.xml` |
| Scoped architecture, lint and typing gates | 0 | N/A | 0 | N/A | `gates.json`, `gates.log` |
| Reference init Compose profile rendering | 0 | 6 profiles | 0 | 0 | `init-compose.log` |
| EBM CPU smoke and independent bundle verification | 0 | N/A | 0 | N/A | `ebm-smoke.log`, `ebm-verify.log` |
| Disposable Compose recovery | 0 | 2 incident scenarios | 0 | 0 | `compose/qualification.log`, `compose/qualified.json` |
| Native Minikube profile probe | 85 | N/A | N/A | N/A | `k8s/profile-status.log`, profile absent |
| Hosted actions for this branch | NOT RUN locally | N/A | N/A | N/A | No hosted acceptance asserted |

Both full suites skipped the complete live backend stack fixture, the external
Databricks fixture and the suite requiring isolated Management and Prediction
stack URLs. The two full suites overlap; their counts are per environment.
The Compose harness directly exercised real Control, Gateway, Serving, PostgreSQL
and MongoDB, independently of those skips.

```sh
# Baseline reproduction on the unmodified implementation with the regression added
python -m pytest tests/ml/test_local_serving_recovery.py -q -p no:cacheprovider --basetemp=/tmp/pr-b-before

# Full SQLite and PostgreSQL, with the corresponding isolated database configuration
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-b-final-full-sqlite --junitxml=/workspace/pr-b-evidence/full-sqlite.xml
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-b-final-full-postgres --junitxml=/workspace/pr-b-evidence/full-postgres.xml

# Focused PostgreSQL
python -m pytest tests/ml/test_local_serving_recovery.py tests/ml/test_acceptance_failures.py tests/ml/test_serving_runtime.py tests/ml/test_runtime_logging.py tests/ml/test_model_governance.py -q -p no:cacheprovider --basetemp=/tmp/pr-b-final-focus-postgres --junitxml=/workspace/pr-b-evidence/focus-postgres.xml

python scripts/check_boundaries.py
python -m pyflakes bootstrap src tests/ml
python -m mypy --follow-imports=skip src/domain/ml.py src/domain/training src/domain/deployments src/domain/model_registry src/domain/prediction src/domain/datasets src/application/training src/application/deployments src/application/model_registry src/application/prediction src/application/datasets src/application/ml_services.py
python scripts/check_ingestion.py
python scripts/check_deployment.py
python scripts/check_serving_runtime.py
python scripts/check_k8s_acceptance.py
python scripts/check_training_runtime.py
python scripts/check_ebm_typing.py
python scripts/check_init.py
python -m scripts.verify_init_compose

python -m pytest tests/ml/k8s/test_foundation.py tests/ml/k8s/test_storage_configuration.py tests/ml/k8s/test_acceptance.py tests/ml/test_deployment_entrypoint.py --noconftest -q -p no:cacheprovider --basetemp=/tmp/pr-b-k8s-static --junitxml=/workspace/pr-b-evidence/k8s/static.xml
python scripts/check_k8s.py
kubectl kustomize deploy/k8s/overlays/minikube-serving
kubectl kustomize deploy/k8s/overlays/minikube-training
kubectl kustomize deploy/k8s/overlays/minikube-acceptance
minikube -p pr-b-serving-k8s status -o json

python -m bootstrap.ebm_cli smoke --output /workspace/pr-b-evidence/ebm-smoke
# Independent subprocess uses the bundle path and digest from the synthetic smoke result.
python -m bootstrap.ebm_cli verify --bundle "$fixture_bundle" --manifest-digest "$fixture_manifest_digest"
python /workspace/pr-b-evidence/compose/qualify.py

python scripts/check_docs.py
python scripts/update_manifest.py --check
git diff --check origin/master
```

## Final review closure

The remote branch was verified at `cae1c67e125372e630821834bb4d1c9bc81365b9`
and remote master at `c674880bb8d149716ed15324bd62bf9d1d9796f9` before
implementation. The tested closure revision is
`f243517c6668590c92c967aa9ecf242f58812141`.

| Finding | Source and result |
| --- | --- |
| Original rollout deadline | `LocalServingExecutor.prepare()` checks the original enrollment time before returning for a busy lock. `ready()` checks it before and after the probe. Local Control supplies the same deadline to SQL activation, which rolls back uncommitted route and deployment changes if the deadline has elapsed. |
| Runtime and capacity safety | A real inherited lock stays owned by a late replacement child. Tests cover expiration before the probe, during the probe, and while the SQL transaction holds uncommitted updates. No late route activates, no third child spawns, and the reservation remains until the child exits and the lock becomes free. The authenticated TCP test recovers an ACTIVE generation after its historical rollout deadline. |
| CI coverage | The existing PostgreSQL contracts lane provisions disposable MongoDB 7 and sets `ML_REQUIRE_SERVING_RECOVERY=1`. The real TCP test succeeds with the fixture and fails when the required URI is absent. The SQLite CI lane retains its optional fixture behavior. Hosted job execution could not be verified through the GitHub API from this environment. |
| Legacy compatibility | Offline stop qualification remains required for ambiguous owners. The operator procedure covers ACTIVE recovery, RETIRING completion and FAILED reservation release. SQL tests verify that the terminal states retain capacity before qualification and release after verified enrollment. |
| Reproducible Compose qualification | The checked-in harness reproduced HTTP 200 → 503 → 200 after actual child termination, with first success at 4.81 s. After recreating Control and Gateway, first success took 5.30 s. Container and runtime identities changed, the PostgreSQL postmaster and execution lock inode matched, and one Serving child remained. SQL deployment and route identity stayed equal. Authorized rollback retired the recovered instance and released its capacity. [Procedure and result](../evidence/serving-runtime-recovery/README.md) |

The original two regression cases reproduced late activation at the reviewed
revision with exit 1, zero passes and two failures. The final tests add
coverage for expiration inside the SQL transaction. A required-mode test with
the Mongo URI unset exited 1 with one failure and zero skips, as intended.

### Qualification boundaries

- The Compose harness used development source and Python dependencies mounted
  read-only, synthetic PostgreSQL and MongoDB, and actual container recreation.
  The complete release-image Backend Stack job was **NOT RUN** locally. The
  VFS Docker host had approximately 2.5 GiB free, below the footprint of its
  required runtime and database images.
- Hosted PostgreSQL contracts and Backend Stack execution remain **BLOCKED for
  verification**. The managed network rejected `api.github.com` with HTTP
  403 and the supplied GitHub CLI token failed authentication. The local
  required-mode PostgreSQL test executed and passed.
- Native Kubernetes and enterprise qualification remain separate. The
  Kubernetes workflows are unchanged. Production acceptance remains false.

### Closure commands

Commands ran from the feature checkout with the repository's Python 3.12
virtual environment. The PostgreSQL and SQLite comparisons used isolated
fixture endpoints and required the real Serving recovery test in both local
runs. Raw logs, status JSON and JUnit XML are under
`/workspace/pr-b-closure-evidence`.

```sh
# Reviewed source plus the two initial regression cases
python -m pytest tests/ml/test_local_serving_recovery.py -k late_replacement -q -p no:cacheprovider --basetemp=/tmp/pr-b-close-before

# Expected configuration failure on the closure revision
env -u ML_TEST_SERVING_MONGO_URI ML_REQUIRE_SERVING_RECOVERY=1 python -m pytest tests/ml/test_local_serving_recovery.py -k real_serving_and_gateway -q -p no:cacheprovider --basetemp=/tmp/pr-b-missing-mongo

python -m pytest tests/ml/test_local_serving_recovery.py tests/ml/test_acceptance_failures.py tests/ml/test_serving_runtime.py tests/ml/test_runtime_logging.py tests/ml/test_model_governance.py -q -p no:cacheprovider --basetemp=/tmp/pr-b-closure-focus-postgres --junitxml=/workspace/pr-b-closure-evidence/focus-postgres.xml

python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-b-closure-full-sqlite --junitxml=/workspace/pr-b-closure-evidence/full-sqlite.xml
python -m pytest tests/ml tests/test_boundaries.py tests/test_observability.py -q -p no:cacheprovider --basetemp=/tmp/pr-b-closure-full-postgres --junitxml=/workspace/pr-b-closure-evidence/full-postgres.xml

python -m scripts.qualify_serving_compose
python -m scripts.verify_init_compose
python scripts/check_boundaries.py
python -m pyflakes bootstrap src tests/ml
python -m ruff check scripts/qualify_serving_compose.py tests/ml/test_local_serving_recovery.py
python scripts/check_serving_runtime.py
python scripts/check_docs.py
python scripts/update_manifest.py --check
git diff --check cae1c67
```

| Closure check | Exit | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- |
| SQLite full (`full-sqlite.xml`) | 0 | 1,623 | 0 | 3 |
| PostgreSQL full (`full-postgres.xml`) | 0 | 1,623 | 0 | 3 |
| PostgreSQL focused (`focus-postgres.xml`) | 0 | 117 | 0 | 0 |
| Kubernetes Foundation fixtures (`k8s-static.xml`) | 0 | 81 | 0 | 0 |
| Architecture, serving runtime, Ruff, typing, documentation and manifest | 0 | N/A | 0 | N/A |
| Init Compose rendering | 0 | 6 profiles | 0 | 0 |
| Compose child failure and container recreation | 0 | 2 scenarios | 0 | 0 |

The three skips in each full suite require the complete live backend stack,
an approved live Databricks fixture, or standalone Management and Prediction
stack URLs. The real authenticated Serving recovery test ran in both suites.

The Kubernetes Foundation command was
`python -m pytest tests/ml/k8s/test_foundation.py tests/ml/k8s/test_storage_configuration.py tests/ml/k8s/test_acceptance.py tests/ml/test_deployment_entrypoint.py --noconftest -q -p no:cacheprovider --basetemp=/tmp/pr-b-closure-k8s --junitxml=/workspace/pr-b-closure-evidence/k8s-static.xml`.
