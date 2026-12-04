/**
 * Root Application Shell entry composing shared SessionManager, epoch-isolated TanStack Query,
 * independent Management & Prediction Gateway capability discovery, and client-side routing
 * across Management Studio, Model Service Portal, and Platform Operations (FE-PR04).
 */

import { QueryClientProvider } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";

import { DEFAULT_PUBLIC_SERVICES_CONFIG } from "../api/config";
import type { ManagementPlatformInfo } from "../api/management/client";
import type { PredictionPlatformInfo } from "../api/prediction/client";
import { TransportError } from "../api/transport/httpClient";
import { UrlResolutionError } from "../api/transport/urlResolver";
import { ApprovedSourcesPage } from "../features/data-discovery/ApprovedSourcesPage";
import { CatalogExplorerPage } from "../features/data-discovery/CatalogExplorerPage";
import { TrainingAdmissionStatus, useTrainingAdmission } from "../features/training/trainingAdmission";
import { TrainingJobPage, TrainingJobsPage } from "../features/training/TrainingJobsPage";
import { TrainingRecipePage, TrainingRecipesPage } from "../features/training/TrainingRecipesPage";
import { DeploymentEndpointPage, DeploymentEndpointsPage, DeploymentGenerationPage, DeploymentsPage } from "../features/deployments/DeploymentPages";
import { DeploymentConfiguration } from "../features/deployments/DeploymentReview";
import { DeploymentNotice, useDeploymentMutation } from "../features/deployments/deploymentMutation";
import { ModelApprovalStatusBanner, useModelApprovalMutation } from "../features/model-registry/approvalMutation";
import { ModelBindingDetail } from "../features/model-registry/ModelBindingDetail";
import { ModelRegistryPage } from "../features/model-registry/ModelRegistryPage";
import { BuildAdmissionStatus, useDatasetBuildAdmission } from "../features/datasets/buildAdmission";
import { DatasetBuildJobPage, DatasetBuildJobsPage } from "../features/datasets/DatasetBuildJobsPage";
import { DatasetBuilderPage, DatasetBuildersPage } from "../features/datasets/DatasetBuildersPage";
import { DatasetsPage, DatasetVersionPage, DatasetVersionsPage } from "../features/datasets/DatasetsPage";
import { IngestionJobDetail } from "../features/ingestion/IngestionJobDetail";
import { IngestionJobsPage } from "../features/ingestion/IngestionJobsPage";
import { IntegrationSpikeWorkspace } from "../features/integration-spike/IntegrationSpikeWorkspace";
import {
  CapabilityStatusCard,
  PlatformOperationsPage,
  ServiceDiscoveryCard,
  type ServiceProbeState,
} from "../features/operations/PlatformOperationsPage";
import { LifecycleOverviewPage } from "../features/overview/LifecycleOverviewPage";
import {
  PortalCatalogPage,
  PortalEndpointDetailPage,
  PortalEndpointPlaygroundPage,
} from "../features/portal/PortalPages";
import { RawSnapshotDetail } from "../features/snapshots/RawSnapshotDetail";
import { RawSnapshotsPage } from "../features/snapshots/RawSnapshotsPage";
import {
  AuthNavigationController,
  type AuthNavigationSnapshot,
} from "../shared/auth/authNavigation";
import type { SessionSnapshot } from "../shared/auth/sessionManager";
import { hasCapabilityGrant } from "../shared/capabilities/capabilities";
import { normalizeApiFailure, type ApiFailure } from "../shared/errors/apiFailure";
import {
  AppShell,
  Button,
  ErrorState,
  FieldPrimitive,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  PageHeader,
  PlannedFeatureNotice,
  UnavailableState,
} from "../shared/ui";
import { CapabilitiesProvider, useCapabilities } from "./CapabilitiesContext";
import { evaluateRouteAccess, type DualCapabilityState } from "./routeGuard";
import {
  buildBreadcrumbs,
  matchApplicationRoute,
  type WorkspaceId,
} from "./routeRegistry";
import { RouterProvider, useLocation, useNavigate } from "./router";
import { createFrontendRuntime, type FrontendRuntime } from "./sessionRuntime";

const INITIAL_PROBE: ServiceProbeState = {
  state: "loading",
  httpStatus: null,
  requestId: null,
  info: null,
  errorMessage: null,
  errorKind: null,
  errorCode: null,
};

function toErrorState(error: unknown): ServiceProbeState {
  if (error instanceof TransportError) {
    return {
      state: "error",
      httpStatus: error.status,
      requestId: error.requestId,
      info: null,
      errorMessage: error.message,
      errorKind: error.kind,
      errorCode: error.errorCode,
    };
  }
  if (error instanceof UrlResolutionError) {
    return {
      state: "error",
      httpStatus: null,
      requestId: null,
      info: null,
      errorMessage: error.message,
      errorKind: error.code,
      errorCode: error.code,
    };
  }
  return {
    state: "error",
    httpStatus: null,
    requestId: null,
    info: null,
    errorMessage: "Unexpected client error",
    errorKind: "unknown",
    errorCode: null,
  };
}

function AuthenticatedShellView(props: {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly management: ServiceProbeState;
  readonly prediction: ServiceProbeState;
  readonly restoredRoute: string | null;
  readonly onRefreshDiagnostics: () => void;
  readonly onRefreshSession: () => void;
  readonly onSignOut: () => void;
}) {
  const {
    runtime,
    session,
    management,
    prediction,
    restoredRoute,
    onRefreshDiagnostics,
    onRefreshSession,
    onSignOut,
  } = props;

  const location = useLocation();
  const capabilities = useCapabilities();
  const buildAdmission = useDatasetBuildAdmission({
    runtime, session, canBuild: capabilities.hasCapability("management", "dataset-build") &&
      capabilities.hasCapability("management", "snapshot-read"),
  });
  const trainingAdmission = useTrainingAdmission({
    runtime, session, canTrain: capabilities.hasCapability("management", "training"),
  });
  const modelApproval = useModelApprovalMutation({
    runtime, session, canReadModel: capabilities.hasCapability("management", "model-registry"),
  });
  const canDeploy = capabilities.hasCapability("management", "deployment-submit");
  const deployment = useDeploymentMutation({
    runtime, session, canDeploy, canRead: canDeploy || capabilities.hasCapability("management", "deployment-read"),
  });
  const canDiscoverPrediction = capabilities.hasCapability("prediction", "prediction-discovery") &&
    !!session.principal?.permissions.some(permission => permission === "ml:predict" || permission === "ml.predict");
  const match = matchApplicationRoute(location.pathname);
  const breadcrumbs = buildBreadcrumbs(match);
  const activeWorkspace: WorkspaceId =
    match.kind === "not_found" ? "studio" : match.route.workspace;

  const renderContent = () => {
    if (match.kind === "not_found") {
      return <NotFoundState pathname={match.pathname} />;
    }

    if (match.kind === "planned") {
      return (
        <PlannedFeatureNotice
          label={match.route.label}
          pathPattern={match.route.pathPattern}
          targetWorkPackage={match.route.targetWorkPackage}
          summary={match.route.summary}
        />
      );
    }

    const access = evaluateRouteAccess(match.route, capabilities);
    if (access.decision === "loading") {
      return (
        <LoadingState
          message="Checking authorized service capabilities..."
          testId="route-guard-loading"
        />
      );
    }
    if (access.decision === "forbidden") {
      // Optional Catalog profile distinction (B2-V04): when Management capabilities succeeded
      // without advertising `catalog`, defer to CatalogExplorerPage for one authoritative
      // backend check so unmounted optional profile (404/503) stays distinct from 403.
      if (
        match.route.id === "studio-catalog" &&
        capabilities.management.status === "available" &&
        hasCapabilityGrant("catalog", session.principal?.permissions ?? [])
      ) {
        return (
          <CatalogExplorerPage
            runtime={runtime}
            session={session}
            capabilityAdvertised={false}
          />
        );
      }
      if ((match.route.id === "studio-builders" || match.route.id === "studio-builder-version") &&
          (capabilities.management.status === "available" || capabilities.management.status === "empty") &&
          session.principal?.permissions.includes("ml:dataset:manage")) {
        return <UnavailableState title="Dataset Build is unavailable"
          message="Management did not advertise Dataset Build for this deployment."
          onRetry={capabilities.refetchAll} />;
      }
      if ((match.route.id === "studio-models" || match.route.id === "studio-model-binding") &&
          (capabilities.management.status === "available" || capabilities.management.status === "empty") &&
          (session.principal?.permissions.includes("ml.model.read") ||
            session.principal?.permissions.includes("ml:model:read"))) {
        return <UnavailableState title="Model Registry & Governance is unavailable"
          message="Management did not advertise Model Registry governance discovery for this deployment."
          onRetry={capabilities.refetchAll} />;
      }
      const fallbackTo = capabilities.hasCapability("prediction", "prediction-discovery")
        ? "/portal"
        : "/operations";
      const fallbackLabel =
        fallbackTo === "/portal" ? "Open Model Service Portal" : "Go to Platform Operations";
      return (
        <ForbiddenState
          title="Route Restricted"
          message={access.reason}
          failure={access.failure}
          fallbackTo={fallbackTo}
          fallbackLabel={fallbackLabel}
        />
      );
    }
    if (access.decision === "unavailable") {
      return (
        <UnavailableState
          title={
            access.optionalProfile
              ? "Optional Capability Not Mounted"
              : "Service Temporarily Unavailable"
          }
          message={access.reason}
          failure={access.failure}
          onRetry={capabilities.refetchAll}
        />
      );
    }
    if (access.decision === "invalid") {
      return (
        <ErrorState
          title="Invalid Capability Discovery Response"
          message={access.reason}
          failure={access.failure}
          onRetry={capabilities.refetchAll}
          testId="route-guard-invalid"
        />
      );
    }

    switch (match.route.id) {
      case "root":
      case "studio-overview":
        return <LifecycleOverviewPage runtime={runtime} session={session} />;
      case "studio-catalog":
        return <CatalogExplorerPage runtime={runtime} session={session} />;
      case "studio-sources":
        return <ApprovedSourcesPage runtime={runtime} session={session} />;
      case "studio-ingestion-jobs":
        return <IngestionJobsPage runtime={runtime} session={session} />;
      case "studio-ingestion-job-detail": {
        const jobId = match.params["jobId"];
        if (!jobId) {
          return <NotFoundState pathname={location.pathname} />;
        }
        return <IngestionJobDetail runtime={runtime} session={session} jobId={jobId} />;
      }
      case "studio-snapshots":
        return <RawSnapshotsPage runtime={runtime} session={session} />;
      case "studio-snapshot-detail": {
        const snapshotId = match.params["snapshotId"];
        if (!snapshotId) {
          return <NotFoundState pathname={location.pathname} />;
        }
        return <RawSnapshotDetail runtime={runtime} session={session} snapshotId={snapshotId} />;
      }
      case "studio-datasets":
        return <DatasetsPage runtime={runtime} session={session} />;
      case "studio-dataset-versions": {
        const { datasetId } = match.params;
        return datasetId ? <DatasetVersionsPage key={datasetId} runtime={runtime} session={session} datasetId={datasetId} /> :
          <NotFoundState pathname={location.pathname} />;
      }
      case "studio-dataset-version": {
        const { datasetId, datasetVersion } = match.params;
        return datasetId && datasetVersion ?
          <DatasetVersionPage key={`${datasetId}@${datasetVersion}`} runtime={runtime} session={session} datasetId={datasetId} version={datasetVersion} /> :
          <NotFoundState pathname={location.pathname} />;
      }
      case "studio-builders":
        return <DatasetBuildersPage runtime={runtime} session={session} />;
      case "studio-builder-version": {
        const { builderId, builderVersion } = match.params;
        return builderId && builderVersion ?
          <DatasetBuilderPage key={`${builderId}@${builderVersion}`} runtime={runtime} session={session} builderId={builderId} version={builderVersion} admission={buildAdmission} /> :
          <NotFoundState pathname={location.pathname} />;
      }
      case "studio-dataset-builds":
        return <DatasetBuildJobsPage runtime={runtime} session={session} />;
      case "studio-dataset-build": {
        const { buildJobId } = match.params;
        return buildJobId ? <DatasetBuildJobPage key={buildJobId} runtime={runtime} session={session} jobId={buildJobId} /> :
          <NotFoundState pathname={location.pathname} />;
      }
      case "studio-training-recipes":
        return <TrainingRecipesPage runtime={runtime} session={session} />;
      case "studio-training-recipe": {
        const { recipeId, recipeVersion } = match.params;
        return recipeId && recipeVersion ?
          <TrainingRecipePage key={`${recipeId}@${recipeVersion}`} runtime={runtime} session={session} recipeId={recipeId} version={recipeVersion} admission={trainingAdmission} /> :
          <NotFoundState pathname={location.pathname} />;
      }
      case "studio-training-jobs":
        return <TrainingJobsPage runtime={runtime} session={session} />;
      case "studio-training-job": {
        const { trainingJobId } = match.params;
        return trainingJobId ? <TrainingJobPage key={trainingJobId} runtime={runtime} session={session} jobId={trainingJobId}
          admission={trainingAdmission} canReadModel={capabilities.hasCapability("management", "model-registry")} /> :
          <NotFoundState pathname={location.pathname} />;
      }
      case "studio-models":
        return <ModelRegistryPage runtime={runtime} session={session} />;
      case "studio-model-binding": {
        const bindingId = match.params["bindingId"];
        return bindingId ? (
          <ModelBindingDetail
            key={bindingId}
            runtime={runtime}
            session={session}
            bindingId={bindingId}
            approval={modelApproval}
          />
        ) : (
          <NotFoundState pathname={location.pathname} />
        );
      }
      case "studio-deployments":
        return <DeploymentsPage runtime={runtime} session={session} canDeploy={deployment.canDeploy} />;
      case "studio-deployment-new":
        return <DeploymentConfiguration runtime={runtime} session={session} mutation={deployment} canReadModel={modelApproval.canReadModel} />;
      case "studio-deployment-endpoints":
        return <DeploymentEndpointsPage runtime={runtime} session={session} />;
      case "studio-deployment-endpoint": {
        const endpointId = match.params["endpointId"];
        return endpointId ? <DeploymentEndpointPage key={endpointId} endpointId={endpointId} runtime={runtime} session={session}
          mutation={deployment} canDiscoverPrediction={canDiscoverPrediction} /> : <NotFoundState pathname={location.pathname} />;
      }
      case "studio-deployment": {
        const deploymentId = match.params["deploymentId"];
        return deploymentId ? <DeploymentGenerationPage key={deploymentId} deploymentId={deploymentId} runtime={runtime} session={session}
          mutation={deployment} canDiscoverPrediction={canDiscoverPrediction} /> : <NotFoundState pathname={location.pathname} />;
      }
      case "portal-catalog":
        return <PortalCatalogPage runtime={runtime} session={session} />;
      case "portal-endpoint-detail": {
        const endpointId = match.params["endpointId"];
        if (!endpointId) {
          return <NotFoundState pathname={location.pathname} />;
        }
        return (
          <PortalEndpointDetailPage
            runtime={runtime}
            session={session}
            endpointId={endpointId}
          />
        );
      }
      case "portal-endpoint-playground": {
        const endpointId = match.params["endpointId"];
        if (!endpointId) {
          return <NotFoundState pathname={location.pathname} />;
        }
        return (
          <PortalEndpointPlaygroundPage
            runtime={runtime}
            session={session}
            endpointId={endpointId}
          />
        );
      }
      case "operations-status":
      case "diagnostics":
        return (
          <PlatformOperationsPage
            session={session}
            management={management}
            prediction={prediction}
            onRefreshDiagnostics={onRefreshDiagnostics}
          />
        );
      case "spike":
        return (
          <div data-testid="spike-harness-page">
            <PageHeader
              workspaceLabel="Platform Operations"
              title="M1 Integration Spike Verification Harness"
              subtitle="Preserved FE-PR03 real-HTTP diagnostic harness covering dual-service capabilities, resource discovery, runtime prediction contracts, inference provenance, and bounded job polling."
            />
            <section data-testid="capabilities-panel" style={{ marginBottom: 16 }}>
              <div className="ml-grid-2">
                <CapabilityStatusCard
                  title="Management Capabilities"
                  testId="capabilities-management"
                  state={capabilities.management}
                />
                <CapabilityStatusCard
                  title="Prediction Gateway Capabilities"
                  testId="capabilities-prediction"
                  state={capabilities.prediction}
                />
              </div>
            </section>
            <IntegrationSpikeWorkspace
              runtime={runtime}
              session={session}
              restoredRoute={restoredRoute}
              predictionCapabilityGate={capabilities.predictionCapabilityGate}
            />
          </div>
        );
    }
  };

  return (
    <AppShell
      activeWorkspace={activeWorkspace}
      activePathname={location.pathname}
      breadcrumbs={breadcrumbs}
      session={session}
      capabilities={capabilities}
      restoredRoute={restoredRoute}
      onRefreshSession={onRefreshSession}
      onSignOut={onSignOut}
    >
      <BuildAdmissionStatus admission={buildAdmission} />
      <TrainingAdmissionStatus runtime={runtime} session={session} admission={trainingAdmission} />
      <ModelApprovalStatusBanner approval={modelApproval} activePathname={location.pathname} />
      <DeploymentNotice mutation={deployment} />
      {renderContent()}
    </AppShell>
  );
}

export interface AppProps {
  readonly runtime?: FrontendRuntime;
  /** Optional deterministic initial path for SSR/unit tests. */
  readonly initialPath?: string;
  /** Optional static capability state override for SSR/unit tests. */
  readonly capabilitiesOverride?: DualCapabilityState;
}

function AppContent(props: AppProps) {
  const { initialPath, capabilitiesOverride } = props;
  const runtimeRef = useRef<FrontendRuntime | null>(props.runtime ?? null);
  if (runtimeRef.current === null) {
    runtimeRef.current = createFrontendRuntime();
  }
  const runtime = runtimeRef.current;

  const location = useLocation();
  const navigate = useNavigate();

  const subscribeSession = useCallback(
    (cb: () => void) => runtime.sessionManager.subscribe(cb),
    [runtime],
  );
  const getSessionSnapshot = useCallback(
    () => runtime.sessionManager.getSnapshot(),
    [runtime],
  );
  const subscribeQueryCache = useCallback(
    (cb: () => void) => runtime.queryCache.subscribe(cb),
    [runtime],
  );
  const getQueryCacheSnapshot = useCallback(
    () => runtime.queryCache.getSnapshot(),
    [runtime],
  );

  const session = useSyncExternalStore(subscribeSession, getSessionSnapshot, getSessionSnapshot);
  const queryState = useSyncExternalStore(
    subscribeQueryCache,
    getQueryCacheSnapshot,
    getQueryCacheSnapshot,
  );

  const [management, setManagement] = useState<ServiceProbeState>(INITIAL_PROBE);
  const [prediction, setPrediction] = useState<ServiceProbeState>(INITIAL_PROBE);
  const [tenantId, setTenantId] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState<ApiFailure | null>(null);
  const authNavRef = useRef<AuthNavigationController | null>(null);
  if (authNavRef.current === null) {
    const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    authNavRef.current = new AuthNavigationController({
      initialFullPath: initialPath ?? location.fullPath,
      initialAuthStatus: session.status,
      config: runtime.config,
      origin,
    });
  }
  const authNav = authNavRef.current;

  const [authNavState, setAuthNavState] = useState<AuthNavigationSnapshot>(() =>
    authNav.getSnapshot(),
  );
  const pendingReturnTo = authNavState.pendingReturnTo;
  const restoredRoute = authNavState.restoredRoute;

  const syncAuthNavSnapshot = useCallback((next: AuthNavigationSnapshot) => {
    setAuthNavState((prev) =>
      prev.pendingReturnTo === next.pendingReturnTo && prev.restoredRoute === next.restoredRoute
        ? prev
        : next,
    );
  }, []);

  const abortRef = useRef<AbortController | null>(null);

  // Keep return-to capture consistent across anonymous navigation, in-flight auth Back/Forward,
  // session expiry, and explicit logout.
  useEffect(() => {
    syncAuthNavSnapshot(authNav.sync(location.fullPath, session.status));
  }, [authNav, session.status, location.fullPath, syncAuthNavSnapshot]);

  const runDiagnostics = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    runtime.sessionManager.resetIdentityDiscovery();
    setManagement(INITIAL_PROBE);
    setPrediction(INITIAL_PROBE);

    let mgmtInfo: ManagementPlatformInfo | null = null;
    let predInfo: PredictionPlatformInfo | null = null;
    let predConflictReason: string | null = null;

    const reconcileIdentity = () => {
      if (predConflictReason !== null) {
        runtime.sessionManager.markIdentityUnavailable(predConflictReason);
        return;
      }
      if (mgmtInfo) {
        try {
          runtime.sessionManager.applyIdentityDiscovery(mgmtInfo, predInfo);
        } catch {
          // Recorded on sessionManager snapshot for diagnostic display.
        }
      }
    };

    void runtime.managementClient
      .getPlatformInfo({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        mgmtInfo = res.data;
        setManagement({
          state: "connected",
          httpStatus: res.status,
          requestId: res.requestId,
          info: res.data,
          errorMessage: null,
          errorKind: null,
          errorCode: null,
        });
        reconcileIdentity();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setManagement(toErrorState(error));
        runtime.sessionManager.markIdentityUnavailable("Management platform discovery failed");
      });

    void runtime.predictionClient
      .getPlatformInfo({ signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        predInfo = res.data;
        setPrediction({
          state: "connected",
          httpStatus: res.status,
          requestId: res.requestId,
          info: res.data,
          errorMessage: null,
          errorKind: null,
          errorCode: null,
        });
        reconcileIdentity();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPrediction(toErrorState(error));
        if (
          error instanceof UrlResolutionError ||
          (error instanceof TransportError && error.kind === "role_mismatch")
        ) {
          predConflictReason =
            "Prediction Gateway advertised conflicting or untrusted discovery links";
          runtime.sessionManager.markIdentityUnavailable(predConflictReason);
        }
      });
  }, [runtime]);

  useEffect(() => {
    runDiagnostics();
    return () => {
      abortRef.current?.abort();
    };
  }, [runDiagnostics]);

  const handleSignIn = async (event: FormEvent) => {
    event.preventDefault();
    const actionSeq = authNav.beginSignIn();
    setAuthError(null);
    const submittedPassword = password;
    setPassword("");
    try {
      await runtime.sessionManager.login(
        {
          tenant_id: tenantId.trim(),
          username: username.trim(),
          password: submittedPassword,
        },
        { requireDiscoveredIdentity: true },
      );
      const postLogin = runtime.sessionManager.getSnapshot();
      const liveFullPath =
        initialPath === undefined && typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : undefined;
      const resolution = authNav.completeSignIn(actionSeq, postLogin.status, liveFullPath);
      if (resolution === null) {
        return;
      }
      if (resolution.shouldNavigate) {
        navigate(resolution.target, { replace: true });
      }
      syncAuthNavSnapshot(authNav.getSnapshot());
    } catch (error) {
      if (!authNav.isCurrentAction(actionSeq)) {
        return;
      }
      setAuthError(
        normalizeApiFailure(error, { service: "management", operationKind: "mutation" }),
      );
    }
  };

  const handleRefreshSession = async () => {
    const initiatingEpoch = runtime.sessionManager.getSnapshot().epoch;
    setAuthError(null);
    try {
      await runtime.sessionManager.refreshPrincipal();
      await runtime.queryCache.runIfEpochCurrent(initiatingEpoch, (client) =>
        client.invalidateQueries(),
      );
    } catch (error) {
      if (runtime.sessionManager.getSnapshot().epoch === initiatingEpoch) {
        setAuthError(normalizeApiFailure(error, { service: "management", operationKind: "read" }));
      }
    }
  };

  const handleSignOut = async () => {
    const plan = authNav.beginSignOut(location.pathname, location.fullPath);
    setAuthError(null);
    syncAuthNavSnapshot(authNav.getSnapshot());
    if (plan.shouldNavigate) {
      navigate(plan.postLogoutPath, { replace: true });
    }
    await runtime.sessionManager.logout();
    if (!authNav.isCurrentAction(plan.actionSeq)) {
      return;
    }
  };

  const mgmtCapabilitiesUrl =
    management.info?.service === "management" ? management.info.capabilities_url : undefined;
  const gwCapabilitiesUrl =
    prediction.info?.service === "prediction-gateway"
      ? prediction.info.capabilities_url
      : undefined;
  const canSubmitLogin =
    session.identityLinks !== null &&
    session.status !== "authenticating" &&
    session.status !== "signing-out";

  if (
    session.status === "authenticated" &&
    session.principal !== null &&
    queryState.epoch === session.epoch
  ) {
    return (
      <QueryClientProvider key={queryState.epoch} client={queryState.client}>
        <CapabilitiesProvider
          runtime={runtime}
          session={session}
          mgmtCapabilitiesUrl={mgmtCapabilitiesUrl}
          gwCapabilitiesUrl={gwCapabilitiesUrl}
          {...(capabilitiesOverride ? { initialOverride: capabilitiesOverride } : {})}
        >
          <AuthenticatedShellView
            runtime={runtime}
            session={session}
            management={management}
            prediction={prediction}
            restoredRoute={restoredRoute}
            onRefreshDiagnostics={runDiagnostics}
            onRefreshSession={() => void handleRefreshSession()}
            onSignOut={() => void handleSignOut()}
          />
        </CapabilitiesProvider>
      </QueryClientProvider>
    );
  }

  return (
    <div className="ml-shell" data-testid="unauthenticated-shell">
      <header className="ml-header">
        <div className="ml-header-left">
          <span className="ml-brand">Enterprise ML Platform</span>
        </div>
        <div className="ml-header-right">
          <Button size="sm" onClick={runDiagnostics}>
            Refresh Discovery
          </Button>
        </div>
      </header>

      <main className="ml-main" style={{ maxWidth: 920, margin: "0 auto", width: "100%" }}>
        <PageHeader
          title="Sign In"
          subtitle="Shared volatile memory-only authentication across Management Studio, Model Service Portal, and Platform Operations."
        />

        <section className="ml-card" data-testid="auth-session-panel">
          <h2 className="ml-card-title">Authentication & Session</h2>
          <dl className="ml-dl" style={{ marginBottom: 14 }}>
            <dt>Session Status</dt>
            <dd data-testid="session-status">
              <code>{session.status}</code> (epoch <code>{session.epoch}</code>)
            </dd>
            {session.lastInvalidationReason && (
              <>
                <dt>Last Invalidation</dt>
                <dd data-testid="session-invalidation-reason">
                  <code>{session.lastInvalidationReason}</code>
                </dd>
              </>
            )}
            {session.lastLogoutOutcome && (
              <>
                <dt>Last Logout Outcome</dt>
                <dd data-testid="session-logout-outcome">
                  <code>{session.lastLogoutOutcome}</code>
                </dd>
              </>
            )}
            {pendingReturnTo && (
              <>
                <dt>Pending Return Route</dt>
                <dd data-testid="pending-return-to">
                  <code>{pendingReturnTo}</code>
                </dd>
              </>
            )}
            {session.identityDiscoveryError && (
              <>
                <dt>Identity Discovery</dt>
                <dd style={{ color: "var(--ml-status-danger-fg)" }}>
                  {session.identityDiscoveryError}
                </dd>
              </>
            )}
          </dl>

          <form onSubmit={(e) => void handleSignIn(e)} data-testid="login-form" style={{ maxWidth: 420 }}>
            <FieldPrimitive id="tenant-input" label="Tenant ID" required>
              <input
                id="tenant-input"
                className="ml-input"
                data-testid="tenant-input"
                type="text"
                autoComplete="organization"
                value={tenantId}
                onChange={(e) => setTenantId(e.target.value)}
                required
              />
            </FieldPrimitive>
            <FieldPrimitive id="username-input" label="Username" required>
              <input
                id="username-input"
                className="ml-input"
                data-testid="username-input"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
              />
            </FieldPrimitive>
            <FieldPrimitive id="password-input" label="Password" required>
              <input
                id="password-input"
                className="ml-input"
                data-testid="password-input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </FieldPrimitive>

            <Button
              type="submit"
              variant="primary"
              data-testid="sign-in-button"
              disabled={!canSubmitLogin}
            >
              {session.status === "authenticating"
                ? "Signing in..."
                : session.identityLinks === null
                  ? "Identity Discovery Required"
                  : "Sign In"}
            </Button>
          </form>

          {authError && (
            <div style={{ marginTop: 12 }} data-testid="auth-error">
              <ErrorState
                title={`Auth Error (${authError.outcome}${authError.code ? ` / ${authError.code}` : ""})`}
                message={authError.message}
                failure={authError}
              />
            </div>
          )}
        </section>

        <div className="ml-grid-2">
          <ServiceDiscoveryCard
            title="Management API"
            prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.management.prefix}
            expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.management.expectedRole}
            probe={management}
          />
          <ServiceDiscoveryCard
            title="Prediction Gateway"
            prefix={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.prefix}
            expectedRole={DEFAULT_PUBLIC_SERVICES_CONFIG.prediction.expectedRole}
            probe={prediction}
          />
        </div>
      </main>
    </div>
  );
}

export function App(props: AppProps = {}) {
  return (
    <RouterProvider {...(props.initialPath !== undefined ? { initialPath: props.initialPath } : {})}>
      <AppContent {...props} />
    </RouterProvider>
  );
}
