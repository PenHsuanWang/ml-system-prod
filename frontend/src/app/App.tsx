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
import { SourceManagerPage } from "../features/data-discovery/SourceManagerPage";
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
  ErrorState,
  ForbiddenState,
  LoadingState,
  NotFoundState,
  PageHeader,
  PlannedFeatureNotice,
  UnavailableState,
} from "../shared/ui";
import { LoginView } from "../shared/ui/LoginView";
import { buildShellBreadcrumbs } from "../shared/ui/shellNavigation";
import { CapabilitiesProvider, useCapabilities } from "./CapabilitiesContext";
import { resolveDefaultWorkspaceDestination } from "./defaultWorkspace";
import { evaluateRouteAccess, type DualCapabilityState } from "./routeGuard";
import {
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

interface PendingDefaultLanding {
  readonly epoch: number;
  readonly actionSeq: number;
  readonly landingFullPath: string;
}

interface SessionActionRecord {
  readonly opId: number;
  readonly epoch: number;
  readonly kind: "refresh" | "sign-out";
}

function AuthenticatedShellView(props: {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly management: ServiceProbeState;
  readonly prediction: ServiceProbeState;
  readonly restoredRoute: string | null;
  readonly restoredRouteEventId: number;
  readonly pendingDefaultLanding: PendingDefaultLanding | null;
  readonly isDefaultLandingActionCurrent: (actionSeq: number) => boolean;
  readonly onCancelDefaultLanding: () => void;
  readonly onTryConsumeDefaultLanding: (
    expected: PendingDefaultLanding,
    currentFullPath: string,
  ) => boolean;
  readonly sessionActionBusy: boolean;
  readonly sessionActionError: ApiFailure | null;
  readonly onDismissSessionError: () => void;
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
    restoredRouteEventId,
    pendingDefaultLanding,
    isDefaultLandingActionCurrent,
    onCancelDefaultLanding,
    onTryConsumeDefaultLanding,
    sessionActionBusy,
    sessionActionError,
    onDismissSessionError,
    onRefreshDiagnostics,
    onRefreshSession,
    onSignOut,
  } = props;

  const location = useLocation();
  const navigate = useNavigate();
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
    canReadModel: modelApproval.canReadModel,
  });
  const canDiscoverPrediction = capabilities.hasCapability("prediction", "prediction-discovery") &&
    !!session.principal?.permissions.some(permission => permission === "ml:predict" || permission === "ml.predict");

  const isDefaultLandingEligible =
    pendingDefaultLanding !== null &&
    session.status === "authenticated" &&
    pendingDefaultLanding.epoch === session.epoch &&
    isDefaultLandingActionCurrent(pendingDefaultLanding.actionSeq) &&
    location.fullPath === pendingDefaultLanding.landingFullPath;

  const defaultLandingDecision = isDefaultLandingEligible
    ? resolveDefaultWorkspaceDestination(capabilities)
    : null;

  // One-time capability-aware default workspace transition for root-entry sign-ins (UX02-T07 / F03).
  // Synchronously verifies auth status, session epoch, authoritative auth action sequence, and live
  // fullPath (including query parameters) before consuming at most once.
  useEffect(() => {
    if (pendingDefaultLanding === null) {
      return;
    }
    if (!isDefaultLandingEligible) {
      onCancelDefaultLanding();
      return;
    }
    if (defaultLandingDecision?.status === "resolved") {
      if (onTryConsumeDefaultLanding(pendingDefaultLanding, location.fullPath)) {
        navigate(defaultLandingDecision.target, { replace: true });
      }
    }
  }, [
    pendingDefaultLanding,
    isDefaultLandingEligible,
    location.fullPath,
    defaultLandingDecision,
    onCancelDefaultLanding,
    onTryConsumeDefaultLanding,
    navigate,
  ]);

  const match = matchApplicationRoute(location.pathname);
  const breadcrumbs = buildShellBreadcrumbs(match);
  const activeWorkspace: WorkspaceId =
    match.kind === "not_found" ? "studio" : match.route.workspace;

  const renderContent = () => {
    // Keep the root route inactive until the selected workspace has been applied.
    if (isDefaultLandingEligible) {
      return (
        <LoadingState
          message="Checking authorized workspace access..."
          testId="default-workspace-loading"
        />
      );
    }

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
      if ((match.route.id === "studio-training-recipes" || match.route.id === "studio-training-recipe") &&
          (capabilities.management.status === "available" || capabilities.management.status === "empty") &&
          hasCapabilityGrant("training", session.principal?.permissions ?? [])) {
        return <UnavailableState title="Training is unavailable"
          message="Management did not advertise training for this deployment."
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
        return <CatalogExplorerPage runtime={runtime} session={session}
          nativeOnly={capabilities.management.status === "available" &&
            capabilities.management.items.some(item => item.id === "catalog" &&
              item.method === "GET" && item.url.endsWith("/api/v1/catalog/native/providers"))} />;
      case "studio-source-manager":
        return <SourceManagerPage runtime={runtime} session={session} />;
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
      activeFullPath={location.fullPath}
      activeMatch={match}
      breadcrumbs={breadcrumbs}
      session={session}
      capabilities={capabilities}
      restoredRoute={restoredRoute}
      restoredRouteEventId={restoredRouteEventId}
      sessionActionBusy={sessionActionBusy}
      sessionActionError={sessionActionError}
      onDismissSessionError={onDismissSessionError}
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
  const [sessionActionBusy, setSessionActionBusy] = useState(false);
  const sessionActionRef = useRef<SessionActionRecord | null>(null);
  const sessionActionSeqRef = useRef(0);
  const prevSessionEpochRef = useRef(session.epoch);
  const [restoredRouteEventId, setRestoredRouteEventId] = useState(0);
  const pendingDefaultLandingRef = useRef<PendingDefaultLanding | null>(null);
  const [pendingDefaultLanding, setPendingDefaultLandingState] =
    useState<PendingDefaultLanding | null>(null);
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

  const updatePendingDefaultLanding = useCallback((next: PendingDefaultLanding | null) => {
    pendingDefaultLandingRef.current = next;
    setPendingDefaultLandingState(next);
  }, []);

  const cancelPendingDefaultLanding = useCallback(() => {
    updatePendingDefaultLanding(null);
  }, [updatePendingDefaultLanding]);

  const isDefaultLandingActionCurrent = useCallback(
    (actionSeq: number) => authNav.isCurrentAction(actionSeq),
    [authNav],
  );

  const tryConsumeDefaultLanding = useCallback(
    (expected: PendingDefaultLanding, currentFullPath: string): boolean => {
      const live = pendingDefaultLandingRef.current;
      if (
        live === null ||
        live.epoch !== expected.epoch ||
        live.actionSeq !== expected.actionSeq
      ) {
        return false;
      }
      const liveSession = runtime.sessionManager.getSnapshot();
      const liveBrowserPath =
        initialPath === undefined && typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : currentFullPath;
      const eligible =
        liveSession.status === "authenticated" &&
        liveSession.epoch === live.epoch &&
        authNav.isCurrentAction(live.actionSeq) &&
        currentFullPath === live.landingFullPath &&
        liveBrowserPath === live.landingFullPath;

      // Consume synchronously regardless of outcome so cancelled or executed intents never fire
      // twice under StrictMode or revive if a user navigates away and back.
      pendingDefaultLandingRef.current = null;
      setPendingDefaultLandingState(null);
      return eligible;
    },
    [authNav, initialPath, runtime],
  );

  const abortRef = useRef<AbortController | null>(null);

  // Fence session-scoped UI state across session epoch transitions (expiry, logout, account switch).
  useEffect(() => {
    if (prevSessionEpochRef.current !== session.epoch) {
      prevSessionEpochRef.current = session.epoch;
      if (sessionActionRef.current !== null && sessionActionRef.current.epoch !== session.epoch) {
        sessionActionRef.current = null;
        setSessionActionBusy(false);
      }
      setAuthError(null);
    }
  }, [session.epoch]);

  // Keep return-to capture consistent across anonymous navigation, in-flight auth Back/Forward,
  // session expiry, and explicit logout. Synchronously cancel pending default-landing intent if
  // session leaves authenticated, epoch/action advances, or location leaves the landing fullPath.
  useEffect(() => {
    syncAuthNavSnapshot(authNav.sync(location.fullPath, session.status));
    const pending = pendingDefaultLandingRef.current;
    if (
      pending !== null &&
      (session.status !== "authenticated" ||
        session.epoch !== pending.epoch ||
        !authNav.isCurrentAction(pending.actionSeq) ||
        location.fullPath !== pending.landingFullPath)
    ) {
      cancelPendingDefaultLanding();
    }
  }, [authNav, session.status, session.epoch, location.fullPath, syncAuthNavSnapshot, cancelPendingDefaultLanding]);

  // Synchronously cancel any pending default landing on browser Back/Forward (`popstate`) even
  // if two history events occur before React commits a render (UX02-F03).
  useEffect(() => {
    if (
      pendingDefaultLanding === null ||
      initialPath !== undefined ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    ) {
      return;
    }
    const handlePopState = () => {
      cancelPendingDefaultLanding();
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [pendingDefaultLanding, initialPath, cancelPendingDefaultLanding]);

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
    cancelPendingDefaultLanding();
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
      if (resolution.restoredRoute !== null) {
        setRestoredRouteEventId((prev) => prev + 1);
      }
      if (resolution.target === "/" && resolution.restoredRoute === null) {
        updatePendingDefaultLanding({
          epoch: postLogin.epoch,
          actionSeq,
          landingFullPath: "/",
        });
      } else {
        cancelPendingDefaultLanding();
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
    const snapshot = runtime.sessionManager.getSnapshot();
    if (snapshot.status !== "authenticated") {
      return;
    }
    if (sessionActionRef.current !== null && sessionActionRef.current.epoch === snapshot.epoch) {
      return;
    }
    const opId = (sessionActionSeqRef.current += 1);
    const initiatingEpoch = snapshot.epoch;
    sessionActionRef.current = { opId, epoch: initiatingEpoch, kind: "refresh" };
    setSessionActionBusy(true);
    setAuthError(null);
    try {
      await runtime.sessionManager.refreshPrincipal();
      await runtime.queryCache.runIfEpochCurrent(initiatingEpoch, (client) =>
        client.invalidateQueries(),
      );
    } catch (error) {
      const current = runtime.sessionManager.getSnapshot();
      if (
        sessionActionRef.current?.opId === opId &&
        current.epoch === initiatingEpoch &&
        current.status === "authenticated"
      ) {
        setAuthError(normalizeApiFailure(error, { service: "management", operationKind: "read" }));
      }
    } finally {
      if (sessionActionRef.current?.opId === opId) {
        sessionActionRef.current = null;
        setSessionActionBusy(false);
      }
    }
  };

  const handleSignOut = async () => {
    const snapshot = runtime.sessionManager.getSnapshot();
    if (
      sessionActionRef.current !== null &&
      sessionActionRef.current.kind === "sign-out" &&
      sessionActionRef.current.epoch === snapshot.epoch
    ) {
      return;
    }
    const opId = (sessionActionSeqRef.current += 1);
    const initiatingEpoch = snapshot.epoch;
    sessionActionRef.current = { opId, epoch: initiatingEpoch, kind: "sign-out" };
    cancelPendingDefaultLanding();
    setSessionActionBusy(true);
    const plan = authNav.beginSignOut(location.pathname, location.fullPath);
    setAuthError(null);
    syncAuthNavSnapshot(authNav.getSnapshot());
    if (plan.shouldNavigate) {
      navigate(plan.postLogoutPath, { replace: true });
    }
    try {
      await runtime.sessionManager.logout();
      if (!authNav.isCurrentAction(plan.actionSeq)) {
        return;
      }
    } finally {
      if (sessionActionRef.current?.opId === opId) {
        sessionActionRef.current = null;
        setSessionActionBusy(false);
      }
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
            restoredRouteEventId={restoredRouteEventId}
            pendingDefaultLanding={pendingDefaultLanding}
            isDefaultLandingActionCurrent={isDefaultLandingActionCurrent}
            onCancelDefaultLanding={cancelPendingDefaultLanding}
            onTryConsumeDefaultLanding={tryConsumeDefaultLanding}
            sessionActionBusy={sessionActionBusy}
            sessionActionError={authError}
            onDismissSessionError={() => setAuthError(null)}
            onRefreshDiagnostics={runDiagnostics}
            onRefreshSession={() => void handleRefreshSession()}
            onSignOut={() => void handleSignOut()}
          />
        </CapabilitiesProvider>
      </QueryClientProvider>
    );
  }

  return (
    <LoginView
      session={session}
      managementDiscoveryState={management.state}
      predictionDiscoveryState={prediction.state}
      pendingReturnTo={pendingReturnTo}
      tenantId={tenantId}
      username={username}
      password={password}
      authError={authError}
      canSubmitLogin={canSubmitLogin}
      onTenantIdChange={setTenantId}
      onUsernameChange={setUsername}
      onPasswordChange={setPassword}
      onSubmit={(e) => void handleSignIn(e)}
      onRetryDiscovery={runDiagnostics}
      diagnosticsContent={
        <div className="ml-grid-2 ml-login-diagnostics-grid">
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
      }
    />
  );
}

export function App(props: AppProps = {}) {
  return (
    <RouterProvider {...(props.initialPath !== undefined ? { initialPath: props.initialPath } : {})}>
      <AppContent {...props} />
    </RouterProvider>
  );
}
