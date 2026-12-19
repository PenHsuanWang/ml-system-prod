# Compose configuration, storage and policy updates

Reference, External and Hybrid use dedicated read-only configuration directories. Docker resolves each policy file inside its mounted directory on every applicable authorization check. An atomic replacement of a file in that directory becomes visible without a container restart. Moving or replacing the mounted directory itself requires container recreation.

## Configuration inventory

An initialized private tree has the following structure. Create only the directories needed by the selected profile.

```text
.local/ml-system/
  databricks/config/{connections.json,sources.json,access-policy.json}
  databricks/secrets/oauth-secret
  discovery/config/{connections.json,policy.json}
  discovery/secrets/oauth-secret
  roles/*.json
  mlflow-auth/{writer,reader}/{client-secret,exchange-ca.pem}
  backups/
  operator-definitions/
```

| Host setting and file | Container path | Consumer | Lifecycle and sensitivity |
| --- | --- | --- | --- |
| `ML_DATABRICKS_CONFIG_DIR/connections.json` | `/app/config/databricks/connections.json` | Management, Ingestion Worker, External/Hybrid Operator | Startup-loaded approved metadata and credential references |
| `ML_DATABRICKS_CONFIG_DIR/sources.json` | `/app/config/databricks/sources.json` | Same | Startup-loaded approved legacy templates. Use `{}` for a governed runtime-source-only setup |
| `ML_DATABRICKS_CONFIG_DIR/access-policy.json` | `/app/config/databricks/access-policy.json` | Same, where policy is enabled | Live reload of private tenant/actor grants. Enabled by setting `ML_DATABRICKS_POLICY_FILE=/app/config/databricks/access-policy.json` |
| `ML_CATALOG_CONFIG_DIR/connections.json` | `/app/config/catalog/connections.json` | Management with Catalog enabled | Startup-loaded approved discovery metadata and separate credential references |
| `ML_CATALOG_CONFIG_DIR/policy.json` | `/app/config/catalog/policy.json` | Management with Catalog enabled | Live reload of private discovery grants |
| `ML_DATABRICKS_CLIENT_SECRET_FILE`, or `DATABRICKS_TOKEN` | `/run/secrets/databricks_client_secret`, or worker environment | Ingestion Worker | Private credential, rotate and recreate the worker |
| `ML_DISCOVERY_CLIENT_SECRET_FILE`, or `ML_DISCOVERY_DATABRICKS_TOKEN` where supported | `/run/secrets/discovery_client_secret`, or Management environment | Management when Catalog is enabled | Separate private credential, rotate and recreate Management. The Hybrid wizard configures discovery OAuth |
| Role JSON in `ML_DEPLOYMENT_CONFIG_DIR`, or scoped Reference SQL credentials | `/run/secrets/runtime.json`, or role environment | Each enrolled role | Target-specific Identity/SQL credentials and other runtime settings, rotate and recreate affected roles |
| `ML_MLFLOW_CA_FILE` | `/run/config/mlflow-ca.pem` | External/Hybrid tracking clients using the approved CA | Runtime trust input, recreate affected roles |
| Optional scoped MLflow directories | `/run/mlflow-auth/writer` and `/run/mlflow-auth/reader` | Roles in the [MLflow enrollment matrix](dynamic-mlflow-authentication.md#external-and-hybrid-compose-enrollment) | Separate read-only client-secret and exchange trust inputs. Recreate affected roles for rotation |
| Optional BuildKit CA source | `/run/secrets/ml_build_ca` during build | Build stages | Build-time input, rebuild through the approved Buildx procedure |
| `ML_INGESTION_INPUT_DIR` | `/app/ingestion-input` | Reference Ingestion Worker | Approved File Batch input, read-only and separate from runtime |
| `ML_OPERATOR_DEFINITIONS_DIR` | `/run/ml/operator-definitions` | External/Hybrid Operator | Approved SourceDefinition input, read-only. Registration remains explicit |
| `ML_FRONTEND_CONTRACTS_ROOT` | `/app/contracts-out` during export | Contract Exporter and frontend build | Separate writable export parent. The build reads the published child `bundle` through the named context |

Compose supplies the existing application `*_FILE` settings for startup and reload as above. Kubernetes supplies its own paths. A blank `ML_DATABRICKS_POLICY_FILE` preserves the existing disabled runtime-source policy behavior. For an enabled policy with no approved runtime grants, use `{"contract":"databricks-access-v1","grants":[]}`. Legacy operator-approved templates retain their existing authorization contract. Discovery grants do not register an extraction source or authorize its execution.

Keep approved directories owned by the configured runtime UID/GID, with mode `0700` and regular files of mode `0600` or `0400`. Compose fails when a required directory setting is missing or the source directory does not exist. For a manual installation, inspect the entire directory before mounting. Include only the listed JSON, with no symlinks, hard links, credentials, backups or nested trees. Keep the tree outside runtime storage, the File Batch inbox and the frontend build context. Docker exposes all contents of a bind-mounted directory to the assigned role. A read-only mount controls writes from the container.

## Existing installations

Use the same Compose project name, PostgreSQL volume and effective runtime root as the existing installation. Back up the private environment files, credentials and approved JSON into operator-only storage. From the checkout root, rerun `ml-system init --profile compose`, `--profile external` or `--profile hybrid`, using the same private root and existing configuration. The initializer reads the explicitly saved legacy paths for connections, templates, access policy and Hybrid discovery. Review the retained defaults, select `backup` for existing managed outputs and confirm the write. The initializer uses private backups outside mounted directories, leaves the old files in place and removes the retired file selectors from the updated dotenv. Existing runtime data stays at its existing path.

For operator-managed Reference Catalog, copy the two approved files from the previous explicit paths into a new dedicated directory as `connections.json` and `policy.json`. Keep the discovery secret at its existing separate path. Set `ML_CATALOG_CONFIG_DIR` and remove the old Catalog file selectors. For manual migration of extraction, use the three filenames in the inventory and set `ML_DATABRICKS_CONFIG_DIR`. When policy was enabled, update its container path in `ML_DATABRICKS_POLICY_FILE` and preserve every grant. Keep the flag blank when it was disabled. Old and new directory selectors must not be mixed. Restore missing enabled policy inputs before migration.

Check the effective model using the complete existing project and environment arguments with `config --quiet`. Quiesce the affected roles and recreate them with the approved images and updated overlay list. For Reference, use `up -d --force-recreate management ingestion-worker` with the established build or no-build procedure. For Hybrid, use the [Hybrid Quick Start](hybrid-enterprise-compose-quickstart.md) startup sequence and preserve the approved image digest. Existing containers retain their old mount definition until recreation. Confirm readiness, authenticated policy behavior and snapshot/dataset visibility before resuming work.

## Overlay order and shared storage

Reference starts with `compose.ml.yaml`. Add `compose.ml.ingestion.yaml` and enable its `ingestion` profile for File Batch. Add one of `compose.ml.databricks.yaml` and `compose.ml.databricks-token.yaml` after Ingestion when extraction is needed. Add `compose.ml.catalog.yaml` after the extraction overlay for discovery. Add `compose.ml.dataset-build.yaml` with profile `dataset-build` when needed. The Frontend overlay may appear before or after extraction and Catalog. It removes direct Management and Gateway host publications and sets the same-origin API prefixes. Hybrid starts with External, optional Catalog, then Hybrid. The initializer appends the selected MLflow authentication overlays to add role-specific mounts without overriding the pinned images or local infrastructure.

All Reference bind sources resolve using `ML_RUNTIME_ROOT`, then `ML_FRONTEND_VAR_DIR`, then `ML_ACCEPTANCE_VAR_DIR`, then `C2_RUNTIME_DIR`, then `./var` relative to the Compose project directory. Each role uses the same first nonempty setting. Set only the canonical key for new configurations. Before upgrading an existing installation, check which root contains the authoritative data and set the canonical key to that existing path. Compare a redacted effective mount inventory before recreating roles. External and Hybrid still require an explicit `ML_RUNTIME_ROOT`. Backend acceptance also requires this key to point to its dedicated runtime directory. The Reference initializer validates the effective root from the env files printed for the selected profile and retains the saved selectors. If the ingestion env file is in use, its values override matching keys from the base env file.

| Role | Runtime mounts | Other relevant mounts |
| --- | --- | --- |
| Migrate, Management, Relay, Supervisor, Control, Gateway | Existing whole-root `/app/var` bind, including artifacts, datasets and executions. Local Serving inherits Control's filesystem | Existing role bindings. Management alone receives enrolled discovery config and credential |
| Ingestion Worker | Shared `/app/var` including `raw-snapshots` for publication | Read-only File Batch inbox in Reference or approved extraction config and worker credential |
| Dataset Build Worker | `datasets` and `executions` read/write, `raw-snapshots` read-only, each from the common root | Existing scoped Builder SQL identity |
| External/Hybrid Operator | Existing shared `/app/var` bind | Extraction JSON, operator definitions and its own role config |
| Contract Publisher | Shared `/app/var` bind | Reader identity only, its own role JSON and approved operator definitions |
| Contract Exporter | Separate export parent | No shared backend storage |
| Frontend | None | Contracts used during image build. No backend config, policy or credential mounts at runtime |

If snapshot metadata exists but an artifact fails verification, compare the effective host sources for `/app/var` and each worker's subdirectory mounts. Verify UID/GID, container readiness and the exact expected digest. Use a private disposable root and separate contract output when running the existing C1/C2/C3 acceptance tools.

## Review and update policy

1. With the intended user's session, read Management `GET /api/v1/identity/me` and record its `tenant_id` and `user_id`. A tenant administrator with `identity.users.read` can use `GET /api/v1/identity/users` to resolve another account in the same tenant. Use the immutable user ID in the policy, rather than the username. The endpoint uses the `/mgmt` prefix through Nginx.
2. Prepare the existing discovery or extraction grant in a new file under the mounted configuration directory. Use the [existing policy formats](../runtime-source-management.md) with the approved alias, tenant, actor and narrow allowlist. Confirm the entire document and intended permission. Application capabilities and deployment grants are separate checks.
3. Validate the candidate with the existing secure JSON reader `bootstrap.ingestion_wiring._approved_mapping` and the configured `DatabricksDiscoveryPolicy` or `DatabricksSourceApproval` validator. Their `connections(actor)` methods parse all grants before filtering for the test actor. Save the previous approved bytes in a private sibling backup tree. Set the staged file mode to `0600` and perform an atomic rename within the same directory, for example `os.replace(candidate, policy)` from a host Python session. Retain only the expected files in the configuration directory.
4. Check authenticated Catalog or Ingestion connections using the intended account and an unlisted account. Revocation uses the same process with the grant removed. Restore approved previous bytes through another atomic file replacement. A malformed policy denies access. Discovery revalidates access before returning metadata from a remote query. Ingestion rechecks at its existing authorization checkpoints, which do not constitute automatic cancellation of already running jobs.

For connection or legacy template changes, recreate Management and Ingestion Worker as applicable so their startup-loaded configuration is rebuilt. A discovery-only connection change requires Management recreation. For credential rotation, recreate only the roles consuming the rotated credential after coordinating with the provider. Verify both role scope and successful login or connection afterward.

## Verification

Run `python -m scripts.verify_init_compose` from the repository root to inspect rendered profile and build models with synthetic inputs. `python -m scripts.verify_compose_policy_reload` requires Docker and starts a disposable project with synthetic configuration. It uses authenticated metadata-only requests and checks mount visibility, credential isolation and unchanged container identities. The C3 runner exercises the isolated Reference runtime from ingestion through browser prediction with actual workers. Enterprise warehouse, tracker and production-site qualification require separate approved runtime evidence.
