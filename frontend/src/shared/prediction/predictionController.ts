/**
 * Shared reactive prediction execution controller & React hook (FE-PR03 / FE-PR06).
 *
 * Single authoritative runtime prediction engine shared by the Model Service Portal
 * (Endpoint Detail & Prediction Playground) and the preserved M1 Integration Spike
 * (`PredictionSpikePanel`). Eliminates duplicate submission paths, schema caches,
 * provenance comparisons, and race-handling logic.
 *
 * Security & correctness invariants:
 * - React StrictMode safe (`activate()` / `deactivate()` preserves `useSyncExternalStore`
 *   subscriptions across dev-mode effect replay while still aborting requests on cleanup/unmount).
 * - Zero automatic retries on `POST /api/v1/prediction/predict`.
 * - Synchronous in-flight mutex prevents duplicate concurrent submissions on rapid double-clicks.
 * - Session epoch fencing, AbortController cancellation, endpoint-switch fencing, and
 *   confirmed authorization/visibility loss (`403`/`404`/capability denial) immediately abort
 *   in-flight requests and clear protected draft & execution state.
 * - Temporary service unavailability (`502`/`503`/`504`/network) hides unavailable detail
 *   and blocks submission without erasing authorized prior execution provenance or leaving
 *   stale-contract refresh stuck.
 * - Generation/provenance mismatch preserves the executed result with its actual provenance,
 *   blocks further submission, refreshes authoritative detail, and requires explicit user review.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { CONTRACT_BUILD_METADATA } from "../../api/contractMetadata";
import type {
  EndpointDetail,
  GatewayPredictionResult,
} from "../../api/prediction/client";
import type { FrontendRuntime } from "../../app/sessionRuntime";
import type { SessionSnapshot } from "../auth/sessionManager";
import { normalizeApiFailure, type ApiFailure } from "../errors/apiFailure";
import { buildProtectedQueryKeyFromPrincipal } from "../query/sessionQueryCache";
import { executeReadWithRetry } from "../retry/retryPolicy";
import {
  appendDraftInstance,
  createPredictionDraftFromExample,
  evaluatePredictionDraft,
  PredictionSchemaCache,
  removeDraftInstance,
  updateDraftFromRawText,
  updateDraftInstanceField,
  type EvaluatedPredictionDraft,
  type PreparedPredictionContract,
  type SharedPredictionDraft,
} from "../schema/predictionSchema";
import {
  captureEndpointIdentity,
  compareProvenanceWithDiscovery,
  evaluatePredictionSubmissionGuard,
  type CapturedEndpointIdentity,
  type PredictionCapabilityGate,
  type PredictionSubmissionGuardResult,
  type ProvenanceComparison,
  type StaleContractState,
} from "./provenance";

export interface ExecutedContractContext {
  readonly outputSchemaVersion: string | null;
  readonly inputSchemaVersion: string | null;
  readonly outputSemantics: Readonly<Record<string, unknown>> | null;
}

export interface ExecutedPredictionState {
  readonly endpointId: string;
  readonly discoveredAtSubmit: CapturedEndpointIdentity;
  /**
   * Contract interpretation metadata bound strictly to this execution's actual identity (R03).
   * Populated from pre-submit contract metadata ONLY when response provenance matched discovery;
   * otherwise restricted to provenance-authoritative `input_schema_version` alone.
   */
  readonly executionContractContext: ExecutedContractContext;
  readonly result: GatewayPredictionResult;
  readonly httpStatus: number;
  readonly requestId: string | null;
  readonly provenanceComparison: ProvenanceComparison;
}

export interface PredictionExecutionSnapshot {
  readonly endpointId: string | null;
  readonly editorMode: "form" | "json";
  readonly draft: SharedPredictionDraft | null;
  readonly draftKey: string | null;
  readonly submitting: boolean;
  readonly submitError: ApiFailure | null;
  readonly execution: ExecutedPredictionState | null;
  readonly staleState: StaleContractState;
  readonly staleRefreshError: ApiFailure | null;
}

export function buildEndpointContractKey(detail: EndpointDetail): string {
  return `${detail.endpoint_id}:${detail.generation}:${detail.contract_digest ?? "none"}`;
}

export function isAuthorizationOrVisibilityFailure(failure: ApiFailure | null): boolean {
  return failure !== null && (failure.status === 403 || failure.status === 404);
}

export interface PredictionSubmissionContext {
  readonly detail: EndpointDetail | null;
  readonly detailRefreshing: boolean;
  readonly detailFailed: boolean;
  readonly prepared: PreparedPredictionContract | null;
  readonly evaluated: EvaluatedPredictionDraft | null;
  readonly capabilityGate: PredictionCapabilityGate;
}

export interface DetailRefetchOutcome {
  readonly isError: boolean;
  readonly data?: unknown;
  readonly error?: unknown;
}

/**
 * Framework-free reactive controller for prediction draft editing, explicit submission,
 * duplicate-click prevention, session/endpoint/authorization fencing, and stale-contract refresh.
 */
export class PredictionExecutionController {
  readonly #runtime: FrontendRuntime;
  readonly #listeners = new Set<() => void>();
  #snapshot: PredictionExecutionSnapshot;
  #submitSeq = 0;
  #inFlight = false;
  #submitAbort: AbortController | null = null;
  #active = true;
  #disposed = false;
  #sessionEpoch: number;

  constructor(runtime: FrontendRuntime, initialEndpointId: string | null = null) {
    this.#runtime = runtime;
    this.#sessionEpoch = runtime.sessionManager.getSnapshot().epoch;
    this.#snapshot = {
      endpointId: initialEndpointId,
      editorMode: "form",
      draft: null,
      draftKey: null,
      submitting: false,
      submitError: null,
      execution: null,
      staleState: "fresh",
      staleRefreshError: null,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): PredictionExecutionSnapshot => this.#snapshot;

  #isOperational(): boolean {
    return !this.#disposed && this.#active;
  }

  #emit(next: PredictionExecutionSnapshot): void {
    this.#snapshot = next;
    for (const listener of this.#listeners) {
      listener();
    }
  }

  /**
   * Re-enable controller operations on React effect mount / StrictMode effect replay.
   */
  activate(): void {
    if (this.#disposed) return;
    this.#active = true;
  }

  /**
   * Cancel in-flight submissions and fence late responses during React effect cleanup
   * without permanently destroying `useSyncExternalStore` subscriptions (StrictMode safe).
   */
  deactivate(): void {
    this.#active = false;
    this.#submitSeq += 1;
    this.#inFlight = false;
    this.#submitAbort?.abort();
    this.#submitAbort = null;
    if (this.#snapshot.submitting) {
      this.#emit({
        ...this.#snapshot,
        submitting: false,
      });
    }
  }

  /**
   * Immediately fence/abort in-flight work and clear all protected draft, execution,
   * and stale-contract state when authorization or resource visibility is lost (B1-F02).
   */
  revokeProtectedResource(): void {
    if (this.#disposed) return;
    this.#submitSeq += 1;
    this.#inFlight = false;
    this.#submitAbort?.abort();
    this.#submitAbort = null;
    const prev = this.#snapshot;
    if (
      prev.draft === null &&
      prev.draftKey === null &&
      !prev.submitting &&
      prev.submitError === null &&
      prev.execution === null &&
      prev.staleState === "fresh" &&
      prev.staleRefreshError === null
    ) {
      return;
    }
    this.#emit({
      ...prev,
      draft: null,
      draftKey: null,
      submitting: false,
      submitError: null,
      execution: null,
      staleState: "fresh",
      staleRefreshError: null,
    });
  }

  /**
   * Synchronize endpoint or session epoch changes.
   * Immediately aborts in-flight requests and clears prior endpoint execution results so
   * late responses from a previous endpoint or session can never populate new context.
   */
  syncContext(endpointId: string | null, sessionEpoch: number): void {
    if (!this.#isOperational()) return;
    const endpointChanged = this.#snapshot.endpointId !== endpointId;
    const epochChanged = this.#sessionEpoch !== sessionEpoch;
    if (!endpointChanged && !epochChanged) {
      return;
    }
    this.#sessionEpoch = sessionEpoch;
    this.#submitSeq += 1;
    this.#inFlight = false;
    this.#submitAbort?.abort();
    this.#submitAbort = null;
    this.#emit({
      endpointId,
      editorMode: "form",
      draft: null,
      draftKey: null,
      submitting: false,
      submitError: null,
      execution: null,
      staleState: "fresh",
      staleRefreshError: null,
    });
  }

  /**
   * Initialize or reset the draft when the authoritative EndpointDetail or contract revision
   * changes. Preserves any prior authorized execution result for the same endpoint so
   * provenance comparisons remain visible across temporary errors or generation-change refreshes.
   */
  syncDetail(detail: EndpointDetail | null, prepared: PreparedPredictionContract | null): void {
    if (!this.#isOperational()) return;
    if (!detail) {
      if (this.#snapshot.draft !== null || this.#snapshot.draftKey !== null) {
        this.#emit({
          ...this.#snapshot,
          draft: null,
          draftKey: null,
        });
      }
      return;
    }
    if (this.#snapshot.endpointId !== detail.endpoint_id) {
      return;
    }
    const nextKey = buildEndpointContractKey(detail);
    if (nextKey === this.#snapshot.draftKey) {
      return;
    }
    if (detail.contract_status === "complete" && detail.request_example) {
      const nextMode: "form" | "json" =
        prepared && prepared.supported && prepared.form.supported ? "form" : "json";
      this.#emit({
        ...this.#snapshot,
        draftKey: nextKey,
        draft: createPredictionDraftFromExample(detail.request_example),
        editorMode: nextMode,
        submitError: null,
      });
    } else {
      this.#emit({
        ...this.#snapshot,
        draftKey: nextKey,
        draft: null,
        editorMode: "json",
        submitError: null,
      });
    }
  }

  setEditorMode(mode: "form" | "json"): void {
    if (!this.#isOperational() || this.#snapshot.editorMode === mode) return;
    this.#emit({ ...this.#snapshot, editorMode: mode });
  }

  resetDraftToExample(detail: EndpointDetail | null): void {
    if (!this.#isOperational() || !detail?.request_example) return;
    this.#emit({
      ...this.#snapshot,
      draft: createPredictionDraftFromExample(detail.request_example),
      submitError: null,
    });
  }

  updateRawText(rawText: string): void {
    if (!this.#isOperational()) return;
    this.#emit({
      ...this.#snapshot,
      draft: updateDraftFromRawText(rawText),
    });
  }

  updateInstanceField(
    instanceIndex: number,
    wrapperKey: string | null,
    fieldName: string,
    nextValue: string | number | boolean,
  ): void {
    if (!this.#isOperational() || !this.#snapshot.draft) return;
    this.#emit({
      ...this.#snapshot,
      draft: updateDraftInstanceField(
        this.#snapshot.draft,
        instanceIndex,
        wrapperKey,
        fieldName,
        nextValue,
      ),
    });
  }

  appendInstance(templateInstance: unknown): void {
    if (!this.#isOperational() || !this.#snapshot.draft) return;
    this.#emit({
      ...this.#snapshot,
      draft: appendDraftInstance(this.#snapshot.draft, templateInstance),
    });
  }

  removeInstance(instanceIndex: number): void {
    if (!this.#isOperational() || !this.#snapshot.draft) return;
    this.#emit({
      ...this.#snapshot,
      draft: removeDraftInstance(this.#snapshot.draft, instanceIndex),
    });
  }

  acknowledgeRefreshedContract(): void {
    if (!this.#isOperational() || this.#snapshot.staleState !== "awaiting_review") return;
    this.#emit({
      ...this.#snapshot,
      staleState: "fresh",
      staleRefreshError: null,
    });
  }

  evaluateGuard(ctx: PredictionSubmissionContext): PredictionSubmissionGuardResult {
    const currentDetailKey = ctx.detail ? buildEndpointContractKey(ctx.detail) : null;
    return evaluatePredictionSubmissionGuard({
      capabilityGate: ctx.capabilityGate,
      contractComplete: Boolean(
        ctx.detail &&
          ctx.detail.contract_status === "complete" &&
          ctx.detail.contract &&
          ctx.detail.request_example &&
          ctx.detail.predict_url,
      ),
      detailKey: currentDetailKey,
      draftKey: this.#snapshot.draftKey,
      staleState: this.#snapshot.staleState,
      detailRefreshing: ctx.detailRefreshing,
      detailFailed: ctx.detailFailed,
      schemaSupported: Boolean(ctx.prepared?.supported),
      draftCanSubmit: Boolean(ctx.evaluated?.canSubmit),
      hasSerializedBody: ctx.evaluated !== null && ctx.evaluated.serializedBody !== null,
      submitting: this.#snapshot.submitting || this.#inFlight,
    });
  }

  async triggerStaleDetailRefresh(
    refetchDetail: () => Promise<DetailRefetchOutcome>,
    initiatingEpoch: number = this.#runtime.sessionManager.getSnapshot().epoch,
    expectedSubmitSeq: number = this.#submitSeq,
    expectedEndpointId: string | null = this.#snapshot.endpointId,
  ): Promise<void> {
    if (!this.#isOperational() || !expectedEndpointId) return;
    this.#emit({
      ...this.#snapshot,
      staleState: "refreshing",
      staleRefreshError: null,
    });

    let refreshResult: DetailRefetchOutcome;
    try {
      refreshResult = await refetchDetail();
    } catch (error) {
      refreshResult = { isError: true, error };
    }

    if (
      !this.#isOperational() ||
      this.#submitSeq !== expectedSubmitSeq ||
      this.#snapshot.endpointId !== expectedEndpointId ||
      this.#runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
    ) {
      return;
    }

    if (refreshResult.isError || !refreshResult.data) {
      const normalized = normalizeApiFailure(
        refreshResult.error ?? new Error("Endpoint detail refresh failed"),
        { service: "prediction", operationKind: "read" },
      );
      // Confirmed authorization denial or endpoint invisibility clears protected state immediately (B1-F02).
      if (isAuthorizationOrVisibilityFailure(normalized)) {
        this.revokeProtectedResource();
        return;
      }
      this.#emit({
        ...this.#snapshot,
        staleState: "refresh_failed",
        staleRefreshError: normalized,
      });
      return;
    }

    this.#emit({
      ...this.#snapshot,
      staleState: "awaiting_review",
      staleRefreshError: null,
    });
  }

  /**
   * Execute an explicit prediction request.
   * Uses a synchronous `#inFlight` guard so rapid double-clicks before React re-renders
   * cannot dispatch duplicate concurrent requests. Never automatically retried.
   */
  async submitPrediction(
    ctx: PredictionSubmissionContext,
    refetchDetail: () => Promise<DetailRefetchOutcome>,
  ): Promise<void> {
    if (!this.#isOperational() || this.#inFlight) {
      return;
    }
    const guard = this.evaluateGuard(ctx);
    if (
      !guard.allowed ||
      !ctx.detail ||
      !ctx.evaluated ||
      !ctx.evaluated.canSubmit ||
      ctx.evaluated.serializedBody === null
    ) {
      return;
    }

    const initiatingEpoch = this.#runtime.sessionManager.getSnapshot().epoch;
    const targetEndpointId = ctx.detail.endpoint_id;
    const capturedIdentity = captureEndpointIdentity(ctx.detail);
    const submittedOutputSchemaVersion = ctx.detail.contract?.output_schema_version ?? null;
    const submittedOutputSemantics: Readonly<Record<string, unknown>> | null =
      ctx.detail.contract?.output_semantics
        ? Object.freeze(structuredClone(ctx.detail.contract.output_semantics))
        : null;
    const submitSeq = ++this.#submitSeq;

    this.#inFlight = true;
    this.#submitAbort?.abort();
    const controller = new AbortController();
    this.#submitAbort = controller;

    this.#emit({
      ...this.#snapshot,
      submitting: true,
      submitError: null,
    });

    try {
      // Zero automatic retries on Prediction POST (FE03-T07 / FE06-T06).
      const res = await this.#runtime.predictionClient.predict(ctx.evaluated.serializedBody, {
        advertisedUrl: ctx.detail.predict_url,
        signal: controller.signal,
      });
      if (
        !this.#isOperational() ||
        this.#submitSeq !== submitSeq ||
        this.#snapshot.endpointId !== targetEndpointId ||
        this.#runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
      ) {
        return;
      }
      const comparison = compareProvenanceWithDiscovery(capturedIdentity, res.data.provenance);
      const executionContractContext: ExecutedContractContext = Object.freeze(
        comparison.matched
          ? {
              outputSchemaVersion: submittedOutputSchemaVersion,
              inputSchemaVersion: res.data.provenance.input_schema_version,
              outputSemantics: submittedOutputSemantics,
            }
          : {
              outputSchemaVersion: null,
              inputSchemaVersion: res.data.provenance.input_schema_version,
              outputSemantics: null,
            },
      );
      this.#emit({
        ...this.#snapshot,
        execution: {
          endpointId: targetEndpointId,
          discoveredAtSubmit: capturedIdentity,
          executionContractContext,
          result: res.data,
          httpStatus: res.status,
          requestId: res.requestId ?? res.data.request_id,
          provenanceComparison: comparison,
        },
      });
      if (!comparison.matched) {
        // Re-read authoritative endpoint detail without replaying prediction;
        // block further submission until refresh succeeds and user reviews.
        await this.triggerStaleDetailRefresh(
          refetchDetail,
          initiatingEpoch,
          submitSeq,
          targetEndpointId,
        );
      }
    } catch (error) {
      if (
        !this.#isOperational() ||
        this.#submitSeq !== submitSeq ||
        this.#snapshot.endpointId !== targetEndpointId ||
        this.#runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
      ) {
        return;
      }
      const normalized = normalizeApiFailure(error, {
        service: "prediction",
        operationKind: "mutation",
      });
      // Confirmed authorization denial or invisibility on POST clears any prior execution result (B1-F02).
      const clearProtected = isAuthorizationOrVisibilityFailure(normalized);
      this.#emit({
        ...this.#snapshot,
        submitError: normalized,
        ...(clearProtected
          ? {
              execution: null,
              staleState: "fresh" as const,
              staleRefreshError: null,
            }
          : {}),
      });
    } finally {
      if (this.#submitSeq === submitSeq) {
        this.#inFlight = false;
        if (this.#isOperational()) {
          this.#emit({
            ...this.#snapshot,
            submitting: false,
          });
        }
      }
    }
  }

  dispose(): void {
    this.deactivate();
    this.#disposed = true;
    this.#listeners.clear();
  }
}

export interface UsePredictionEndpointOptions {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly endpointId: string | null;
  readonly advertisedDetailUrl?: string | undefined;
  readonly predictionCapabilityGate: PredictionCapabilityGate;
  /**
   * Optional explicit discovery authorization signal from CapabilitiesContext.
   * When `false`, detail reads are disabled and protected execution state is revoked immediately.
   * Leave `undefined` (or `true`) for discovery-authorized views or while capabilities are loading.
   */
  readonly discoveryAuthorized?: boolean | undefined;
}

export interface UsePredictionEndpointResult {
  readonly detail: EndpointDetail | null;
  readonly detailRequestId: string | null;
  readonly detailPending: boolean;
  readonly detailFetching: boolean;
  readonly detailFailure: ApiFailure | null;
  readonly prepared: PreparedPredictionContract | null;
  readonly evaluated: EvaluatedPredictionDraft | null;
  readonly state: PredictionExecutionSnapshot;
  readonly submissionGuard: PredictionSubmissionGuardResult;
  readonly canSubmit: boolean;
  readonly refetchDetail: () => Promise<void>;
  readonly setEditorMode: (mode: "form" | "json") => void;
  readonly resetToExample: () => void;
  readonly updateRawText: (rawText: string) => void;
  readonly updateInstanceField: (
    instanceIndex: number,
    wrapperKey: string | null,
    fieldName: string,
    nextValue: string | number | boolean,
  ) => void;
  readonly appendInstance: (templateInstance: unknown) => void;
  readonly removeInstance: (instanceIndex: number) => void;
  readonly submitPrediction: () => Promise<void>;
  readonly retryStaleRefresh: () => Promise<void>;
  readonly acknowledgeRefreshedContract: () => void;
}

/**
 * Single shared React hook for Prediction Gateway endpoint detail retrieval,
 * runtime schema validation, draft editing, real prediction submission, and provenance tracking.
 */
export function usePredictionEndpoint(
  options: UsePredictionEndpointOptions,
): UsePredictionEndpointResult {
  const {
    runtime,
    session,
    endpointId,
    advertisedDetailUrl,
    predictionCapabilityGate,
    discoveryAuthorized,
  } = options;
  const principal = session.principal;

  const [schemaCache] = useState(() => new PredictionSchemaCache(16));
  const controllerEntryRef = useRef<{
    readonly runtime: FrontendRuntime;
    readonly controller: PredictionExecutionController;
  } | null>(null);
  if (
    controllerEntryRef.current === null ||
    controllerEntryRef.current.runtime !== runtime
  ) {
    controllerEntryRef.current?.controller.dispose();
    controllerEntryRef.current = {
      runtime,
      controller: new PredictionExecutionController(runtime, endpointId),
    };
  }
  const controller = controllerEntryRef.current.controller;

  // StrictMode-safe activation/deactivation: runs BEFORE syncContext/syncDetail effects
  // so StrictMode cleanup + re-setup reactivates the same controller cleanly (B1-F01).
  useEffect(() => {
    controller.activate();
    return () => {
      schemaCache.clear();
      controller.deactivate();
    };
  }, [schemaCache, controller]);

  useEffect(() => {
    controller.syncContext(endpointId, session.epoch);
  }, [controller, endpointId, session.epoch]);

  const rawState = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const queryClient = useQueryClient();
  const discoveryAllowed = discoveryAuthorized !== false;
  const isProtectedDetailKey = Boolean(principal && endpointId);
  const detailQueryKey = useMemo(
    () =>
      principal && endpointId
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "prediction",
            "endpoint-detail",
            [endpointId],
          )
        : (["anonymous", "prediction", "endpoint-detail"] as const),
    [principal, endpointId, session.epoch],
  );

  const detailQuery = useQuery({
    queryKey: detailQueryKey,
    enabled: Boolean(
      principal && session.status === "authenticated" && endpointId && discoveryAllowed,
    ),
    queryFn: async ({ signal }) =>
      executeReadWithRetry(
        (_attempt, ctx) =>
          runtime.predictionClient.getEndpointDetail(endpointId!, {
            signal: ctx.signal,
            timeoutMs: ctx.remainingMs,
            ...(advertisedDetailUrl ? { advertisedUrl: advertisedDetailUrl } : {}),
          }),
        { service: "prediction", signal },
      ),
  });

  const detailFailure = detailQuery.isError
    ? normalizeApiFailure(detailQuery.error, { service: "prediction", operationKind: "read" })
    : null;

  const isCapabilityRevoked = !discoveryAllowed || predictionCapabilityGate === "denied";
  const isDetailAuthOrVisibilityFailure = isAuthorizationOrVisibilityFailure(detailFailure);
  const isAuthorizationOrVisibilityRevoked =
    isCapabilityRevoked || isDetailAuthOrVisibilityFailure;

  useEffect(() => {
    if (!isAuthorizationOrVisibilityRevoked) {
      return;
    }
    controller.revokeProtectedResource();
    schemaCache.clear();
    if (!isProtectedDetailKey) {
      return;
    }
    void queryClient.cancelQueries({ queryKey: detailQueryKey, exact: true });
    if (isCapabilityRevoked) {
      // Evict only this protected endpoint-detail cache entry so restoring capability within
      // the same session requires an authoritative HTTP GET (R02).
      queryClient.removeQueries({ queryKey: detailQueryKey, exact: true });
    } else if (isDetailAuthOrVisibilityFailure) {
      // Strip stale cached data while keeping the 403/404 error state visible in the UI (R02).
      const existing = queryClient.getQueryCache().find({
        queryKey: detailQueryKey,
        exact: true,
      });
      if (existing && existing.state.data !== undefined) {
        existing.setState({
          ...existing.state,
          data: undefined,
          dataUpdatedAt: 0,
        });
      }
    }
  }, [
    controller,
    schemaCache,
    queryClient,
    detailQueryKey,
    isProtectedDetailKey,
    isAuthorizationOrVisibilityRevoked,
    isCapabilityRevoked,
    isDetailAuthOrVisibilityFailure,
  ]);

  // Hide previously cached protected detail whenever authorization is revoked or authoritative retrieval fails.
  const detail: EndpointDetail | null =
    isAuthorizationOrVisibilityRevoked || detailQuery.isError
      ? null
      : (detailQuery.data?.data ?? null);
  const detailRequestId =
    isAuthorizationOrVisibilityRevoked || detailQuery.isError
      ? null
      : (detailQuery.data?.requestId ?? null);

  // Synchronously suppress protected draft/execution state on renders where revocation is observed (B1-F02).
  const state: PredictionExecutionSnapshot = isAuthorizationOrVisibilityRevoked
    ? {
        ...rawState,
        draft: null,
        draftKey: null,
        execution: null,
        staleState: "fresh",
        staleRefreshError: null,
      }
    : rawState;

  const prepared = useMemo(() => {
    if (!detail) return null;
    return schemaCache.getOrPrepare(detail);
  }, [detail, schemaCache]);

  useEffect(() => {
    if (!isAuthorizationOrVisibilityRevoked) {
      controller.syncDetail(detail, prepared);
    }
  }, [controller, detail, prepared, isAuthorizationOrVisibilityRevoked]);

  const evaluated = useMemo(() => {
    if (!state.draft || !prepared) return null;
    return evaluatePredictionDraft(state.draft, prepared);
  }, [state.draft, prepared]);

  const submissionContext: PredictionSubmissionContext = {
    detail,
    detailRefreshing: detailQuery.isFetching,
    detailFailed: detailQuery.isError || isAuthorizationOrVisibilityRevoked,
    prepared,
    evaluated,
    capabilityGate: predictionCapabilityGate,
  };

  const submissionGuard = controller.evaluateGuard(submissionContext);

  const refetchWrapper = async (): Promise<DetailRefetchOutcome> => {
    const res = await detailQuery.refetch();
    return {
      isError: res.isError,
      data: res.data,
      error: res.error,
    };
  };

  // Route outer page refresh through stale-contract recovery when recovering from a failed
  // provenance-mismatch refresh so a single recovery action advances to awaiting_review (B1-F06).
  const refetchDetail = async (): Promise<void> => {
    const currentStale = controller.getSnapshot().staleState;
    if (currentStale === "refresh_failed" || currentStale === "refreshing") {
      await controller.triggerStaleDetailRefresh(refetchWrapper);
      return;
    }
    await detailQuery.refetch();
  };

  return {
    detail,
    detailRequestId,
    detailPending: discoveryAllowed && detailQuery.isPending,
    detailFetching: detailQuery.isFetching,
    detailFailure,
    prepared,
    evaluated,
    state,
    submissionGuard,
    canSubmit: submissionGuard.allowed,
    refetchDetail,
    setEditorMode: (mode) => controller.setEditorMode(mode),
    resetToExample: () => controller.resetDraftToExample(detail),
    updateRawText: (rawText) => controller.updateRawText(rawText),
    updateInstanceField: (idx, wrapperKey, fieldName, nextValue) =>
      controller.updateInstanceField(idx, wrapperKey, fieldName, nextValue),
    appendInstance: (tpl) => controller.appendInstance(tpl),
    removeInstance: (idx) => controller.removeInstance(idx),
    submitPrediction: () => controller.submitPrediction(submissionContext, refetchWrapper),
    retryStaleRefresh: () => controller.triggerStaleDetailRefresh(refetchWrapper),
    acknowledgeRefreshedContract: () => controller.acknowledgeRefreshedContract(),
  };
}
