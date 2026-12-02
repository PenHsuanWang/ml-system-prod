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
import {
  computeRemainingObservationMs,
  DEFAULT_OBSERVATION_BUDGET_MS,
  DEFAULT_OBSERVATION_POLL_INTERVAL_MS,
  evaluateBoundedObservationDecision,
  ObservationBudgetExceededError,
  ObservationStoppedError,
  TRAINING_JOB_OBSERVATION_POLICY,
  TRAINING_NONTERMINAL_STATES,
  TRAINING_TERMINAL_STATES,
} from "../observation/jobObservation";

export {
  computeRemainingObservationMs,
  ObservationBudgetExceededError,
  ObservationStoppedError,
};

export const TERMINAL_TRAINING_JOB_STATES = TRAINING_TERMINAL_STATES;
export const NONTERMINAL_TRAINING_JOB_STATES = TRAINING_NONTERMINAL_STATES;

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

export const DEFAULT_JOB_POLL_INTERVAL_MS = DEFAULT_OBSERVATION_POLL_INTERVAL_MS;
export const DEFAULT_JOB_OBSERVATION_BUDGET_MS = DEFAULT_OBSERVATION_BUDGET_MS;

export type PollingDecision =
  | { readonly continuePolling: true; readonly nextDelayMs: number }
  | {
      readonly continuePolling: false;
      readonly reason:
        | "terminal_state"
        | "unknown_state"
        | "observation_budget_elapsed"
        | "auth_or_access_denied"
        | "not_found"
        | "user_stopped"
        | "session_ended";
    };

/**
 * Evaluate whether a non-overlapping Training Job status polling cycle should schedule another read.
 * Delegates to the shared domain-parameterized bounded observation evaluator (`jobObservation.ts`).
 */
export function evaluateTrainingPollDecision(params: {
  readonly observing: boolean;
  readonly sessionActive: boolean;
  readonly latestState: string | null;
  readonly latestFailure: ApiFailure | null;
  readonly elapsedObservationMs: number;
  readonly options?: PollingPolicyOptions;
}): PollingDecision {
  return evaluateBoundedObservationDecision({
    policy: TRAINING_JOB_OBSERVATION_POLICY,
    observing: params.observing,
    sessionActive: params.sessionActive,
    latestState: params.latestState,
    latestFailure: params.latestFailure,
    elapsedObservationMs: params.elapsedObservationMs,
    options: params.options,
  });
}
