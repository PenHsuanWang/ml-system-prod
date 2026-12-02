/**
 * Minimal volatile, session-scoped Ingestion Recovery Store (R01-A & R01-B).
 *
 * Lifecycle & security guarantees:
 * - Bound per `SessionManager` instance via `WeakMap` (no global cross-test leaks, no edits to
 *   shared Agent A infrastructure, and ZERO browser storage persistence).
 * - Single-outstanding-intent policy: holds at most one active/unresolved ingestion admission
 *   per authenticated `(sessionEpoch, tenantId, actorId)` and refuses to silently overwrite an
 *   existing unresolved admission with a distinct request.
 * - Survives component unmounts (Clear Selection, pagination, route navigation away and back)
 *   within the same authenticated session so an aborted browser HTTP request never silently
 *   discards the original `Idempotency-Key` and canonical payload.
 * - Clears synchronously on `sessionManager.onSessionEnd` (logout, 401 expiry, account switch,
 *   dispose) and on any epoch, tenant, or principal transition.
 */

import { useSyncExternalStore } from "react";

import type { AvailableSourceItem } from "../../api/management/client";
import type { SessionManager, SessionSnapshot } from "../../shared/auth/sessionManager";
import type { ApiFailure } from "../../shared/errors/apiFailure";
import type { IdempotentSubmissionIntent } from "../../shared/retry/retryPolicy";
import type { IngestionLimitDraft } from "./ingestionDomain";

export type UnresolvedAdmissionStatus = "in_flight" | "ambiguous";

export interface UnresolvedIngestionSubmission {
  /** Monotonic store-local record identifier for fenced transitions. */
  readonly recordId: number;
  readonly status: UnresolvedAdmissionStatus;
  readonly source: AvailableSourceItem;
  readonly sourceKey: string;
  readonly draft: IngestionLimitDraft;
  readonly intent: IdempotentSubmissionIntent;
  readonly reason: string;
  readonly failure: ApiFailure | null;
}

type Listener = () => void;

function matchesSessionAuthority(
  record: UnresolvedIngestionSubmission,
  snapshot: SessionSnapshot,
): boolean {
  if (snapshot.status !== "authenticated" || snapshot.principal === null) {
    return false;
  }
  return (
    record.intent.sessionEpoch === snapshot.epoch &&
    record.intent.tenantId === snapshot.principal.tenant_id &&
    record.intent.actorId === snapshot.principal.user_id
  );
}

export class IngestionRecoveryStore {
  private readonly sessionManager: SessionManager;
  private record: UnresolvedIngestionSubmission | null = null;
  private nextRecordId = 0;
  private readonly listeners = new Set<Listener>();

  constructor(sessionManager: SessionManager) {
    this.sessionManager = sessionManager;
    sessionManager.onSessionEnd(() => {
      this.clearAll();
    });
    sessionManager.subscribe((snapshot) => {
      if (this.record !== null && !matchesSessionAuthority(this.record, snapshot)) {
        this.clearAll();
      }
    });
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): UnresolvedIngestionSubmission | null => {
    if (this.record === null) {
      return null;
    }
    const currentSession = this.sessionManager.getSnapshot();
    if (!matchesSessionAuthority(this.record, currentSession)) {
      this.record = null;
      return null;
    }
    return this.record;
  };

  /**
   * Register an in-flight submission BEFORE dispatch under the single-outstanding-intent policy.
   *
   * - If no record exists: creates a new `"in_flight"` record.
   * - If an `"ambiguous"` record exists for the EXACT same `(sourceKey, idempotencyKey, canonicalPayload)`:
   *   transitions that record back to `"in_flight"` for explicit same-key recovery.
   * - Otherwise (another request is in flight OR a different unresolved admission exists):
   *   returns `null` without overwriting the existing record.
   */
  beginSubmission(params: {
    readonly source: AvailableSourceItem;
    readonly sourceKey: string;
    readonly draft: IngestionLimitDraft;
    readonly intent: IdempotentSubmissionIntent;
  }): number | null {
    const current = this.getSnapshot();
    const session = this.sessionManager.getSnapshot();
    if (
      session.status !== "authenticated" ||
      session.principal === null ||
      params.intent.sessionEpoch !== session.epoch ||
      params.intent.tenantId !== session.principal.tenant_id ||
      params.intent.actorId !== session.principal.user_id
    ) {
      return null;
    }

    if (current !== null) {
      const isExactRecovery =
        current.status === "ambiguous" &&
        current.sourceKey === params.sourceKey &&
        current.intent.idempotencyKey === params.intent.idempotencyKey &&
        current.intent.canonicalPayload === params.intent.canonicalPayload;
      if (!isExactRecovery) {
        // R01-A: Refuse to overwrite an existing unresolved admission with a distinct request.
        return null;
      }
    }

    const recordId = this.nextRecordId + 1;
    this.nextRecordId = recordId;
    this.record = Object.freeze({
      recordId,
      status: "in_flight",
      source: params.source,
      sourceKey: params.sourceKey,
      draft: Object.freeze({ ...params.draft }),
      intent: params.intent,
      reason: "Ingestion submission is currently in flight.",
      failure: null,
    });
    this.notify();
    return recordId;
  }

  /**
   * Mark an owned `"in_flight"` record as `"ambiguous"` when admission cannot be confirmed
   * (timeout, 5xx, network, post-admission response/URL validation failure, or component unmount/
   * navigation within the same active session). Fenced by `recordId` and active session authority.
   */
  markAmbiguous(recordId: number, reason: string, failure: ApiFailure | null): void {
    const current = this.getSnapshot();
    if (current === null || current.recordId !== recordId) {
      return;
    }
    this.record = Object.freeze({
      ...current,
      status: "ambiguous",
      reason,
      failure,
    });
    this.notify();
  }

  /** Clear a specific owned record after definitive backend admission (202) or definitive rejection (4xx). */
  resolveRecord(recordId: number): void {
    if (this.record === null || this.record.recordId !== recordId) {
      return;
    }
    this.record = null;
    this.notify();
  }

  /** Explicitly abandon an unresolved admission after user confirmation that a backend job may exist. */
  abandonExplicitly(): void {
    if (this.record === null || this.record.status === "in_flight") {
      return;
    }
    this.record = null;
    this.notify();
  }

  /** Unconditionally clear volatile state on session termination or principal/epoch transition. */
  clearAll(): void {
    if (this.record === null) {
      return;
    }
    this.record = null;
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

const storesBySessionManager = new WeakMap<SessionManager, IngestionRecoveryStore>();

export function getIngestionRecoveryStore(sessionManager: SessionManager): IngestionRecoveryStore {
  let store = storesBySessionManager.get(sessionManager);
  if (!store) {
    store = new IngestionRecoveryStore(sessionManager);
    storesBySessionManager.set(sessionManager, store);
  }
  return store;
}

/**
 * Subscribe to the volatile, session-scoped unresolved ingestion admission for the active session.
 * Returns `null` whenever the session is not authenticated or authority does not match.
 */
export function useIngestionRecoveryRecord(
  sessionManager: SessionManager,
  session: SessionSnapshot,
): {
  readonly store: IngestionRecoveryStore;
  readonly record: UnresolvedIngestionSubmission | null;
} {
  const store = getIngestionRecoveryStore(sessionManager);
  const rawRecord = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const record =
    rawRecord !== null && matchesSessionAuthority(rawRecord, session) ? rawRecord : null;
  return { store, record };
}
