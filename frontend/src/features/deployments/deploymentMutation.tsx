import { useEffect, useMemo, useRef, useState } from "react";
import type { DeploymentAccepted } from "../../api/management/client";
import { TransportError, type JsonResponse } from "../../api/transport/httpClient";
import { AppLink } from "../../app/router";
import { useSafeMutation } from "../../shared/mutation/useSafeMutation";
import { invalidateProtectedScopes, PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { executeReadWithRetry } from "../../shared/retry/retryPolicy";
import { Button, ConfirmDialog, DiagnosticReference, ResourceTable } from "../../shared/ui";
import { DatasetPageControls, DatasetReadState, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { hasDeploymentReadPermission, hasDeployPermission, matchesAdmission, rejectDeploymentEvidence, sameAuthority, validAdmission, type DeploymentIntent } from "./deploymentDomain";
import { readDeployment, readHistory, useDeploymentDetail, useDeploymentRead } from "./deploymentReads";

type PendingDeployment = {
  readonly intent: DeploymentIntent;
  readonly accepted?: DeploymentAccepted;
  readonly requestId?: string | null;
};

export function useDeploymentMutation(props: DatasetWorkspaceProps & { canRead: boolean; canDeploy: boolean; canReadModel: boolean }) {
  const { runtime, session } = props;
  const canRead = props.canRead && hasDeploymentReadPermission(session);
  const canDeploy = props.canDeploy && hasDeployPermission(session);
  const capabilities = useRef({ canRead, canDeploy, canReadModel: props.canReadModel });
  capabilities.current = { canRead, canDeploy, canReadModel: props.canReadModel };
  const outstanding = useRef<DeploymentIntent | null>(null);
  // Keep only conflict markers across navigation within the authenticated authority.
  const contradictions = useMemo(() => ({
    governanceDatasets: new Set<string>(), routeIdentities: new Set<string>(),
  }), [session.epoch, session.principal?.tenant_id, session.principal?.user_id]);
  const [pending, setPending] = useState<PendingDeployment | null>(null);
  const [lastAccepted, setLastAccepted] = useState<PendingDeployment | null>(null);
  useEffect(() => {
    outstanding.current = null;
    setPending(null);
    setLastAccepted(null);
  }, [session.epoch, session.principal?.tenant_id, session.principal?.user_id]);

  async function execute(intent: DeploymentIntent, { signal }: { signal: AbortSignal }): Promise<JsonResponse<DeploymentAccepted>> {
    const ownedIntent = outstanding.current;
    const authority = runtime.sessionManager.getSnapshot();
    if (!ownedIntent || signal.aborted || !sameAuthority(authority, intent) || !hasDeployPermission(authority) ||
        (intent.kind === "create" && (!capabilities.current.canReadModel || !authority.principal?.permissions.some(permission =>
          permission === "ml:model:read" || permission === "ml.model.read"))) ||
        !capabilities.current.canRead || !capabilities.current.canDeploy) {
      throw new TransportError({
        kind: "http_error", status: 403, message: "Current deployment permission is required.",
        requestId: null, contentType: null, errorCode: "DEPLOY_ACCESS_REQUIRED",
      });
    }
    const client = runtime.managementClient;
    const response = intent.kind === "rollback"
      ? await client.rollbackDeployment(intent.historicalId!, { signal })
      : await client.deploy({ endpoint_id: intent.endpointId, model_binding_id: intent.bindingId, approval_id: intent.approvalId }, { signal });
    if (!validAdmission(response, intent)) rejectDeploymentEvidence(response, "The admission acknowledgement could not be verified. Inspect authorized history.");
    if (signal.aborted || outstanding.current !== ownedIntent || !sameAuthority(runtime.sessionManager.getSnapshot(), intent)) return response;
    // The shared controller dispatches a clone. Recovery retains the shell's original intent identity.
    setPending({ intent: ownedIntent, accepted: response.data, requestId: response.requestId });
    // The known admission changes these collections even if its exact readback fails.
    void invalidateProtectedScopes({
      queryCache: runtime.queryCache, initiatingEpoch: intent.epoch, principal: authority.principal!,
      targets: [scopes.deployments, scopes.managementEndpoints, { ...scopes.deploymentHistory, qualifiers: [intent.endpointId] }],
    });
    try {
      const detail = await executeReadWithRetry(
        (_attempt, budget) => readDeployment(props, response.data.deployment_id, {
          signal: budget.signal, timeoutMs: budget.remainingMs,
        }),
        { service: "management", signal },
      );
      if (!matchesAdmission(detail.data, response.data, intent)) {
        rejectDeploymentEvidence(detail, "The deployment generation did not match the reviewed intent.");
      }
    } catch {
      rejectDeploymentEvidence(response, "HTTP 202 supplied a generation, but exact identity readback was unavailable or inconsistent.");
    }
    return response;
  }

  // The operations have separate fixed policies, with one synchronous lock and intent across both.
  const options = {
    session, queryCache: runtime.queryCache, service: "management" as const,
    contextKey: JSON.stringify([session.principal?.tenant_id, session.principal?.user_id]),
    executeRequest: execute,
    extractAsyncHandle: (data: DeploymentAccepted) => ({ jobId: data.deployment_id, statusUrl: null }),
  };
  const create = useSafeMutation<DeploymentIntent, DeploymentAccepted>({ ...options, operation: "deployment.create" });
  const rollback = useSafeMutation<DeploymentIntent, DeploymentAccepted>({ ...options, operation: "deployment.rollback" });
  const active = pending?.intent.kind === "rollback" ? rollback : create;
  const isCurrent = pending !== null && sameAuthority(session, pending.intent);

  async function submit(intent: DeploymentIntent) {
    if (outstanding.current || !sameAuthority(runtime.sessionManager.getSnapshot(), intent) || !canRead || !canDeploy) return;
    outstanding.current = intent;
    setLastAccepted(null);
    setPending({ intent });
    const controller = intent.kind === "create" ? create : rollback;
    const outcome = await controller.submit(intent);
    if (outstanding.current !== intent || !sameAuthority(runtime.sessionManager.getSnapshot(), intent)) return;
    if (outcome?.kind === "ambiguous") return;
    if (outcome?.kind === "accepted_async") {
      setLastAccepted({ intent, accepted: outcome.data, requestId: outcome.requestId });
    }
    outstanding.current = null;
  }

  function closeRecovery(intent: DeploymentIntent) {
    const authority = runtime.sessionManager.getSnapshot();
    if (outstanding.current !== intent || !sameAuthority(authority, intent) || !hasDeploymentReadPermission(authority) ||
        !capabilities.current.canRead || !active.requiresRecovery) return;
    if (active.resolveAmbiguousOutcome({ kind: "abandoned_after_review", note: "Reviewed current authorized endpoint history." })) {
      outstanding.current = null;
      setPending(null);
    }
  }

  return {
    canRead, canDeploy, contradictions, busy: create.busy || rollback.busy,
    blocked: create.busy || rollback.busy || create.requiresRecovery || rollback.requiresRecovery,
    recovery: isCurrent && active.requiresRecovery ? {
      ...pending, requestId: pending.requestId ?? (active.outcome.kind === "ambiguous" ? active.outcome.failure.requestId : null),
    } : null,
    failure: isCurrent && active.outcome.kind === "rejected" ? active.outcome.failure : null,
    lastAccepted: lastAccepted && sameAuthority(session, lastAccepted.intent) ? lastAccepted : null,
    submit, closeRecovery,
  };
}

export type DeploymentMutation = ReturnType<typeof useDeploymentMutation>;

export function DeploymentNotice(props: { mutation: DeploymentMutation }) {
  const { mutation } = props;
  if (mutation.busy) return <p role="status">Submitting and verifying deployment admission…</p>;
  if (!mutation.canRead) return null;
  if (mutation.recovery) return <section className="ml-card" role="status" data-testid="deployment-recovery-notice">
    <p>{mutation.recovery.accepted
      ? "HTTP 202 returned a generation. Exact identity readback is outstanding."
      : "Deployment admission is unresolved."} Competing rollout and rollback requests are blocked.</p>
    <AppLink to={`/studio/deployments/endpoints/${mutation.recovery.intent.endpointId}`}>Review endpoint history</AppLink>
    <DiagnosticReference requestId={mutation.recovery.requestId} />
  </section>;
  if (mutation.failure) return <section className="ml-card" role="alert">
    <p>{mutation.failure.message}</p>
    <DiagnosticReference service="management" requestId={mutation.failure.requestId} code={mutation.failure.code} status={mutation.failure.status} />
  </section>;
  if (mutation.lastAccepted?.accepted) return <section className="ml-card" data-testid="deployment-admitted">
    <p>HTTP 202 admitted generation {mutation.lastAccepted.accepted.generation}. Exact identity readback matched.</p>
    <AppLink to={`/studio/deployments/${mutation.lastAccepted.accepted.deployment_id}`}>Observe admitted generation</AppLink>
    <DiagnosticReference requestId={mutation.lastAccepted.requestId} />
  </section>;
  return null;
}

export function DeploymentRecovery(props: DatasetWorkspaceProps & { pending: PendingDeployment; mutation: DeploymentMutation }) {
  const { intent, accepted } = props.pending;
  const [offset, setOffset] = useState(0);
  const historyRevision = useRef(0);
  const [review, setReview] = useState<{ response: symbol; intent: DeploymentIntent; revision: number } | null>(null);
  const read = useDeploymentRead(props, { ...scopes.deploymentHistory, qualifiers: [intent.endpointId, "recovery", offset] },
    async options => ({ page: await readHistory(props, intent.endpointId, offset, options), response: Symbol() }), props.mutation.canRead);
  const exact = useDeploymentDetail(props, accepted?.deployment_id ?? "", !!accepted && props.mutation.canRead);
  const evidence = read.view.data;
  const exactMatches = accepted && exact.view.data && matchesAdmission(exact.view.data, accepted, intent);
  const open = review !== null && review.revision === historyRevision.current && evidence !== null && review.response === evidence.response &&
    review.intent === intent && sameAuthority(props.session, intent) && read.current();
  useEffect(() => { if (!open) setReview(null); }, [open]);
  function discardReview() {
    historyRevision.current++;
    setReview(null);
  }
  return <section className="ml-card" data-testid="deployment-recovery">
    <h2>Review unresolved {intent.kind === "rollback" ? "rollback" : "rollout"}</h2>
    <p>Review authorized history for {intent.endpointId}, binding {intent.bindingId}, approval {intent.approvalId}.</p>
    {accepted && <>
      <p>Reported HTTP 202 generation {accepted.generation} · {accepted.deployment_id}</p>
      <DatasetReadState {...exact} />
      {exactMatches ? <AppLink to={`/studio/deployments/${accepted.deployment_id}`}>Inspect exact admitted generation</AppLink> :
        exact.view.data && <p role="alert">The exact generation conflicts with the reviewed intent.</p>}
    </>}
    <Button variant="secondary" onClick={() => { discardReview(); read.refresh(); if (accepted) exact.refresh(); }}>Refresh recovery history</Button>
    <DatasetReadState {...read} />
    {evidence && <>
      <p>History candidates can belong to another operator. An empty or nonmatching page leaves the original outcome unknown.</p>
      <ResourceTable caption="Recovery history" rows={evidence.page.items} getRowKey={row => row.deployment_id}
        columns={[
          { key: "id", header: "Deployment", render: row => row.deployment_id },
          { key: "generation", header: "Generation", render: row => row.generation },
          { key: "state", header: "SQL state", render: row => row.state },
          { key: "evidence", header: "About this intent", render: row => intent.knownIds.includes(row.deployment_id)
            ? "Observed before submission" : row.model_binding_id === intent.bindingId && row.approval_id === intent.approvalId
              ? "Matching candidate · attribution unverified" : "Different binding or approval" },
        ]}
        footer={<DatasetPageControls offset={offset} next={evidence.page.continuation.kind === "offset" ? evidence.page.continuation.nextOffset : null}
          onPage={next => { discardReview(); setOffset(next); }} />} />
      <Button variant="secondary" onClick={() => {
        if (read.current()) setReview({ response: evidence.response, intent, revision: historyRevision.current });
      }}>Review local recovery closure</Button>
    </>}
    <ConfirmDialog open={open} title="Close local deployment recovery?"
      description="Closure sends no request and leaves deployments and approvals intact. It leaves the original outcome and attribution unresolved by this review."
      confirmLabel="Close recovery" onCancel={discardReview} onConfirm={() => {
        if (open && review?.revision === historyRevision.current && read.current()) props.mutation.closeRecovery(intent);
        discardReview();
      }} />
  </section>;
}
