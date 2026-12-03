/**
 * Domain-parameterized bounded job observation policy, state classification, visibility guard,
 * and timeline accumulation (FE05-T01).
 *
 * Verified directly against backend domain contracts:
 * - Training Jobs (`src/domain/training/models.py`):
 *     Terminal: SUCCEEDED, FAILED, CANCELLED (cancel supported)
 *     Nonterminal: ACCEPTED, QUEUED, RUNNING, RETRY_WAIT, CANCEL_REQUESTED, NEEDS_RECONCILIATION
 * - Ingestion Jobs (`src/api/ingestion/routers.py`):
 *     Terminal: PUBLISHED, FAILED, CANCELLED (cancel supported; snapshot_id does NOT prove publication)
 *     Nonterminal: QUEUED, ACQUIRING, VALIDATING, PUBLISHING, RETRY_WAIT, NEEDS_RECONCILIATION
 * - Dataset Build Jobs (`src/domain/datasets/build_jobs.py`):
 *     Terminal: SUCCEEDED, FAILED (cancel NOT supported)
 *     Nonterminal: QUEUED, RUNNING
 * - Deployment Operations (`src/api/governance_discovery.py`):
 *     Settled/Terminal: ACTIVE, RETIRED, FAILED (cancel NOT supported; rollback is explicit mutation)
 *     Transitional/Nonterminal: REQUESTED, VALIDATING, STARTING, WARMING, READY, ACTIVATING, RECONCILING, RETIRING
 *
 * Stopping local observation or exhausting the local budget NEVER cancels any backend job
 * and NEVER represents timeout as backend job failure.
 */

import type { ApiFailure } from "../errors/apiFailure";

export const DEFAULT_OBSERVATION_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_OBSERVATION_BUDGET_MS = 120_000;

/** Local sentinel indicating observation stopped because the local budget elapsed (not job failure). */
export class ObservationBudgetExceededError extends Error {
  readonly code = "OBSERVATION_BUDGET_ELAPSED";
  readonly budgetMs: number;

  constructor(budgetMs: number) {
    super(
      `Local observation budget (${budgetMs}ms) elapsed; backend job was not cancelled and has not failed.`,
    );
    this.name = "ObservationBudgetExceededError";
    this.budgetMs = budgetMs;
  }
}

/** Local sentinel indicating the user stopped observing locally (not a backend error or cancel). */
export class ObservationStoppedError extends Error {
  readonly code = "OBSERVATION_STOPPED";

  constructor() {
    super("Local job observation stopped by user; backend job was not cancelled.");
    this.name = "ObservationStoppedError";
  }
}

export type ObservationStopReason =
  | "terminal_state"
  | "unknown_state"
  | "observation_budget_elapsed"
  | "auth_or_access_denied"
  | "not_found"
  | "user_stopped"
  | "session_ended";

export interface ObservationTimingOptions {
  readonly intervalMs?: number | undefined;
  readonly maxObservationMs?: number | undefined;
}

export type ObservationStateKind = "terminal" | "nonterminal" | "unknown";

export interface JobObservationPolicy<TDetail> {
  readonly domain: string;
  readonly terminalStates: readonly string[];
  readonly nonterminalStates: readonly string[];
  readonly supportsCancellation: boolean;
  /** Stop fail-closed if backend returns an unrecognized state string. */
  readonly stopOnUnknownState: boolean;
  readonly defaultPollIntervalMs: number;
  readonly defaultObservationBudgetMs: number;
  readonly getResourceId: (detail: TDetail) => string;
  readonly getState: (detail: TDetail) => string;
  readonly getPhase?: ((detail: TDetail) => string | null) | undefined;
  readonly getRevision?: ((detail: TDetail) => number | string | null) | undefined;
  readonly getAttemptId?: ((detail: TDetail) => string | null) | undefined;
  readonly getStatusUrl?: ((detail: TDetail) => string | undefined) | undefined;
  /** True only when authoritative backend state confirms published result availability. */
  readonly isResultAvailable?: ((detail: TDetail) => boolean) | undefined;
}

export function classifyObservationState<TDetail>(
  policy: JobObservationPolicy<TDetail>,
  state: string,
): ObservationStateKind {
  if (policy.terminalStates.includes(state)) {
    return "terminal";
  }
  if (policy.nonterminalStates.includes(state)) {
    return "nonterminal";
  }
  return "unknown";
}

export function computeRemainingObservationMs(
  observationStartedAtMs: number,
  maxObservationMs: number = DEFAULT_OBSERVATION_BUDGET_MS,
  nowMs: number = Date.now(),
): number {
  return Math.max(0, maxObservationMs - Math.max(0, nowMs - observationStartedAtMs));
}

export type BoundedObservationDecision =
  | { readonly continuePolling: true; readonly nextDelayMs: number }
  | { readonly continuePolling: false; readonly reason: ObservationStopReason };

/**
 * Evaluate whether a non-overlapping domain job observer should schedule another status read.
 * Stops cleanly for terminal states, unrecognized states (when `stopOnUnknownState` is true),
 * authorization/visibility denial (401/403/404), session invalidation, user stop, or budget
 * exhaustion. Never shortens `Retry-After` or schedules a poll at/after budget exhaustion.
 */
export function evaluateBoundedObservationDecision<TDetail>(params: {
  readonly policy: JobObservationPolicy<TDetail>;
  readonly observing: boolean;
  readonly sessionActive: boolean;
  readonly latestState: string | null;
  readonly latestFailure: ApiFailure | null;
  readonly elapsedObservationMs: number;
  readonly options?: ObservationTimingOptions | undefined;
}): BoundedObservationDecision {
  const { policy } = params;

  if (!params.sessionActive) {
    return { continuePolling: false, reason: "session_ended" };
  }
  if (!params.observing) {
    return { continuePolling: false, reason: "user_stopped" };
  }
  if (params.latestFailure !== null) {
    if (params.latestFailure.status === 401 || params.latestFailure.status === 403) {
      return { continuePolling: false, reason: "auth_or_access_denied" };
    }
    if (params.latestFailure.status === 404) {
      return { continuePolling: false, reason: "not_found" };
    }
  }
  if (params.latestState !== null) {
    const stateKind = classifyObservationState(policy, params.latestState);
    if (stateKind === "terminal") {
      return { continuePolling: false, reason: "terminal_state" };
    }
    if (stateKind === "unknown" && policy.stopOnUnknownState) {
      return { continuePolling: false, reason: "unknown_state" };
    }
  }

  const intervalMs = params.options?.intervalMs ?? policy.defaultPollIntervalMs;
  const maxObservationMs = params.options?.maxObservationMs ?? policy.defaultObservationBudgetMs;
  if (params.elapsedObservationMs >= maxObservationMs) {
    return { continuePolling: false, reason: "observation_budget_elapsed" };
  }

  const remaining = maxObservationMs - params.elapsedObservationMs;
  const retryAfterMs =
    params.latestFailure?.retryAfterSeconds !== null &&
    params.latestFailure?.retryAfterSeconds !== undefined
      ? params.latestFailure.retryAfterSeconds * 1000
      : 0;
  const desiredDelayMs = Math.max(intervalMs, retryAfterMs);

  // Never shorten Retry-After or schedule a poll at/after budget exhaustion.
  if (desiredDelayMs >= remaining) {
    return { continuePolling: false, reason: "observation_budget_elapsed" };
  }

  return { continuePolling: true, nextDelayMs: desiredDelayMs };
}

export interface ObservationTimelineEntry {
  readonly resourceId: string;
  readonly attemptId: string | null;
  readonly state: string;
  readonly phase: string | null;
  readonly revision: number | string | null;
  readonly observedAtIso: string;
}

/**
 * Append a distinct observed state transition while strictly preventing history merging across
 * different resource IDs or execution attempt IDs.
 */
export function appendObservationTimeline<TDetail>(
  previous: readonly ObservationTimelineEntry[],
  detail: TDetail,
  policy: JobObservationPolicy<TDetail>,
  observedAtIso: string,
): readonly ObservationTimelineEntry[] {
  const resourceId = policy.getResourceId(detail);
  const attemptId = policy.getAttemptId ? policy.getAttemptId(detail) : null;
  const state = policy.getState(detail);
  const phase = policy.getPhase ? policy.getPhase(detail) : null;
  const revision = policy.getRevision ? policy.getRevision(detail) : null;

  const entry: ObservationTimelineEntry = {
    resourceId,
    attemptId,
    state,
    phase,
    revision,
    observedAtIso,
  };

  // Never merge timelines across different resource IDs or different attempt IDs.
  const prior = previous[previous.length - 1];
  if (!prior || prior.resourceId !== resourceId || prior.attemptId !== attemptId) {
    return [entry];
  }
  if (prior.state === state && prior.phase === phase && prior.revision === revision) {
    return previous;
  }
  return [...previous, entry];
}

export function isAuthorizationOrVisibilityFailure(failure: ApiFailure | null): boolean {
  return (
    failure !== null &&
    (failure.status === 401 || failure.status === 403 || failure.status === 404)
  );
}

export interface ObservationVisibilityResult<TDetail> {
  readonly visibleDetail: TDetail | null;
  readonly visibleFailure: ApiFailure | null;
  /** True when 401/403/404 revoked authorization or visibility and cached protected state must be hidden. */
  readonly suppressProtectedState: boolean;
}

/**
 * Determine what protected observation detail and error state may be displayed.
 *
 * - Definitive authorization denial (401/403) or resource invisibility (404) ALWAYS suppresses
 *   previously cached detail, summaries, and timelines so stale protected data cannot remain visible.
 * - Legitimate local stops (`user_stopped`, `observation_budget_elapsed`) preserve last observed
 *   data provided no authorization/visibility failure occurred and resource ID matches.
 * - Stale responses for a different resource ID are rejected fail-closed.
 */
export function resolveObservationVisibility<TDetail>(params: {
  readonly resourceId: string | null;
  readonly detail: TDetail | null;
  readonly failure: ApiFailure | null;
  readonly stopReason: ObservationStopReason | null;
  readonly policy: JobObservationPolicy<TDetail>;
}): ObservationVisibilityResult<TDetail> {
  const { resourceId, detail, failure, stopReason, policy } = params;

  if (!resourceId) {
    return { visibleDetail: null, visibleFailure: null, suppressProtectedState: true };
  }

  if (
    isAuthorizationOrVisibilityFailure(failure) ||
    stopReason === "auth_or_access_denied" ||
    stopReason === "not_found" ||
    stopReason === "session_ended"
  ) {
    return {
      visibleDetail: null,
      visibleFailure: failure,
      suppressProtectedState: true,
    };
  }

  // Reject any stale response whose resource identity does not match the active target.
  const matchedDetail =
    detail !== null && policy.getResourceId(detail) === resourceId ? detail : null;

  return {
    visibleDetail: matchedDetail,
    visibleFailure: failure,
    suppressProtectedState: false,
  };
}

// ---------------------------------------------------------------------------
// Verified Domain-Specific Policies (derived directly from backend contracts)
// ---------------------------------------------------------------------------

export interface TrainingJobObservable {
  readonly job_id: string;
  readonly state: string;
  readonly phase: string;
  readonly revision: number;
  readonly attempt_id: string;
  readonly status_url?: string | undefined;
  readonly model_binding_id?: string | null | undefined;
}

export const TRAINING_TERMINAL_STATES = Object.freeze([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
] as const);

export const TRAINING_NONTERMINAL_STATES = Object.freeze([
  "ACCEPTED",
  "QUEUED",
  "RUNNING",
  "RETRY_WAIT",
  "CANCEL_REQUESTED",
  "NEEDS_RECONCILIATION",
] as const);

export const TRAINING_JOB_OBSERVATION_POLICY: JobObservationPolicy<TrainingJobObservable> =
  Object.freeze<JobObservationPolicy<TrainingJobObservable>>({
    domain: "training",
    terminalStates: TRAINING_TERMINAL_STATES,
    nonterminalStates: TRAINING_NONTERMINAL_STATES,
    supportsCancellation: true,
    stopOnUnknownState: true,
    defaultPollIntervalMs: DEFAULT_OBSERVATION_POLL_INTERVAL_MS,
    defaultObservationBudgetMs: DEFAULT_OBSERVATION_BUDGET_MS,
    getResourceId: (job) => job.job_id,
    getState: (job) => job.state,
    getPhase: (job) => job.phase,
    getRevision: (job) => job.revision,
    getAttemptId: (job) => job.attempt_id,
    getStatusUrl: (job) => job.status_url,
    isResultAvailable: (job) => job.state === "SUCCEEDED" && Boolean(job.model_binding_id),
  });

export interface IngestionJobObservable {
  readonly job_id: string;
  readonly state: string;
  readonly revision: number;
  readonly attempt_id?: string | null | undefined;
  readonly status_url?: string | undefined;
  readonly result_url?: string | undefined;
}

export const INGESTION_TERMINAL_STATES = Object.freeze([
  "PUBLISHED",
  "FAILED",
  "CANCELLED",
] as const);

export const INGESTION_NONTERMINAL_STATES = Object.freeze([
  "QUEUED",
  "ACQUIRING",
  "VALIDATING",
  "PUBLISHING",
  "RETRY_WAIT",
  "NEEDS_RECONCILIATION",
] as const);

export const INGESTION_JOB_OBSERVATION_POLICY: JobObservationPolicy<IngestionJobObservable> =
  Object.freeze<JobObservationPolicy<IngestionJobObservable>>({
    domain: "ingestion",
    terminalStates: INGESTION_TERMINAL_STATES,
    nonterminalStates: INGESTION_NONTERMINAL_STATES,
    supportsCancellation: true,
    stopOnUnknownState: true,
    defaultPollIntervalMs: DEFAULT_OBSERVATION_POLL_INTERVAL_MS,
    defaultObservationBudgetMs: DEFAULT_OBSERVATION_BUDGET_MS,
    getResourceId: (job) => job.job_id,
    getState: (job) => job.state,
    getRevision: (job) => job.revision,
    getAttemptId: (job) => job.attempt_id ?? null,
    getStatusUrl: (job) => job.status_url,
    // Backend contract (`src/api/ingestion/routers.py`): snapshot_id is pre-allocated;
    // result_url is valid ONLY after state === "PUBLISHED".
    isResultAvailable: (job) => job.state === "PUBLISHED",
  });

export interface DatasetBuildJobObservable {
  readonly job_id: string;
  readonly state: string;
  readonly attempt_count: number;
  readonly status_url?: string | undefined;
  readonly result_url?: string | undefined;
}

export const DATASET_BUILD_TERMINAL_STATES = Object.freeze(["SUCCEEDED", "FAILED"] as const);
export const DATASET_BUILD_NONTERMINAL_STATES = Object.freeze(["QUEUED", "RUNNING"] as const);

export const DATASET_BUILD_OBSERVATION_POLICY: JobObservationPolicy<DatasetBuildJobObservable> =
  Object.freeze<JobObservationPolicy<DatasetBuildJobObservable>>({
    domain: "dataset_build",
    terminalStates: DATASET_BUILD_TERMINAL_STATES,
    nonterminalStates: DATASET_BUILD_NONTERMINAL_STATES,
    supportsCancellation: false,
    stopOnUnknownState: true,
    defaultPollIntervalMs: DEFAULT_OBSERVATION_POLL_INTERVAL_MS,
    defaultObservationBudgetMs: DEFAULT_OBSERVATION_BUDGET_MS,
    getResourceId: (job) => job.job_id,
    getState: (job) => job.state,
    getRevision: (job) => job.attempt_count,
    getAttemptId: (job) => String(job.attempt_count),
    getStatusUrl: (job) => job.status_url,
    isResultAvailable: (job) => job.state === "SUCCEEDED",
  });

export interface DeploymentObservable {
  readonly deployment_id: string;
  readonly state: string;
  readonly generation: number;
  readonly route_revision: number;
  readonly routed: boolean;
}

export const DEPLOYMENT_SETTLED_STATES = Object.freeze(["ACTIVE", "RETIRED", "FAILED"] as const);
export const DEPLOYMENT_TRANSITIONAL_STATES = Object.freeze([
  "REQUESTED",
  "VALIDATING",
  "STARTING",
  "WARMING",
  "READY",
  "ACTIVATING",
  "RECONCILING",
  "RETIRING",
] as const);

export const DEPLOYMENT_OBSERVATION_POLICY: JobObservationPolicy<DeploymentObservable> =
  Object.freeze<JobObservationPolicy<DeploymentObservable>>({
    domain: "deployment",
    terminalStates: DEPLOYMENT_SETTLED_STATES,
    nonterminalStates: DEPLOYMENT_TRANSITIONAL_STATES,
    supportsCancellation: false,
    stopOnUnknownState: true,
    defaultPollIntervalMs: DEFAULT_OBSERVATION_POLL_INTERVAL_MS,
    defaultObservationBudgetMs: DEFAULT_OBSERVATION_BUDGET_MS,
    getResourceId: (dep) => dep.deployment_id,
    getState: (dep) => dep.state,
    getRevision: (dep) => dep.route_revision,
    getAttemptId: (dep) => `gen-${dep.generation}`,
    isResultAvailable: (dep) => dep.state === "ACTIVE" && dep.routed,
  });
