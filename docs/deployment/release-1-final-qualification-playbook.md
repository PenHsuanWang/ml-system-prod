# Release 1 final qualification playbook

Use this entry point to qualify an exact Release 1 candidate. Preserve the detailed
runbooks and the evidence they require. Record engineering, actual reference runtime,
production-shaped runtime and enterprise target-site runtime separately.

## 1. Candidate, capacity and approval

Use an owned checkout of the reviewed candidate. Run the commands in this section from
the repository root on the host. Set `CANDIDATE` to the full approved SHA and `FEATURE_REF`
to the reviewed branch or approved existing ref. The following commands establish identity
and collect capacity without starting workloads or printing environment values.

~~~sh
set -euo pipefail
test "$(git rev-parse HEAD)" = "$CANDIDATE"
test -z "$(git status --porcelain)"
umask 077
PRIVATE_EVIDENCE="$(mktemp -d /tmp/ml-release-qualification.XXXXXXXX)"
export PRIVATE_EVIDENCE
git rev-parse HEAD > "$PRIVATE_EVIDENCE/candidate"
df -h . "$(docker info --format '{{.DockerRootDir}}')"
free -h
nproc
docker info --format 'Docker CPUs={{.NCPU}} RAM={{.MemTotal}}'
docker system df
docker ps --format '{{.Names}} {{.Status}}'
~~~

Use an approved WSL or Linux host with the repository Python 3.12 and locked Node tooling.
Use the Docker Engine and Compose plug-in, the named BuildKit context, and the Chromium
prerequisites in the browser guides. For Kubernetes use the checksum-verified tools listed
in the [reference workflow](../../.github/workflows/k8s-acceptance.yml) or the site's approved
toolchain. Check both Docker writable-layer and evidence storage capacity, required memory
and per-role limits, ports and existing project ownership. A remote Docker daemon's data
root and free space must be measured on that daemon's host. Record capacity before each
full run, especially on WSL. Execute heavyweight stages sequentially on a shared host.

Use synthetic approved fixtures for disposable reference work. For Hybrid or Kubernetes
site qualification, confirm the approved data, identities, dependencies, TLS and image
digests before starting. Record explicit ownership of the Compose project or of the
cluster, context, namespace and storage claim UIDs. Databricks live requires separately
approved credentials, warehouse and scope. Leave its workflow input disabled for reference
runs. Never run a site command against an inferred context.

## 2. Engineering and reference workflow gates

On the host at the repository root with the project's developer environment and kubectl on
PATH, execute the current [Kubernetes Foundation](../../.github/workflows/k8s-foundation.yml)
and [ML CI](../../.github/workflows/ml-ci.yml) commands. The following read-only rendering and
source checks must complete successfully.

~~~sh
kubectl kustomize deploy/k8s/overlays/production >/dev/null
python scripts/check_k8s.py
python scripts/check_k8s_acceptance.py
python -m scripts.verify_init_compose
python -m scripts.check_boundaries
python scripts/check_docs.py
python scripts/update_manifest.py --check
~~~

Compose verification reports ten generated configurations, including Hybrid with and without
Catalog. Foundation exercises private initialization, production preparation, exact migration
identity, role separation, storage and admission. Use the [frontend CI workflow](../../.github/workflows/frontend-ci.yml)
for deterministic codegen, type checks, Vitest, both the ordinary Compose export and a
permission-specific Kubernetes export using synthetic input, the named frontend build context,
and read-only Nginx routing and request limits.

Record startup and session authorization from the actual PostgreSQL-backed ML candidate
without MongoDB or `APP_MONGO_URI`. The generic MongoDB integration is a separate optional
compatibility check. For existing PostgreSQL volumes, follow the
[cutover procedure](postgresql-identity-cutover.md#existing-local-application-volume)
and record the volume identity, preserved ML records and scoped login checks alongside
the cold-start evidence.

With authorized GitHub Actions access, use the CLI on the host from the repository root.
Dispatch the five existing workflows for the same candidate. The workflows use separate hosted
runners. Each command starts a CI run and must exit 0. Use the run ID and verify its head SHA,
job summaries, check status, test counts, skipped cases and admitted artifacts before accepting
the evidence. A successful dispatch only confirms scheduling.

~~~sh
test "$(git ls-remote origin "refs/heads/$FEATURE_REF" | cut -f1)" = "$CANDIDATE"
gh workflow run documentation.yml --ref "$FEATURE_REF"
gh workflow run frontend-ci.yml --ref "$FEATURE_REF"
gh workflow run k8s-foundation.yml --ref "$FEATURE_REF"
gh workflow run ml-ci.yml --ref "$FEATURE_REF" -f qualify_databricks=false
gh workflow run k8s-acceptance.yml --ref "$FEATURE_REF"
gh run list --commit "$CANDIDATE" --json databaseId,name,headSha,status,conclusion,url
~~~

Watch each required run with `gh run watch RUN_ID --exit-status` and verify the expected step
results. If a log or artifact cannot be obtained, retain the exact denial and the remaining
metadata. Keep the unavailable measurements and gate separate.

## 3. A–D — Disposable Backend, C1, C2 and C3

### A. Backend rollout and rollback

Use the owned `backend-stack` job from ML CI. It builds the tagged runtime, waits for
actual dependencies and platform readiness, runs the in-image acceptance gate with no required
integration skips, and removes only the owned project. Record the acceptance summary and
sanitized role snapshots for Gateway and Control. Verify actual replacement, retirement,
rollback, generation monotonicity, Gateway catalog readback and prediction, auth revocation,
cross-tenant denial, and a single routed ACTIVE generation. The test
`test_live_backend_train_approve_predict_rollout_rollback_and_revoke` is in the
[Backend Stack suite](../../tests/ml/integration/test_backend_stack.py).

For a focused rerun, confirm the job belongs to the exact reviewed hosted run and re-run
only that job with the supported CI command. This builds a fresh owned stack. Verify that the
candidate SHA is still exact and preserve each attempt separately.

~~~sh
gh run view "$ML_RUN_ID" --json headSha,jobs
gh run rerun "$ML_RUN_ID" --job "$BACKEND_JOB_ID"
gh run watch "$ML_RUN_ID" --exit-status
~~~

If you use a capable disposable local host, follow the [Backend acceptance guide](../docker-validation.md)
and the exact build, startup and cleanup commands in ML CI. Run the same
`python scripts/verify_ml_acceptance.py --require-stack` gate inside its Acceptance
container, with that project's mounted private output directory and env. The local gate
must reach both real endpoints and reject missing services. Never redirect it to a shared or
enterprise stack. Treat the historical disconnect after rollback ACTIVE as a distinct
incident. Preserve the raw traceback privately and collect bounded process identity,
readiness, route readback, restart and OOM evidence before cleanup. A subsequent success
means the incident was not reproduced in that run.

### B–D. C1, C2 and C3

On the host at the repo root, use unused loopback ports and new output paths outside the
checkout. Run each command only after the earlier project has finished and released resources.
Setup-only checks cover configuration. Record these outputs separately from actual readiness,
HTTP, browser actions and prediction.

~~~sh
python scripts/run_frontend_compose_e2e.py \
  --port 18080 --report-json "$PRIVATE_EVIDENCE/c1.json"
python -m scripts.run_ebm_public_api_e2e --check-config \
  --report "$PRIVATE_EVIDENCE/c2-config.json"
python -m scripts.run_ebm_public_api_e2e \
  --report "$PRIVATE_EVIDENCE/c2.json" \
  --management-port 18010 --gateway-port 18011 --mlflow-port 18012
python -m scripts.run_ebm_full_browser_e2e --check-config \
  --report "$PRIVATE_EVIDENCE/c3-config.json"
python -m scripts.run_ebm_full_browser_e2e \
  --report "$PRIVATE_EVIDENCE/c3.json" --port 18080 --mlflow-port 18012
~~~

C1 must attest actual same-origin proxy, identity, capabilities and unauthorized versus
empty states. C2 must traverse the existing public lifecycle, maintaining exact source,
snapshot, dataset, job, model, evaluation, approval, contract, deployment and prediction
identities. C3 traverses the actual browser path under the existing full-lifecycle-mvp
profile and independently verifies the replacement and historical rollback behavior.
Review each runner's scenario report and exit status. Use separate fresh projects and report
paths for repeats. [C1 guide](../frontend/browser-integration-spike.md) ·
[C2 guide](../ebm-public-api-acceptance.md) ·
[C3 guide](../frontend/full-browser-lifecycle-acceptance.md)

## 4. E — Hybrid Enterprise Compose

From an explicitly owned checkout on the host, run the installed CLI
`ml-system init --profile hybrid`. Select site-approved local role stores, external
HTTPS MLflow credentials and the approved source scopes. Follow the generated environment
and exact Compose overlay order in the [Hybrid Quick Start](hybrid-enterprise-compose-quickstart.md).
The runbook identifies the private files, working directory and each host or container command.
Stop if the application-owned project includes a bundled MLflow server, its database or its
dedicated MinIO. Validate migration, role readiness, runtime OpenAPI export and frontend
build before site enrollment. Use the least-privilege principals and immutable identities
for the complete lifecycle, actual Gateway prediction and scoped restart/data preservation.
A separate approved reference tracker and File Batch qualify only their tested reference
paths. Capture allowed and denied access and preserve the project identity on shutdown.
Document resource and recovery measurements under the site approval.

## 5. F — Kubernetes reference runtime

Use the exact candidate's [governed CI workflow](../../.github/workflows/k8s-acceptance.yml)
or follow the [reference command sequence](kubernetes-acceptance.md). It uses an expressly
owned disposable Minikube profile, approved pinned images and synthetic dependencies.
Require all 12 governed and all 7 Training fault scenarios, Dataset Build, actual CPU
training, evaluation and approval, Control and Gateway recovery, cancellation, Native Serving
and prediction. Record initial and final MLflow run states, exact version/run lineage,
dataset and artifact digests, durable FINISH obligation and eventual DONE separately.
A remote FINISHED state alone leaves the durable obligation unverified. Stop if that
obligation is BLOCKED.

## 6. G — Production-shaped and enterprise Kubernetes site

Follow the [Kubernetes enterprise site quick start](kubernetes-enterprise-site-quickstart.md)
from the host checkout. Use the authorized release, private site input and exact live target
binding. Record storage/CSI and CNI enforcement, bootstrap/role identity, policy, migration,
the installed backend and workloads. Generate the export-only observation of the exact backend
plan in the trusted run and verify both forwarded ready API Pods before export. On that
operator runner, inspect the published contract bundle before BuildKit consumes it.

~~~sh
stat -c '%a %u %n' "$CONTRACTS/bundle" "$CONTRACTS/bundle/"*.json
python scripts/export_openapi.py --verify-only --output-dir "$CONTRACTS/bundle" \
  --require-verified-provenance
~~~

Expect directory mode 700 and three owner-only mode-600 files owned by the exporting operator.
Preserve the backend-plan observation, verified manifest and approved Web image reference.
Prepare a new stage-two plan, review and confirm its distinct Web Deployment, ClusterIP
Service, site TLS ingress, and actual traffic from authorized and unauthorized clients.
Verify actual source and Catalog enrollment, immutable data, training/evaluation, external
MLflow and authorized Native Serving prediction. Complete the separate
[D-AC01–D-AC36 inventory](kubernetes-production-acceptance.md) and the recovery requirements
in [Production Operations](kubernetes-production-operations.md). Rendered policies establish
their declarations. Actual CNI and cross-node storage tests establish site enforcement.

## 7. Evidence, stop gates and the release decision

For every gate record the candidate SHA, exact command, exit, environment, evidence class,
test disposition and bounded sanitized paths. Keep artifacts in the authority's approved
private location. Omit raw credentials, signed URLs, private hostnames and enterprise data.
Record elapsed Dataset Build, Training, deployment activation, prediction and recovery time,
plus observed CPU, memory and disk usage, exits and OOM. Flag unmeasured values separately
from configured limits. Some runners report total durations, so capture per-stage values only
when directly measured.

| Gates | Evidence to collect |
| --- | --- |
| G01–G08 | Git identity, private permissions and secure replacement, Backend Stack and rollback attempts, Python, architecture, ten Compose profiles, Kubernetes Foundation, real frontend image engineering |
| G09–G14 | C1, C2, C3, Hybrid cold start, exact Hybrid lifecycle and restart persistence |
| G15–G18 | 12/12 governed, 7/7 Training faults, exact MLflow lineage and durable FINISH |
| G19–G25 | Enterprise source enrollment, site contract export, Frontend/TLS ingress, actual Databricks and external MLflow, effective authorization/CNI and storage recovery |
| G26–G30 | Measured resources, D-AC01–36, current operator documents, privately retained evidence integrity and signed-off release decision |

Stop the affected stage for missing authorization, contradictions in identity or plan, invalid
private files, broken TLS, migration failure, lineage mismatch, non-passing required evaluation,
BLOCKED synchronization, route-ownership drift, failed actual inference, boundary violation,
resource exhaustion or unclear cleanup. Preserve safe evidence and continue independent checks.
Classify a rollback disconnect as process failure, connection reuse, route transition,
Serving ownership, resource exhaustion, readiness, harness, infrastructure, NOT_REPRODUCED
or UNCONFIRMED from evidence. Do not retry a mutation or substitute a synthetic passing response
for a failed runtime gate.

Clean up only the verified owned Compose project or authorized disposable namespace. Follow the
runner's existing scoped cleanup and the target's approved retention policy. Preserve retained
volumes, checkpoints and job ownership. Never prune shared Docker or Kubernetes storage.
Review the expected exit status and cleanup before starting another owned stack.

Recommend Go only after every mandatory gate for the requested scope has actual matching
evidence and any remaining historical incidents have an explicit disposition. Use
BLOCKED or NOT_RUN for missing site or runtime evidence and FAIL for an observed unsatisfied
criterion. A CI or reference runtime pass carries its own candidate and environment. Release
authorization remains with the release owner.
