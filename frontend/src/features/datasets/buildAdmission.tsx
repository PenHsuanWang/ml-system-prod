import { useLayoutEffect, useRef, useState } from "react";

import type {
  DatasetBuildJob,
  DatasetBuildRequest,
} from "../../api/management/client";
import { AppLink } from "../../app/router";
import { TransportError } from "../../api/transport/httpClient";
import { combineAbortSignals } from "../../shared/auth/cancellation";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { Button, ConfirmDialog, DiagnosticReference } from "../../shared/ui";
import {
  checkInputRefs,
  checkSnapshotReadback,
  inputTotals,
} from "./datasetBuildDomain";
import type { DatasetWorkspaceProps } from "./workspaceReads";

type AdmissionProps = DatasetWorkspaceProps & { canBuild: boolean };

export function useDatasetBuildAdmission({
  runtime,
  session,
  canBuild,
}: AdmissionProps) {
  // This hook lives in the authenticated shell, not in the builder form. Changing routes or
  // builder/inputs must leave the captured payload and key under the same controller.
  const replaying = useRef<object | null>(null);
  // Preflight evidence belongs to one uninterrupted interval of build and snapshot access.
  const currentAuthority = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const authority = canBuild ? new AbortController() : null;
    currentAuthority.current = authority;
    return () => {
      authority?.abort();
      currentAuthority.current = null;
    };
  }, [canBuild, session.epoch, session.principal?.tenant_id, session.principal?.user_id]);
  const management = runtime.managementClient;
  const mutation = useSafeMutation<DatasetBuildRequest, DatasetBuildJob>({
    session,
    queryCache: runtime.queryCache,
    service: "management",
    operation: "dataset_build.submit",
    contextKey: JSON.stringify([
      session.principal?.tenant_id,
      session.principal?.user_id,
    ]),
    executeRequest: async (payload, { signal, idempotencyKey }) => {
      const dispatchAuthority = currentAuthority.current;
      if (!dispatchAuthority || !idempotencyKey) {
        throw recoveryDenied(403);
      }
      if (replaying.current !== null) {
        // A rejected replay is not authoritative proof about original admission. Before
        // resending, recheck the original builder and every exact pinned snapshot.
        const preflight = combineAbortSignals([
          signal,
          dispatchAuthority.signal,
          AbortSignal.timeout(30_000),
        ]);
        try {
          const options = { signal: preflight.signal };
          const { data: builder } = await management.getDatasetBuilderVersion(
            payload.builder_id,
            payload.builder_version,
            options,
          );
          if (preflight.signal.aborted || checkInputRefs(builder, payload.inputs)) throw recoveryDenied();
          const details = [];
          for (const input of payload.inputs) {
            const { data } = await management.getRawSnapshot(
              input.snapshot_id,
              options,
            );
            if (preflight.signal.aborted || checkSnapshotReadback(input, data).status !== "verified")
              throw recoveryDenied();
            details.push(data);
          }
          if (preflight.signal.aborted || inputTotals(builder, details).exceedsLimit)
            throw recoveryDenied();
        } catch (error) {
          if (dispatchAuthority.signal.aborted) throw recoveryDenied(403);
          throw error;
        } finally {
          preflight.dispose();
        }
      }
      const authority = runtime.sessionManager.getSnapshot();
      if (
        signal.aborted ||
        dispatchAuthority.signal.aborted || currentAuthority.current !== dispatchAuthority ||
        authority.status !== "authenticated" ||
        authority.epoch !== session.epoch ||
        authority.principal?.tenant_id !== session.principal?.tenant_id ||
        authority.principal?.user_id !== session.principal?.user_id
      ) {
        throw recoveryDenied(403);
      }
      return management.submitDatasetBuild(payload, idempotencyKey, { signal });
    },
    extractAsyncHandle: (job) => ({
      jobId: job.job_id,
      statusUrl: job.status_url,
    }),
    invalidationTargets: [scopes.datasetBuildJobs],
  });

  const replay = async () => {
    if (
      !canBuild ||
      !mutation.requiresRecovery ||
      mutation.busy ||
      (mutation.outcome.kind === "rejected" && mutation.outcome.isIdempotencyConflict) ||
      replaying.current !== null
    )
      return;
    const token = {};
    replaying.current = token;
    try {
      await mutation.replayLastIntent();
    } finally {
      if (replaying.current === token) replaying.current = null;
    }
  };
  return { ...mutation, replay, canBuild };
}

function recoveryDenied(status = 409) {
  return new TransportError({
    kind: "http_error",
    status,
    requestId: null,
    contentType: null,
    message: "Original build admission remains unresolved.",
    errorCode: "BUILD_RECOVERY_UNVERIFIED",
  });
}

export type DatasetBuildAdmission = ReturnType<typeof useDatasetBuildAdmission>;

export function BuildAdmissionStatus({
  admission,
}: {
  admission: DatasetBuildAdmission;
}) {
  const [confirmAbandon, setConfirmAbandon] = useState(false);
  const { outcome, busy, requiresRecovery, canBuild } = admission;
  if (!canBuild)
    return requiresRecovery || busy ? (
      <p role="status">
        A build admission is retained for this session. Restore build and input
        access to recover it.
      </p>
    ) : null;
  if (busy) return <p role="status">A build admission request is in flight.</p>;
  const keyConflict =
    outcome.kind === "rejected" && outcome.isIdempotencyConflict;
  if (requiresRecovery)
    return (
      <section
        className="ml-card"
        aria-label="Unresolved dataset build admission"
      >
        <h2 className="ml-card-title">Unresolved dataset build admission</h2>
        <p>
          Recovery checks access before resending the original request with the
          same key. The original job may already exist.
        </p>
        {(outcome.kind === "rejected" || outcome.kind === "ambiguous") && (
          <DiagnosticReference
            service="management"
            operation="dataset_build.submit"
            requestId={outcome.failure.requestId}
            status={outcome.failure.status}
            code={outcome.failure.code}
          />
        )}
        {keyConflict && (
          <p>
            The backend reported a key conflict. Inspect the durable job
            collection before abandoning local recovery.
          </p>
        )}
        <div className="ml-dataset-actions">
          <AppLink to="/studio/dataset-builds" className="ml-btn">Check existing build jobs</AppLink>
          <Button
            disabled={keyConflict}
            onClick={() => void admission.replay()}
          >
            Recover original admission
          </Button>
          <Button variant="secondary" onClick={() => setConfirmAbandon(true)}>
            Review abandonment
          </Button>
        </div>
        {confirmAbandon && (
          <ConfirmDialog
            open
            title="Abandon local recovery?"
            description="This only forgets the browser's recovery intent. The original job may exist and may still run or publish. Abandoning does not cancel the job or roll back publication."
            confirmLabel="Abandon local recovery"
            onCancel={() => setConfirmAbandon(false)}
            onConfirm={() => {
              admission.resolveAmbiguousOutcome({
                kind: "abandoned_after_review",
                note: "Reviewed build admission and abandoned local recovery.",
              });
              setConfirmAbandon(false);
            }}
          />
        )}
      </section>
    );
  if (outcome.kind === "accepted_async")
    return (
      <section
        className="ml-card"
        role="status"
        data-testid="dataset-build-admitted"
      >
        <h2 className="ml-card-title">Dataset build admitted</h2>
        <p>HTTP 202 confirms durable job admission. Publication awaits a successful build.</p>
        <dl className="ml-dataset-facts">
          <div><dt>Job</dt><dd>{outcome.data.job_id}</dd></div>
          <div><dt>Target version</dt><dd>{outcome.data.dataset_id}@{outcome.data.version}</dd></div>
          <div><dt>Observed state</dt><dd>{outcome.data.state}</dd></div>
        </dl>
        <AppLink to={`/studio/dataset-builds/${outcome.data.job_id}`}>
          Open admitted build job
        </AppLink>
        <DiagnosticReference
          service="management"
          operation="dataset_build.submit"
          requestId={outcome.requestId}
          status={outcome.status}
        />
        <Button variant="secondary" onClick={admission.reset}>
          Dismiss
        </Button>
      </section>
    );
  if (outcome.kind === "rejected")
    return (
      <section className="ml-card" role="alert">
        <p>{outcome.failure.message}</p>
        <DiagnosticReference
          service="management"
          operation="dataset_build.submit"
          requestId={outcome.failure.requestId}
          status={outcome.failure.status}
          code={outcome.failure.code}
        />
        <Button variant="secondary" onClick={admission.reset}>
          Dismiss
        </Button>
      </section>
    );
  return null;
}
