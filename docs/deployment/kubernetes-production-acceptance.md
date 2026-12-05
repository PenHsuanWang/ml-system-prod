# Kubernetes Production Acceptance

Use the actual [Production foundation](kubernetes-production-foundation.md) and
[Production Operations](kubernetes-production-operations.md) to prepare and stage the release.
Enroll a disposable namespace, synthetic tenant and scoped test principals with the cluster,
security, storage and dependency owners. For target-site evidence, use approved disposable
resources on the target infrastructure. Keep credentials and the deployment plan private.

| Level | Procedure and evidence boundary |
| --- | --- |
| L1 engineering | Run the reference [governed Kubernetes acceptance](kubernetes-acceptance.md), [Compose acceptance](../ml-runbook.md#完整-compose-回歸), database regressions and published API checks. Preserve all twelve governed scenarios and the seven Training fault scenarios. |
| L2 Production-shaped | Use the prepared Production bundle, real synthetic infrastructure, separated Control/Gateway, real CNI/CSI/RBAC/admission and pinned images. Execute the live procedures below. |
| L3 target site | Repeat applicable procedures against approved target-site systems and compare the evidence with approved SLO, recovery and capacity criteria. Obtain a separate release-owner decision. |

## Source and qualification boundaries

| Capability | Existing authority and engineering evidence | Production-shaped evidence to collect |
| --- | --- | --- |
| Release | [Production preparation](../../scripts/k8s_production.py), role contracts, migration identity, admission generation and Kustomize tests | Bind the private prepared plan to the actual namespace, claim, source, images, migration, ready workload identities and Service endpoints. |
| Storage | [Storage verifier](../../scripts/verify_k8s_storage.py), independent publishers, remount and checkpoint tests | CSI claim identity, real distinct node placement, sequential and concurrent publication, process-death recovery, read-only remount and production mount checks. |
| Security | [Serving admission](../../scripts/k8s_serving_admission.py), API/identity tests, prepared network and RBAC rules | Effective allow and deny results from the target CNI, Kubernetes authorization, admission, role-specific dependency credentials and tenant scopes. |
| ML lifecycle | [Governed reference runner](../../scripts/verify_k8s_acceptance.py), API contracts and real workload fixtures | Approved source and model lifecycle through the actual Production APIs, immutable evidence and generated Serving resources. |
| Faults and operations | Existing Training, Serving, dependency recovery, migration verification and Operations runbook | Operator-controlled bounded faults, restoration, actual parent and child identity, HA, rotation, capacity and backup/restore. |
| Evidence | [Reference evidence contract](../../scripts/k8s_acceptance_contract.py) and bounded failure receipts | One release/target per private evidence inventory, explicit dispositions and independent review. |

The independent Compose Backend Acceptance startup correction is tracked under
`fix/backend-acceptance-dependency-startup`. Inspect the current workflow and its run results for
the selected revision. A Minikube pass or a host regression cannot satisfy that release gate.

For Web export, the observer also supports an explicitly enrolled `--for-contract-export`
read-only operation on the approved backend plan. It binds the plan and ready API Pods
to a contract-export receipt. This receipt is separate from disposable D-AC qualification
evidence. See the [enterprise site export procedure](kubernetes-enterprise-site-quickstart.md#4-export-the-ready-runtime-contracts).

## Enroll and observe a release

Follow the foundation preflight. Record the approved explicitly named context, the UID of the
cluster's active `kube-system` namespace, the active disposable namespace UID and the dedicated
`ml-runtime` claim UID. Have the administrator mark the disposable namespace with
`ml-system/production-qualification=disposable` after verifying ownership and purpose. Record
the approval reference and the approved synthetic dependency instances or principals in the
private site change record. Grant the observer only the read permissions required for the listed
objects. In enrolled source or Catalog plans, grant get on only the exact prepared
`ml-site-*` Secret names. The observer compares them in memory and records declaration
names only. Backend-only and Web-only enrollment does not require Secret reads.

Create a mode-0700 parent for evidence under the repository's `var/` and keep the run directory
name unused. Use `fingerprint` on the private mode-0700 site and prepared plan directories. It
returns `plan_digest` and `site_digest`. Save the following fields in a mode-0600
`qualification.json` in the site input directory. Prefer an immutable image digest reported
directly by the container runtime, as required by the existing migration verifier.

| Fields | Values |
| --- | --- |
| `context`, `namespace`, `cluster_uid`, `namespace_uid`, `claim_uid` | Approved explicit target and observed Kubernetes UIDs |
| `level` | `PRODUCTION_SHAPED` or `TARGET_SITE` according to approved scope |
| `release_revision`, `runtime_digest`, `tools_digest` | Full release commit, runtime image digest and approved qualification tools image digest. Capture actual tools image evidence separately when running the tools. |
| `plan_digest`, `site_digest` | Fingerprints of the five prepared outputs and the site configuration file |
| `approval`, `dependency_scope` | Short opaque references to the approval and synthetic dependency scope, with no endpoint or credential data |
| `operations`, `output` | `["observe"]` and the exact new run directory relative to `var/`, such as `qualification/run-01` |

Prepare and install resources in the order documented by Production Operations. Retain the
release-specific migration Job and Pod. Record the new Job UID and independently query the
application schema using the existing read-only Alembic revision procedure there. Proceed once
the separate static workloads are ready. The following commands assume the variables name
reviewed paths and the recorded target values.

```bash
python -m scripts.verify_k8s_production_acceptance fingerprint \
  --input "$SITE_INPUT" --plan "$PREPARED_PLAN"
python -m scripts.verify_k8s_production_acceptance observe \
  --input "$SITE_INPUT" --plan "$PREPARED_PLAN" --context "$APPROVED_CONTEXT" \
  --output "$NEW_EVIDENCE_DIR" --job-uid "$MIGRATION_JOB_UID" \
  --observed-schema "$OBSERVED_APP_SCHEMA"
```

Expect `observation.json` with the enrolled fingerprints, observed migration, bound CSI
contract, Deployment and Pod UIDs, node digests, Service accounts and ready endpoint sets. The
collector checks controller owner references, manifest/runtime image identity, declared native
configuration and prepared policies, ServiceAccounts and HA PodDisruptionBudgets. Enrolled sites
check the exact additive NetworkPolicy inventory. A final Web plan verifies the Web
Deployment, its distinct image digest, and ready Service endpoints. Apply and record the
[approved site ingress and runtime export](kubernetes-enterprise-site-quickstart.md) through the separate operator procedure. Deployment templates and running Pods accept an omitted
empty argument list and canonical API spellings of the approved container resource quantities
(for example, `1000m` becomes `1` and `1024Mi` becomes `1Gi`). For a failed observation preserve
`failure.json` and stop promotion at the named phase. Check runtime, site and permission details
through the approved private operator channels, resolve the issue and enroll a fresh evidence directory. A single
snapshot can race with workload turnover. Observe a steady release. Effective policy, dependency
connectivity, image provenance and recovery require the independent checks below.

Production preparation leaves Databricks and file input roots disabled and omits an EBM quality
policy. Source/Evaluation-specific scenarios stay blocked until the final effective plan can be
validated with an owner-approved enrollment. Keep fixture setup separate from actual ingestion
evidence and record the approved policy version/digest when evaluating EBM. A fingerprint identifies
the plan bytes. See [enrollment limits](kubernetes-day1-deployment.md#source-and-workload-enrollment-limits).

## Execute live scenarios

Use the running release's authenticated API documentation and
[approved workflow](../ml-runbook.md). Capture request IDs, times, measured status and opaque
evidence identifiers. For every live fault, first record a healthy baseline, the exact target
UID or dependency scope, maximum test duration and reviewed undo action. Proceed only while
unaffected dependencies remain healthy. On deviations, use the reviewed undo and record both
the failure and restoration. Run each dependency fault separately. Operators act on reviewed
disposable targets through their ordinary administration paths.

| Criteria | Procedure, expected result and evidence |
| --- | --- |
| D-AC06–09 | Run the collector against the enrolled claim. Run [sequential and concurrent storage qualification](kubernetes-storage-contracts.md) with the existing verifier, a new dedicated claim on the enrolled CSI class, `ReadWriteMany`, two distinct approved nodes and `--concurrent`. Keep actual node and PVC/PV identities, publication collision, digest, lock, process death and remount results. Verify expected writes and denied writes on actual role mounts against the foundation mount matrix using disposable scratch locations. Record filesystem evidence after restarts, retaining failed evidence. Leave held application PVC data in place. |
| D-AC10–12 | Follow [network and admission enrollment](kubernetes-production-operations.md#network-and-admission-enrollment). Probe each required dependency and representative forbidden paths using approved probes with the actual role identity and CNI placement. Use explicit-context `kubectl auth can-i` with authorized impersonation to check Control's narrow workload permissions, Supervisor reads and Gateway denials. Inspect token/PVC projections without reading credential values. Exercise actual generated Serving creates and retirements through Control, plus approved API dry-run denial cases using the existing admission integration on a disposable API server. Capture role, rule outcome, actual return code and server/CNI version. Restore test-owned policies and resources through the approved operations procedure. |
| D-AC13–14 | With approved test credentials and CA from the dependency owners, use the role clients to verify MLflow writer, reader and artifact transport. Check wrong CA and invalid/insufficient principals on dedicated clients. Through Identity login and scoped tokens, test a permitted request, missing/invalid auth, a denied same-tenant actor and a denied cross-tenant access. Record HTTP status, stable error code and correlation IDs. Discard test credentials through the owner after evidence collection. |
| D-AC15–16 | Register or select a real approved synthetic source as permitted by the running release. Submit `POST /api/v1/ingestion/jobs` with pinned source/version and follow status and result URLs. Verify published snapshot identity/digest and submit `POST /api/v1/datasets/build-jobs` with the approved builder version and exact source references. Follow the result and verify dataset, receipt, original snapshots and `/lineage`. For native input use the governed v2 builder. Record a blocker if the source integration is unavailable in the prepared release. A seeded fixture can support later steps when labeled explicitly as setup. |
| D-AC17–20 | Discover the supported Training recipes and submit MLP and EBM via `POST /api/v1/training/jobs` with distinct stable keys and compatible pinned dataset versions. Wait for terminal status using the returned URLs and observe the actual attempt and physical Pod execution. Use the job spec/metrics and binding lineage APIs and approved read-only MLflow client to match attempt, Run, Registry version, artifact, dataset digest and metric history. Use `/model_registry/bindings/{id}/evaluations` and `/approvals` beneath `/api/v1`. Confirm a quality rejection remains ineligible and approve only the exact passing binding and environment. If a synthetic model is rejected, record it. Use a separately verified approved fixture for the activation exercise. |
| D-AC21–23 | Submit approved deployment via `POST /api/v1/deployments`. Observe generation-specific Deployment, Service and Pod, exact approved bundle readiness and SQL route revision via Management. Submit `POST /api/v1/prediction/predict` through the approved Gateway ingress using the published contract for the endpoint. Compare verified provenance with the approved binding and current Pod UID. Exercise candidate update, `POST /api/v1/deployments/{id}/rollback`, retirement and bounded capacity rejection. Verify stable incumbent routing on failure and cleanup only after confirmed physical stop. |
| D-AC24 | Track actual Pod UIDs, Service endpoint sets, Management-reported route revision and successful authenticated predictions before disruptions. Follow the Control and Gateway procedures below and restore the original replica counts and steady state. |
| D-AC25–28 | Use the [Training fault](kubernetes-training-runtime.md), [Serving recovery](../serving-runtime-recovery.md) and [dependency recovery](../dependency-recovery.md) contracts and the fault schedule below. Record actual request or job progress, durable ownership, immutable digests, restoration and unaffected health through existing APIs and approved evidence. |
| D-AC29 | Follow [release, drain and migration](kubernetes-production-operations.md#fresh-installation-and-existing-releases) for fresh and existing-schema targets. Exercise migration failure only on an isolated database with a bounded approved fault. Failed migration must hold promotion. Record Job/Pod UIDs, observed SQL schema and approved recovery decision. Exercise supported rollback with verified schema and retained-generation compatibility. |
| D-AC30 | Follow [credential and trust rotation](kubernetes-production-operations.md#credential-and-trust-rotation). Record affected Pods before and after, verified authentication/readiness, retained Serving identities, prediction and old credential rejection. Keep a reviewed fallback and stop before revocation on any unresolved compatibility failure. |
| D-AC31–33 | For enabled HA roles use [selective availability](kubernetes-production-operations.md#selective-availability). Generate bounded scoped concurrent Management requests and authenticated predictions, prove both replicas respond, capture node spread, measured rolling update and an approved voluntary eviction with PDB enforcement. Measure success rate and latency at a declared rate/concurrency and duration, against owner-approved criteria. Stop load and restore steady state if a threshold fails. Document omitted HA settings explicitly. |
| D-AC34 | With dependency owners record the coordinated recovery point for SQL, Tracking/Registry and artifact storage, Identity, shared immutable/runtime storage and enrolled broker/replay obligations. Restore only into a new disposable recovery target with isolated endpoints and PVCs. Validate exact lineage, immutable digests, new runtime identity, read-only route observations and an authenticated prediction plus new governed workload. Reconcile copied durable ownership using existing procedures and independent physical-stop verification. Record point-in-time integrity, measured recovery times, gaps and full restoration disposition. |

### Independent runtime exercise

After verifying the application and infrastructure are dedicated to the exercise, record the
active route, binding, generation, Control/Gateway/Serving Pod UIDs and successful authenticated
predictions. For a singleton Control in the enrolled namespace, use this operator sequence with
the same explicitly approved context and namespace for every command.

```bash
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  scale deployment/ml-control --current-replicas=1 --replicas=0
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  wait --for=delete pod -l app.kubernetes.io/name=ml-control --timeout=390s
kubectl --context "$APPROVED_CONTEXT" -n "$APPROVED_NAMESPACE" \
  get pods -l app.kubernetes.io/name=ml-control -o name
```

Require the last result to be empty. While Control is confirmed absent, send several bounded
predictions through the public Gateway API and compare responses with the baseline route and
provenance. Verify the lack of Control Pods after the requests and verify unchanged Gateway and
Serving UIDs throughout. On timeout, failure or changed identity, record the observation and
restore promptly. Restore Control to one replica with the same explicit context and namespace,
then wait for readiness and verify reconciliation and authenticated prediction. For the separate
Gateway exercise use a normal `kubectl rollout restart deployment/ml-gateway` and bounded
`rollout status`, observe changed Gateway UIDs with stable Control and Serving, then check route
and prediction recovery. Record any singleton interruption.

### Fault schedule

| Scenario | Safe exercise and recovery evidence |
| --- | --- |
| D-F01–04 | Run bounded Management and Gateway restarts, confirmed Control absence as above, and graceful generation-owned Serving Pod replacement. Check readiness, unchanged approved route where expected, deliberate rejection windows, actual Pod UIDs and recovered predictions. |
| D-F05–07 | Interrupt the dedicated Relay or Supervisor role one at a time during a known synthetic job. Exercise authorised cancellation and an approved deadline. Restore the original role, compare job and attempt identity, physical-stop evidence, eventual settlement, and absence of a duplicate fit or false terminal state. |
| D-F08–12 | Have the dedicated dependency owner interrupt RabbitMQ, Redis, MLflow and PostgreSQL separately. In a separate exercise, interrupt the enrolled Identity session reader while the ML connection remains available. Check confirmed publish/replay, Redis-snapshot-before-ACK, resumable MLflow mutation identity, SQL fail-closed behavior and Identity denial. Restore the original access and record recovery against the exact jobs and routes. |
| D-F13–16 | Use approved candidate-only credentials or a corrupted synthetic artifact copy, interrupt a Dataset Build before publication, and run approved node/CSI faults on disposable data. Verify there is no unauthorized route activation, catalog publication or duplicate ownership. Restore the previous approved configuration, check incumbent prediction and compare original digests and durable evidence. Retain suspect evidence for the storage/operator owner. |

Stop on loss of enrolled identity, access to shared systems, extended outage or uncertain
physical ownership. Follow the reviewed restoration procedure before removing any test-owned
resources. Preserve failure and cleanup evidence. Retain held storage, ownership and route
records for operator review. The Production plan does not own namespace or PVC deletion.

## Private evidence and release decisions

Record L1 command, source, dependency versions, start/end time, exit code and pass/fail/skip
counts. Keep separate inventories for L2 and L3. For each criterion record the actual procedure,
expected result, observed result, prerequisites, responsible owner category, observation interval,
restoration and limitations. A private `qualification-report.json` uses `schema_version`
`production-qualification-v1` and the six scope fields from `observation.json` (`level`,
`release_revision`, `runtime_digest`, `tools_digest`, `plan_digest`, `target_digest`). Preserve
the original independently reviewed evidence. The `scenarios` array contains D-AC01 through
D-AC36 exactly once with these fields.

- `id`, `status`, `procedure`, `expected`, `observed`, `prerequisites`, `started_at`, `ended_at`,
  `owner`, `reviewer`, `restoration`, `limitations`, `artifacts`.
- Report `PASSED`, `FAILED`, `BLOCKED`, `NOT_RUN` or `NOT_APPLICABLE`. D-AC31 and D-AC32
  may use `NOT_APPLICABLE` with the omission documented in `limitations` when the enrolled plan
  declares one replica for both Management and Gateway. For `BLOCKED`, name the missing
  prerequisites, owner, required procedure and evidence, and release impact. Record UTC timestamps on executed cases.
- Each passing criterion requires actual evidence, an independent reviewer and `VERIFIED`
  restoration for mutating exercises or `READ_ONLY` for read-only checks. Each artifact entry has
  `file`, `digest` (`sha256:` plus raw-file digest) and `provenance`. Collector evidence can
  support D-AC04–06. For operator and CI evidence, use a bounded private JSON summary with the
  same schema/scope plus `criterion`, `status`, `provenance` (`operator_observed` or `ci_run`),
  `observed_at` within the scenario's UTC interval and a nonempty list of `observations` describing
  what actually ran and the retained source evidence location.
- To pass D-AC31 or D-AC32, each evidence artifact also lists its applicable `ha_roles`
  (`management`, `gateway`, or both). The artifacts together must cover every role with two
  replicas in the fingerprinted workload plan. Management concurrency includes mutations and
  requires `VERIFIED` restoration for D-AC31. Gateway-only prediction concurrency may use
  `READ_ONLY`. The rolling update and disruption exercises in D-AC32 require `VERIFIED`
  restoration for either HA role.

```bash
python -m scripts.verify_k8s_production_acceptance review \
  --input "$SITE_INPUT" --plan "$PREPARED_PLAN" --context "$APPROVED_CONTEXT" \
  --output "$EVIDENCE_DIR"
```

Review validates identity, inventory completeness and referenced artifact digests. A collector receipt
must match the enrolled declaration inventory, bound CSI result, prepared migration schema and role
replica counts, contain valid distinct runtime UIDs, and report ready Service endpoints matching the
observed Pods. Regenerate older receipts without the ServiceAccount/PDB inventory. Observing a
ServiceAccount or PDB declaration establishes a configuration match. Effective RBAC, CNI, admission
enforcement and eviction outcomes require actual independent checks. At the site inventory all policies
in the namespace, compare with the prepared inventory, and review unexpected additive policies with the
network owner before testing approved and denied paths. Operator-provided SQL, tools identity and
external scenario evidence keep their stated provenance. Independent reviewers verify the underlying
execution and external claims. Keep private bundles and credentials,
raw logs, infrastructure/customer identifiers, environment dumps and SQL connection strings out
of evidence uploads. Publish bounded status, times, correlation references and safe error codes.

| Gate | Required decision evidence |
| --- | --- |
| G1 engineering | D-AC01–03, D-AC35–36, reviewed tooling and documentation, and relevant L1 results with inherited blockers explicitly recorded |
| G2 Production-shaped | Actual applicable D-AC04–34 results in the enrolled L2 environment |
| G3 site release | Actual L3 results, required Backend and reference CI, infrastructure/SLO evidence and the authorized release owner's decision |

Record `engineering_implementation_ready`, `reference_regression_passed`,
`backend_acceptance_passed`, `production_shaped_integration_qualified`, `target_site_qualified`,
`release_authorized` and `production_accepted` separately. Qualification review does not grant
release authorization.
