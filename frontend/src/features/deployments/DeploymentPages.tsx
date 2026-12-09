import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { DeploymentDetail, DeploymentRecord, ManagementEndpoint } from "../../api/management/client";
import { AppLink } from "../../app/router";
import { normalizeApiFailure, type ApiFailure } from "../../shared/errors/apiFailure";
import { DEPLOYMENT_OBSERVATION_POLICY } from "../../shared/observation/jobObservation";
import { useBoundedJobObservation } from "../../shared/observation/useBoundedJobObservation";
import { buildScopedProtectedQueryKey, invalidateProtectedScopes, PROTECTED_RESOURCE_SCOPES as scopes } from "../../shared/query/queryConventions";
import { Button, DiagnosticReference, ErrorState, ForbiddenState, PageHeader, ResourceDetailLayout, ResourceTable, RoleHandoffCard } from "../../shared/ui";
import { DatasetPageControls, DatasetReadState, utc, workspacePage, type DatasetWorkspaceProps } from "../datasets/workspaceReads";
import { APPROVAL_ENVIRONMENTS } from "../model-registry/modelGovernanceDomain";
import {
  conflictsWithFixedRouteIdentity, deploymentStates, gatewayMatches, rejectDeploymentEvidence, routeMatch, sameGeneration,
  validDeploymentPage, validEndpoint, validEventPage, validManagementEndpoint,
} from "./deploymentDomain";
import { DeploymentRecovery, type DeploymentMutation } from "./deploymentMutation";
import { readDeployment, readHistory, readRoute, useDeploymentDetail, useDeploymentRead, useHistory, useRoute } from "./deploymentReads";
import { DeploymentActionReview, nextPage, RouteSummary } from "./DeploymentReview";

type DeploymentPageProps = DatasetWorkspaceProps & {
  mutation: DeploymentMutation;
  canDiscoverPrediction: boolean;
};

export function DeploymentsPage(props: DatasetWorkspaceProps & { canDeploy: boolean }) {
  const [filters, setFilters] = useState<Parameters<typeof props.runtime.managementClient.listDeployments>[0]>({});
  const [offset, setOffset] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const read = useDeploymentRead(props, { ...scopes.deployments, qualifiers: [filters?.endpoint_id ?? null, filters?.state ?? null, filters?.environment ?? null, offset] },
    async options => {
      const response = await props.runtime.managementClient.listDeployments({ ...filters, offset }, options);
      const page = workspacePage(response.data, offset);
      if (!validDeploymentPage(page.items, filters?.endpoint_id) ||
          page.items.some(row => (filters?.state && row.state !== filters.state) ||
            (filters?.environment && row.environment !== filters.environment))) rejectDeploymentEvidence(response);
      return page;
    });
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    const id = input.get("endpoint");
    if (id && !validEndpoint(id)) {
      setInvalid(true);
      return;
    }
    const state = deploymentStates.find(value => value === input.get("state"));
    const environment = APPROVAL_ENVIRONMENTS.find(value => value === input.get("environment"));
    setInvalid(false);
    setFilters({ ...(id && validEndpoint(id) ? { endpoint_id: id } : {}), ...(state ? { state } : {}), ...(environment ? { environment } : {}) });
    setOffset(0);
  }
  const page = read.view.data;
  return <>
    <PageHeader title="Deployment generations" subtitle="Inspect recorded generations and their route assignments."
      actions={<><AppLink to="/studio/deployments/endpoints">Logical endpoints</AppLink>
        {props.canDeploy && <AppLink to="/studio/deployments/new">New rollout</AppLink>}</>} />
    <form className="ml-card ml-dataset-actions" onSubmit={filter}>
      <label>Endpoint <input className="ml-input" name="endpoint" maxLength={64} /></label>
      <label>State <select className="ml-input" name="state"><option value="">All states</option>
        {deploymentStates.map(state => <option key={state}>{state}</option>)}</select></label>
      <label>Approval environment <select className="ml-input" name="environment"><option value="">All environments</option>
        {APPROVAL_ENVIRONMENTS.map(env => <option key={env}>{env}</option>)}</select></label>
      <Button type="submit" variant="secondary">Apply filters</Button>
      {invalid && <p role="alert">Enter a valid logical endpoint ID.</p>}
    </form>
    <DatasetReadState {...read} />
    {page && <GenerationTable rows={page.items} offset={offset} next={nextPage(page)} onPage={setOffset} />}
  </>;
}

function GenerationTable({ rows, offset, next, onPage }: {
  rows: readonly DeploymentRecord[]; offset: number; next: number | null; onPage: (offset: number) => void;
}) {
  return <ResourceTable caption="Recorded deployment generations" testId="deployment-generation-list" rows={rows} getRowKey={row => row.deployment_id}
    columns={[
      { key: "endpoint", header: "Endpoint", render: row => <AppLink to={`/studio/deployments/endpoints/${row.endpoint_id}`}>{row.endpoint_id}</AppLink> },
      { key: "id", header: "Generation", render: row => <AppLink to={`/studio/deployments/${row.deployment_id}`}>{row.generation} · {row.deployment_id}</AppLink> },
      { key: "model", header: "Fixed model", render: row => `${row.registered_name}@${row.model_version}` },
      { key: "state", header: "SQL state", render: row => row.state },
      { key: "assignment", header: "Assignment", render: row => row.routed ? `Routed · revision ${row.route_revision}` : "Unassigned to this generation" },
      { key: "evidence", header: "Recorded evidence", render: row => <details><summary>{row.environment} · generation evidence</summary>
        <dl>
          <dt>Resource release</dt><dd>{row.resources_released ? "Recorded" : "Unavailable"}</dd>
          <dt>Expected revision at admission</dt><dd>{row.expected_route_revision}</dd>
          <dt>Observed route revision</dt><dd>{row.route_revision}</dd>
          <dt>Spec digest</dt><dd><code className="ml-dataset-evidence">{row.spec_digest}</code></dd>
        </dl>
      </details> },
    ]}
    footer={<DatasetPageControls offset={offset} next={next} onPage={onPage} />} />;
}

export function DeploymentEndpointsPage(props: DatasetWorkspaceProps) {
  const [offset, setOffset] = useState(0);
  const read = useDeploymentRead(props, { ...scopes.managementEndpoints, qualifiers: ["list", offset] }, async options => {
    const response = await props.runtime.managementClient.listDeploymentEndpoints(offset, options);
    const page = workspacePage(response.data, offset);
    if (page.items.some((row, index) => !validManagementEndpoint(row) ||
        (index > 0 && page.items[index - 1]!.endpoint_id >= row.endpoint_id))) rejectDeploymentEvidence(response);
    return page;
  });
  const page = read.view.data;
  return <>
    <PageHeader title="Logical endpoints" actions={<AppLink to="/studio/deployments">All deployments</AppLink>} />
    <DatasetReadState {...read} />
    {page && <ResourceTable caption="Current SQL assignments" testId="deployment-endpoint-list" rows={page.items} getRowKey={row => row.endpoint_id}
      columns={[
        { key: "id", header: "Endpoint", render: row => <AppLink to={`/studio/deployments/endpoints/${row.endpoint_id}`}>{row.endpoint_id}</AppLink> },
        { key: "state", header: "Assignment state", render: row => row.route_state },
        { key: "rev", header: "Route revision", render: row => row.route_revision },
        { key: "gen", header: "Active generation", render: row => row.generation ?? "Unavailable" },
        { key: "model", header: "Routed model", render: row => row.route_state === "active" ? `${row.registered_name}@${row.model_version}` : "Unavailable" },
        { key: "readiness", header: "Runtime readiness", render: row => row.readiness },
      ]} footer={<DatasetPageControls offset={offset} next={nextPage(page)} onPage={setOffset} />} />}
  </>;
}

export function DeploymentEndpointPage(props: DeploymentPageProps & { endpointId: string }) {
  const { endpointId, mutation } = props;
  const [offset, setOffset] = useState(0);
  const assignment = useRoute(props, endpointId);
  const history = useHistory(props, endpointId, offset);
  const page = history.view.data?.record;
  const route = assignment.view.data?.record;
  const recovery = mutation.recovery?.intent.endpointId === endpointId ? mutation.recovery : null;
  return <>
    <PageHeader title={`Endpoint ${endpointId}`} actions={<AppLink to="/studio/deployments/endpoints">All endpoints</AppLink>} />
    <section className="ml-card">
      <h2>Current route assignment</h2>
      <Button variant="secondary" onClick={() => { assignment.refresh(); history.refresh(); }}>Refresh assignment and history</Button>
      <DatasetReadState {...assignment} />
      {route && <RouteSummary route={route} />}
    </section>
    {recovery && <DeploymentRecovery key={JSON.stringify(recovery.intent)} {...props} pending={recovery} mutation={mutation} />}
    <h2>Generation history</h2>
    <p>Select a generation to inspect it or review a rollback to its historical binding and approval.</p>
    <DatasetReadState {...history} />
    {page && <GenerationTable rows={page.items} offset={offset} next={nextPage(page)} onPage={setOffset} />}
  </>;
}

interface DeploymentObservation extends DeploymentDetail {
  readonly route: ManagementEndpoint;
}

const observationPolicy = {
  ...DEPLOYMENT_OBSERVATION_POLICY,
  getResourceId: (detail: DeploymentObservation) => detail.deployment_id,
  getState: (detail: DeploymentObservation) => detail.state,
  getPhase: () => null,
  getStatusUrl: () => undefined,
  getRevision: (detail: DeploymentObservation) => detail.route.route_revision,
  getAttemptId: (detail: DeploymentObservation) => String(detail.generation),
  isResultAvailable: (detail: DeploymentObservation) => routeMatch(detail, detail.route) === "matched",
};

export function DeploymentGenerationPage(props: DeploymentPageProps & { deploymentId: string }) {
  const { deploymentId, runtime, session, mutation } = props;
  const exact = useDeploymentDetail(props, deploymentId, mutation.canRead);
  const queryClient = useQueryClient();
  const [started, setStarted] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [routeFailure, setRouteFailure] = useState<ApiFailure | null>(null);
  const [rollback, setRollback] = useState(false);
  const pinned = useRef<DeploymentDetail | null>(null);
  const observed = useBoundedJobObservation<DeploymentObservation>({
    session, resourceId: deploymentId, service: "management", resourceKey: scopes.deploymentStatus.resource,
    policy: observationPolicy, autoStart: false,
    readStatus: async ({ signal, timeoutMs }) => {
      const options = { signal, timeoutMs };
      let source: "deployment" | "route" = "deployment";
      try {
        const response = await readDeployment(props, deploymentId, options);
        if (pinned.current && !sameGeneration(response.data, pinned.current)) rejectDeploymentEvidence(response);
        source = "route";
        const { data: route } = await readRoute(props, response.data.endpoint_id, options);
        if (!signal.aborted) {
          setRouteFailure(null);
          setFresh(true);
        }
        return { ...response, data: { ...response.data, route } };
      } catch (error) {
        if (!signal.aborted) {
          setFresh(false);
          setRouteFailure(source === "route" ? normalizeApiFailure(error, { service: "management", operationKind: "read" }) : null);
        }
        // The shared observer owns the read budget, authorization loss and Retry-After.
        throw error;
      }
    },
  });
  const display = started ? fresh && mutation.canRead && !observed.failure && !observed.suppressProtectedState ? observed.detail : null : exact.view.data;
  // The shared observer suppresses errors after a local budget stop. Retain the route
  // diagnostic if its Retry-After forced that stop so the operator can see the cause.
  const failure = mutation.canRead ? observed.failure ??
    (observed.stopReason === "observation_budget_elapsed" ? routeFailure : null) : null;
  useEffect(() => { if (!mutation.canRead) observed.stop(); }, [mutation.canRead, observed.stop]);
  // Re-open a settled observation with fresh data, rather than letting cached ACTIVE stop it.
  async function start() {
    if (!pinned.current) pinned.current = exact.view.data;
    if (!pinned.current) return;
    setStarted(true);
    setFresh(false);
    setRouteFailure(null);
    setRollback(false);
    await queryClient.resetQueries({
      queryKey: buildScopedProtectedQueryKey(session, { ...scopes.deploymentStatus, qualifiers: [deploymentId] }), exact: true,
    });
    if (runtime.sessionManager.getSnapshot().epoch === session.epoch) observed.resume();
  }

  async function refreshStatus() {
    if (!mutation.canRead || observed.isFetching) return;
    if (!pinned.current) pinned.current = exact.view.data;
    if (!pinned.current) return;
    setStarted(true);
    setFresh(false);
    setRollback(false);
    await observed.refresh();
  }

  return <>
    <PageHeader title="Deployment generation" actions={<AppLink to="/studio/deployments">All deployments</AppLink>} />
    {!mutation.canRead ? <ForbiddenState title="Access restricted" message="Current deployment read authority is required." /> : !started && <DatasetReadState {...exact} />}
    <section className="ml-card" data-testid="deployment-observation">
      <h2>Bounded SQL observation</h2>
      <p>Stopping observation leaves the rollout running.</p>
      {observed.observing ? <Button variant="secondary" onClick={observed.stop}>Stop observing</Button> :
        <Button disabled={!mutation.canRead || (!pinned.current && !exact.view.data)} onClick={() => void start()}>{started ? "Resume observation" : "Start observing"}</Button>}
      {started && !observed.observing && <Button variant="secondary" disabled={!mutation.canRead || observed.isFetching}
        onClick={() => void refreshStatus()}>Refresh status once</Button>}
      {observed.isFetching && <p role="status">Reading deployment status…</p>}
      {observed.stopReason === "observation_budget_elapsed" && <p>Observation budget elapsed. Resume to check current SQL state.</p>}
      {failure && <ErrorState title={routeFailure ? "Route observation unavailable" : "Deployment status unavailable"}
        message={failure.message} failure={failure} />}
      {failure?.retryAfterSeconds != null && <p>Service requested a delay of {failure.retryAfterSeconds} seconds before retrying.</p>}
      {display && <DiagnosticReference service="management" operation="deployment.status" requestId={observed.requestId} observedAtIso={observed.lastObservedIso} />}
    </section>
    {display && <>
      <ResourceDetailLayout title="Fixed generation" testId="deployment-generation-summary" metadata={[
        { label: "Deployment", value: display.deployment_id },
        { label: "Generation", value: display.generation, testId: "deployment-generation" },
        { label: "Endpoint", value: <AppLink to={`/studio/deployments/endpoints/${display.endpoint_id}`}>{display.endpoint_id}</AppLink> },
        { label: "SQL state", value: display.state, testId: "deployment-state" },
        { label: "Desired state", value: display.desired_state },
        { label: "Persisted observed state", value: display.observed_state },
        { label: "Binding", value: display.model_binding_id },
        { label: "Approval", value: display.approval_id },
      ]} />
      <DeploymentProof {...props} key={display.endpoint_id} detail={display}
        observationRevision={started ? observed.detail?.route?.route_revision ?? null : null} />
      <DeploymentAudit {...props} id={display.deployment_id} />
      {mutation.canDeploy && <>
        <Button variant="secondary" disabled={mutation.blocked} onClick={() => setRollback(value => !value)}>
          {rollback ? "Close rollback review" : "Use this generation as rollback target"}
        </Button>
        {rollback && <DeploymentActionReview {...props} endpoint={display.endpoint_id}
          source={{ kind: "rollback", target: display, readCurrent: () => exact.current() &&
            !!exact.view.data && sameGeneration(display, exact.view.data) && !observed.isFetching }} />}
      </>}
    </>}
  </>;
}

function DeploymentAudit(props: DatasetWorkspaceProps & { id: string }) {
  const [offset, setOffset] = useState(0);
  const read = useDeploymentRead(props, { ...scopes.deploymentEvents, qualifiers: [props.id, offset] }, async options => {
    const response = await props.runtime.managementClient.listDeploymentEvents(props.id, offset, options);
    const page = workspacePage(response.data, offset);
    if (!validEventPage(page.items, props.id)) rejectDeploymentEvidence(response);
    return page;
  });
  const page = read.view.data;
  return <section className="ml-card">
    <h2>Persisted audit evidence</h2>
    <p>Management publishes recorded creation events. Controller transitions have no public audit records.</p>
    <DatasetReadState {...read} />
    {page && <ResourceTable caption="Deployment creation events" rows={page.items} getRowKey={row => row.event_id}
      columns={[
        { key: "id", header: "Event ID", render: row => row.event_id },
        { key: "action", header: "Action", render: row => row.action },
        { key: "at", header: "Recorded UTC", render: row => utc(row.created_at) },
      ]} footer={<DatasetPageControls offset={offset} next={nextPage(page)} onPage={setOffset} />} />}
  </section>;
}

function DeploymentProof(props: DeploymentPageProps & { detail: DeploymentDetail; observationRevision: number | null }) {
  const { detail, runtime, session, observationRevision } = props;
  const endpoint = detail.endpoint_id;
  // Independent authorized read, keyed by observed lifecycle evidence so ACTIVE triggers a fresh SQL check.
  const routeRead = useDeploymentRead(props, {
    ...scopes.managementEndpoints, qualifiers: [endpoint, "proof", detail.deployment_id, detail.state, observationRevision],
  }, async options => (await readRoute(props, endpoint, options)).data);
  const history = useDeploymentRead(props, {
    ...scopes.deploymentHistory, qualifiers: [endpoint, "proof", detail.deployment_id, detail.state, observationRevision],
  }, options => readHistory(props, endpoint, 0, options));
  const route = routeRead.view.data;
  const page = history.view.data;
  const recorded = page?.items.find(row => row.deployment_id === detail.deployment_id || row.generation === detail.generation);
  const governance = props.mutation.lastAccepted?.accepted?.deployment_id === detail.deployment_id
    ? props.mutation.lastAccepted.intent.governance : undefined;
  const governanceConflicts = !!(route?.route_state === "active" && route.deployment_id === detail.deployment_id && governance &&
    (governance.binding.manifest_digest !== route.manifest_digest ||
      governance.binding.registered_name !== route.registered_name || governance.binding.model_version !== route.model_version ||
      governance.approval.environment !== route.environment));
  const conflict = governanceConflicts || conflictsWithFixedRouteIdentity(detail, route, recorded);
  const match = routeMatch(detail, route, recorded);
  const currentMatch = match === "matched" && !!route && routeRead.current() && history.current() && !conflict;
  const resolvesConflict = currentMatch && !!recorded;
  const conflicts = props.mutation.contradictions.routeIdentities;
  const retainedConflict = (conflicts.has(detail.deployment_id) || conflict) && !resolvesConflict;
  useEffect(() => {
    if (conflict) conflicts.add(detail.deployment_id);
    if (resolvesConflict) conflicts.delete(detail.deployment_id);
  }, [conflict, conflicts, detail.deployment_id, resolvesConflict]);
  const verified = currentMatch && !retainedConflict;
  const gateway = useDeploymentRead(props, {
    ...scopes.endpointDetail, qualifiers: [endpoint, "requalification", detail.deployment_id, verified ? route.route_revision : null],
  }, options => runtime.predictionClient.getEndpointDetail(endpoint, options).then(response => response.data),
  props.canDiscoverPrediction && verified);
  const crossService = verified && !!gateway.view.data && gateway.current() && gatewayMatches(route, gateway.view.data);
  const invalidated = useRef<number | null>(null);
  useEffect(() => {
    if (!verified || !session.principal || invalidated.current === route.route_revision || !props.canDiscoverPrediction) return;
    invalidated.current = route.route_revision;
    void invalidateProtectedScopes({
      queryCache: runtime.queryCache, initiatingEpoch: session.epoch, principal: session.principal,
      targets: [scopes.portalEndpoints, { ...scopes.endpointDetail, qualifiers: [endpoint] }],
    });
  }, [verified, route, runtime.queryCache, session, endpoint, props.canDiscoverPrediction]);
  const portal = `/portal/endpoints/${endpoint}?deployment=${detail.deployment_id}&generation=${detail.generation}`;
  return <section className="ml-card">
    <h2>Route and prediction evidence</h2>
    <Button variant="secondary" onClick={() => { routeRead.refresh(); history.refresh(); }}>Refresh SQL route evidence</Button>
    <DatasetReadState {...routeRead} />
    <DatasetReadState {...history} />
    {route && <RouteSummary route={route} />}
    <p data-testid="deployment-route-verification">{retainedConflict ? "Fixed deployment identity conflict. Read matching SQL route and generation history to continue."
      : verified ? "Matching active SQL route" : match === "matched" ? "Waiting for current SQL readback" : match}</p>
    {!props.canDiscoverPrediction && <p>Prediction Gateway discovery requires separate authorization.</p>}
    {verified && props.canDiscoverPrediction && <>
      <Button variant="secondary" onClick={gateway.refresh}>Refresh Gateway discovery</Button>
      <DatasetReadState {...gateway} />
      {gateway.view.data && <p data-testid="deployment-gateway-verification">{crossService
        ? "Matching Gateway discovery · runtime readiness unknown"
        : "Gateway and Management observations disagree. Refresh both before requalification."} Gateway reports deployment {gateway.view.data.deployment_id},
        generation {gateway.view.data.generation}, revision {gateway.view.data.route_revision}.</p>}
    </>}
    {crossService && <div onClickCapture={event => {
      if (!routeRead.current() || !history.current() || !gateway.current()) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}><RoleHandoffCard title="Prediction Portal handoff" targetRoleLabel="Service Consumer"
      key={JSON.stringify([session.epoch, session.principal?.tenant_id, session.principal?.user_id, endpoint,
        detail.deployment_id, detail.generation, detail.model_binding_id, route.manifest_digest, route.route_revision])}
      nextStepDescription="The Portal re-reads the endpoint and shows the provenance of any explicit prediction. Discovery alone leaves runtime readiness unknown."
      resources={[{ kind: "prediction_endpoint", endpoint_id: endpoint, generation: detail.generation }]}
      destinationUrl={portal} destinationLabel="Inspect current endpoint in Prediction Portal" testId="deployment-portal-handoff" /></div>}
  </section>;
}
