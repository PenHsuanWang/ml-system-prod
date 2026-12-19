# DMA-PR03 original acceptance trace

The original DMA-PR03 assignment §10 gives six numbered ranges and their
category names. The individual original text and ID-to-requirement mapping
are absent from the supplied assignment, repository history and available
task files. The earlier report assigned its own implementation labels to
the 48 numbers. Those labels remain historical evidence and do not provide
source wording. This record uses the original ranges as supplied.
[Historical crosswalk](../../DMA_PR03_DYNAMIC_MLFLOW_DEPLOYMENT_DELIVERY_REPORT.md#historical-engineering-crosswalk)

The executable candidate is `4adce8289a52806de8c5fd0bdda99b63f3966280`. The original requirement
evidence below is traceable to the supplied work-package text. It has its
own verification level. The per-ID assessment remains pending until the
original individual requirements are attributable to their numbers.
[Exact-candidate regression ledger](../../DMA_PR03_FIX01_PREFLIGHT_DELIVERY_REPORT.md#candidate-bound-verification)

## Source requirement evidence

| Source range and category | Requirements stated in the assignment | Implementation and verification on the candidate | Remaining qualification |
| --- | --- | --- | --- |
| AC01–AC08. Authentication configuration | Reuse the implemented dynamic provider. Support Basic, static bearer, dynamic and mixed profiles, distinct identities and deliberate unauthenticated development. Require an explicit reader and reject invalid or ambiguous profiles. | `bootstrap/ml_config.py`, `bootstrap/mlflow_deployment_auth.py` and `bootstrap/deployment_entrypoint.py`. Complete dynamic and both mixed profiles, missing-reader and conflicting-credential controls. [Private-role tests](../../tests/ml/test_deployment_qualification.py) · [Setup profile tests](../../tests/ml/init_setup/test_config.py) | External issuer behavior remains an independent qualification. |
| AC09–AC16. Initializer and profile migration | Preserve Basic, Token and Keep. Import private dynamic inputs, support fresh and repeated initialization, explicit transitions, cancellation and rollback. Preserve existing data and volumes. | `bootstrap/init_cli.py`, `bootstrap/init_config.py` and `bootstrap/init_files.py`. Role generation, persisted setup state, profile switching, private transaction rollback and existing-volume plan witnesses. [Initializer tests](../../tests/ml/init_setup/test_cli.py) · [Setup tests](../../tests/ml/init_setup/test_config.py) | Production-shaped runtime upgrade remains subject to actual deployment qualification. |
| AC17–AC24. Private credentials and rotation | Keep separate protected client-secret files, validate paths, modes, owners and references, keep private config, backups and runtime storage distinct, separate exchange and SDK CAs, document rotation and exercise actual mount replacement. Never persist issued JWTs or expose plaintext client secrets in environment projections. | Scoped material validation, owner-only role validation and private setup transactions. Provider cache test compares file names and bytes and confirms no environment or log emission by the provider and rejects cache and lease serialization. Wizard, role and rendered-model checks assert plaintext exclusion. [Provider persistence test](../../tests/ml/test_mlflow_auth.py) · [Setup projection](../../tests/ml/init_setup/test_config.py) · [Compose model verifier](../../scripts/verify_init_compose.py) | Actual bound-file replacement and running-container rotation are BLOCKED. See the [rotation contract](dynamic-mlflow-authentication.md#client-secret-rotation-and-rollback). |
| AC25–AC32. Entrypoint and role projection | Enforce private role allowlists, isolate credentials by duty, preserve the prepared-bundle local Serving child and native Kubernetes static authentication, reject ambient inputs and retain trusted endpoint, CA and provenance restrictions. | Entrypoint role validation shared by dynamic preflight and initialization, publisher writer denial, owner and mount negatives, FIX01 runtime checks and offline static Kubernetes cases. [Entrypoint tests](../../tests/ml/test_deployment_entrypoint.py) · [Runtime configuration tests](../../tests/ml/test_mlflow_runtime_config.py) · [Native production configuration tests](../../tests/k8s/test_production_foundation.py) | Actual site UID mapping and mount visibility require execution. |
| AC33–AC40. Compose and operator qualification | Preserve local, legacy External, Hybrid, provider and catalog-only compatibility, use optional read-only mounts, and retain positive writer and reader checks with explicit reader denial of tracking and registry mutations. | Compose renders supported profiles and catalog-only initialization. The controlled TLS suite exercises an actual MLflow service with distinct synthetic identities, digest verification and both reader denials. [Catalog-only topology test](../../tests/ml/init_setup/test_provider_compose_deployment.py) · [Compose model verifier](../../scripts/verify_init_compose.py) · [TLS and SDK witnesses](../../tests/ml/test_mlflow_network_contract.py) | Actual Compose and external deployment remain separate. Actual candidate Compose is BLOCKED. |
| AC41–AC48. Regression and governance | Execute SQLite and PostgreSQL contract suites, MLflow recovery and Serving, architecture, OpenAPI, initialization, deployment, Compose, MQR, documentation and manifest checks. Retain SITE and release gates. | Candidate-bound results are in the [FIX01 regression ledger](../../DMA_PR03_FIX01_PREFLIGHT_DELIVERY_REPORT.md#candidate-bound-verification). Historical DIE, IDE, IRH and MQR gates retain their existing evidence and scope. | Static and controlled evidence leave actual Docker, native Kubernetes runtime, and approved SITE qualification pending. |

## Original AC ID register

Each row preserves the original ID and points to the only supplied source
requirement anchor, its range. The range links to implementation, verification
and remaining conditions above. `NOT_RUN` here concerns the item-level
assessment against the unavailable original wording. The
executed test ledger is available above. Individual assessments require the authoritative text.

| Original ID | Supplied requirement anchor | Candidate | Item-level assessment | Remaining condition |
| --- | --- | --- | --- | --- |
| AC01 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC02 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC03 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC04 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC05 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC06 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC07 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC08 | AC01–AC08 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC09 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC10 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC11 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC12 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC13 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC14 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC15 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC16 | AC09–AC16 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC17 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC18 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC19 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC20 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC21 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC22 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC23 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC24 | AC17–AC24 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC25 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC26 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC27 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC28 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC29 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC30 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC31 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC32 | AC25–AC32 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC33 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC34 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC35 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC36 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC37 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC38 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC39 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC40 | AC33–AC40 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC41 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC42 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC43 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC44 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC45 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC46 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC47 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
| AC48 | AC41–AC48 | `4adce82` | NOT_RUN | Original individual text and attribution pending |
