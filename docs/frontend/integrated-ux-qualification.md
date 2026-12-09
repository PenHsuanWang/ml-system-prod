# Integrated UX qualification

Qualify the application shell and the governed source-to-prediction workflow on one exact Git candidate. Use the current application, existing API boundaries and native C1, C2 and C3 evidence contracts. The integrated UX matrix tracks interaction coverage alongside the independent runtime gates.

## Prepare and enroll

- Use an authorized Linux checkout. Record the full candidate SHA, Git tree, latest integrated master and tracked status. Preserve the exact candidate throughout each execution and store reports in a private directory outside the checkout.
- From the host, record Node and npm, repository-supported Python, Chromium and its executable, Docker daemon and Compose. Sample CPU, memory, swap and free storage. Check ownership and availability of the requested loopback ports, images, services and disposable project names. Stop before starting a stack when these prerequisites are unavailable or target ownership is uncertain.
- Build against the actual approved Management and Gateway API contracts for the relevant profile. Record source and provenance. Exercise the enabled, Catalog-disabled and Ingestion/Catalog-disabled OpenAPI configurations using the [frontend CI workflow](../../.github/workflows/frontend-ci.yml).
- Use enrolled synthetic fixtures in disposable projects. Use approved external resources only with the corresponding authorization. Keep credentials, request bodies containing private values, and raw traces outside public evidence.

| Principal | Authorized workflow in the reference fixture |
| --- | --- |
| Data Scientist | Approved Source reads, ingestion and snapshots, Dataset Build and readback, exact training and persisted model evidence as enrolled. |
| Model Reviewer | Exact binding, evaluation and lineage reads, then explicit environment-specific approval. |
| Deployment Operator | Approved immutable handoff, rollout, generation and route reads, historical rollback. New rollout also needs current model-read evidence. |
| Service Consumer | Prediction Gateway discovery and execution. Record authentication and capability discovery separately from Management business traffic. |
| Operator tooling | Authorized CLI technical-contract and reviewed-usage publication at the existing C3 rendezvous. |
| Read-only or no business capability | Inspect routes according to granted authority. Exercise unavailable and denied states before issuing business requests. |

Use the existing capability and qualification fixture definitions rather than granting permissions from a role label.

For a prediction-only root sign-in and a sign-in after explicit logout, verify the Portal landing and zero Management business-resource requests while workspace selection settles. Record Identity and capability discovery separately. Verify ordinary refresh and direct authorized job routes independently.

## Engineering and browser evidence

Run from the repository root and record the exact candidate before testing.

```sh
git rev-parse HEAD
git status --porcelain
cd frontend
npm ci --no-audit --no-fund
npm run verify:codegen
npm run typecheck
REQUIRE_BROWSER_COMPUTED_STYLE_CHECK=1 npm test
npm run build
cd ..
python3 scripts/check_boundaries.py
python3 scripts/check_docs.py
python3 scripts/update_manifest.py --check
```

Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to the approved Chromium binary and supply the approved contract bundle through `ML_CONTRACTS_DIR` as applicable. Execute backend contract tests near affected boundaries. For mounted tests, unmount and dispose the runtime in `act`, drain queued notifications and then tear down the DOM.

Record supported Playwright profiles separately with `PLAYWRIGHT_E2E_PROFILE=<profile> npm run test:e2e -- --list` from `frontend`. Run an individual profile against its enrolled fixture where available. Discovery establishes selection only. The `all` profile combines M1 and EBM Portal.

Serve built assets for synthetic browser interaction checks. Measure the landing, list, explorer, wizard and detail at the requested desktop and narrow sizes with expanded and collapsed sidebar. Record top and bottom coordinates, overflow and any intentional scroll regions. Inspect keyboard-only interaction, visible focus and scroll into view, dialogue focus containment and restoration, status and copy announcements, validation associations, disclosures, and accessible chart descriptions. Record zoom using the browser's actual page-zoom control and compare CSS viewport and device pixel ratio. Record separately any unexecuted assistive-technology review.

## Disposable runtime in order

Use the existing [C1 runner](browser-integration-spike.md) and [C2/C3 procedure](full-browser-lifecycle-acceptance.md). Run from the host at the enrolled checkout, using a fresh report path for each operation. Commands assume the documented fixtures and available loopback ports.

```sh
umask 077
PRIVATE_EVIDENCE="$(mktemp -d /tmp/ux09-qualification.XXXXXXXX)"
python scripts/run_frontend_compose_e2e.py --port 18080 --report-json "$PRIVATE_EVIDENCE/c1.json"
python -m scripts.run_ebm_public_api_e2e --check-config --report "$PRIVATE_EVIDENCE/c2-config.json"
python -m scripts.run_ebm_public_api_e2e --report "$PRIVATE_EVIDENCE/c2.json" --management-port 18010 --gateway-port 18011 --mlflow-port 5000
python -m scripts.run_ebm_full_browser_e2e --check-config --report "$PRIVATE_EVIDENCE/c3-config.json"
python -m scripts.run_ebm_full_browser_e2e --report "$PRIVATE_EVIDENCE/c3.json" --port 18080 --mlflow-port 5000
python -m scripts.run_ebm_full_browser_e2e --empty-catalog --report "$PRIVATE_EVIDENCE/c3-empty-catalog.json" --port 18080 --mlflow-port 5000
python -m scripts.run_ebm_full_browser_e2e --report "$PRIVATE_EVIDENCE/c3-repeat.json" --port 18080 --mlflow-port 5000
```

Run these sequentially. Verify scoped cleanup and release of the relevant ports, including the C2/C3 MLflow TIME-WAIT requirement, before each runtime submission. Compare independently allocated identities on a fresh repeat. C1 requires shipped browser through Nginx. C2 requires actual S01–S20 evidence. C3 requires the existing ten-Lot File Batch fixture, role transitions, real CLI publication, SQL/Gateway comparison, actual prediction, replacement and historical rollback. The empty-Catalog profile exercises Catalog without enrolled grants; live Databricks qualification needs an approved environment. Follow the [release playbook](../deployment/release-1-final-qualification-playbook.md) for the approved Catalog proxy command and hosted gates.

A successful configuration render leaves runtime at `NOT_RUN`. Keep the native C3 scenario vocabulary and separate aggregate FULL obligations. Treat absence of a required service, permission, fixture or capacity as a blocker for the affected runtime.

## Evidence and independent review

Retain command, exit status, duration, candidate, fixture/profile, attempts, contract/image identities, relevant immutable evidence and request counts. Report the original failed attempt and its mitigation distinctly. Keep observed failures, environment blockers, resource exhaustion and unresolved attribution separate. If a runtime execution starts, record container exits, OOM and resource observations where available, and cleanup of only its owned project.

Use `PASS` for a demonstrated exact result, `FAIL` for an exercised assertion failure, `BLOCKED` for a known missing prerequisite, and `NOT_RUN` for unexecuted assertions. Give each integrated case its IUX identifier and evidence path. Keep prior Dataset, Training and Model Delivery records tied to their original revision. Reproduce any correctness issue on the enrolled revision before changing production code. Include the pre-fix observed request counts, the smallest fix and the post-fix result.

Before independent review, verify the final local and remote SHA, zero commits behind master, clean tracked status and manifest validity. Check the exact authorization, recovery, observation and no-replay evidence. Keep STANDARD, FULL, SITE and production approval independent. For authorized owner dispatch, verify the chosen ref resolves to the candidate, then use `gh workflow run mvp-qualification.yml --ref "$FEATURE_REF" -f profile=FULL -f candidate="$CANDIDATE"`. Use `profile=STANDARD` for the integrated baseline. SITE uses the default branch, successful same-SHA FULL dispatch ledger and enrolled protected evidence. [Release qualification and SITE enrollment](../deployment/release-1-final-qualification-playbook.md)
