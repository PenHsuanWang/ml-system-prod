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
