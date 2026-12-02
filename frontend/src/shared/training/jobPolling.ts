/**
 * Minimal authoritative Training Job state classification and bounded polling policy (FE03-T09).
 *
 * State semantics match `src/domain/training/models.py`:
 * - Terminal: SUCCEEDED, FAILED, CANCELLED
 * - Nonterminal: ACCEPTED, QUEUED, RUNNING, RETRY_WAIT, CANCEL_REQUESTED, NEEDS_RECONCILIATION
 *
 * Stopping local observation or reaching the observation budget NEVER calls `/cancel`
 * and does NOT imply backend job failure.
 */

import type { ApiFailure } from "../errors/apiFailure";

export const TERMINAL_TRAINING_JOB_STATES = Object.freeze([
  "SUCCEEDED",
  "FAILED",
  "CANCELLED",
] as const);

export const NONTERMINAL_TRAINING_JOB_STATES = Object.freeze([
  "ACCEPTED",
  "QUEUED",
  "RUNNING",
  "RETRY_WAIT",
  "CANCEL_REQUESTED",
  "NEEDS_RECONCILIATION",
] as const);

export type TerminalTrainingJobState = (typeof TERMINAL_TRAINING_JOB_STATES)[number];
export type NonterminalTrainingJobState = (typeof NONTERMINAL_TRAINING_JOB_STATES)[number];
export type KnownTrainingJobState = TerminalTrainingJobState | NonterminalTrainingJobState;

const TERMINAL_SET: ReadonlySet<string> = new Set(TERMINAL_TRAINING_JOB_STATES);
const NONTERMINAL_SET: ReadonlySet<string> = new Set(NONTERMINAL_TRAINING_JOB_STATES);

export function isTerminalTrainingJobState(state: string): boolean {
  return TERMINAL_SET.has(state);
}

export function isNonterminalTrainingJobState(state: string): boolean {
  return NONTERMINAL_SET.has(state);
}

export function isKnownTrainingJobState(state: string): boolean {
  return TERMINAL_SET.has(state) || NONTERMINAL_SET.has(state);
}

export interface PollingPolicyOptions {
  readonly intervalMs?: number;
  readonly maxObservationMs?: number;
}

export const DEFAULT_JOB_POLL_INTERVAL_MS = 1_500;
export const DEFAULT_JOB_OBSERVATION_BUDGET_MS = 120_000;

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

export function computeRemainingObservationMs(
  observationStartedAtMs: number,
  maxObservationMs: number = DEFAULT_JOB_OBSERVATION_BUDGET_MS,
  nowMs: number = Date.now(),
): number {
  return Math.max(0, maxObservationMs - Math.max(0, nowMs - observationStartedAtMs));
}

export type PollingDecision =
  | { readonly continuePolling: true; readonly nextDelayMs: number }
  | {
      readonly continuePolling: false;
      readonly reason:
        | "terminal_state"
        | "observation_budget_elapsed"
        | "auth_or_access_denied"
        | "not_found"
        | "user_stopped"
        | "session_ended";
    };

/**
 * Evaluate whether a non-overlapping Training Job status polling cycle should schedule another read.
 * Respects Retry-After and stops cleanly if Retry-After or the next poll interval would exceed the
 * remaining local observation budget.
 */
export function evaluateTrainingPollDecision(params: {
  readonly observing: boolean;
  readonly sessionActive: boolean;
  readonly latestState: string | null;
  readonly latestFailure: ApiFailure | null;
  readonly elapsedObservationMs: number;
  readonly options?: PollingPolicyOptions;
}): PollingDecision {
  if (!params.sessionActive) {
    return { continuePolling: false, reason: "session_ended" };
  }
  if (!params.observing) {
    return { continuePolling: false, reason: "user_stopped" };
  }
  if (params.latestState !== null && isTerminalTrainingJobState(params.latestState)) {
    return { continuePolling: false, reason: "terminal_state" };
  }
  if (params.latestFailure !== null) {
    if (params.latestFailure.status === 401 || params.latestFailure.status === 403) {
      return { continuePolling: false, reason: "auth_or_access_denied" };
    }
    if (params.latestFailure.status === 404) {
      return { continuePolling: false, reason: "not_found" };
    }
  }

  const intervalMs = params.options?.intervalMs ?? DEFAULT_JOB_POLL_INTERVAL_MS;
  const maxObservationMs = params.options?.maxObservationMs ?? DEFAULT_JOB_OBSERVATION_BUDGET_MS;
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
