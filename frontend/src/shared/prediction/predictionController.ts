/**
 * Shared reactive prediction execution controller & React hook (FE-PR03 / FE-PR06).
 *
 * Single authoritative runtime prediction engine shared by the Model Service Portal
 * (Endpoint Detail & Prediction Playground) and the preserved M1 Integration Spike
 * (`PredictionSpikePanel`). Eliminates duplicate submission paths, schema caches,
 * provenance comparisons, and race-handling logic.
 *
 * Security & correctness invariants:
 * - Zero automatic retries on `POST /api/v1/prediction/predict`.
 * - Synchronous in-flight mutex prevents duplicate concurrent submissions on rapid double-clicks.
 * - Session epoch fencing, AbortController cancellation, endpoint-switch fencing, and
 *   unmount cleanup guarantee late responses never mutate current UI state.
 * - Authoritative detail failure (including 403 after a cached read) hides previously
 *   cached protected endpoint detail immediately.
 * - Generation/provenance mismatch preserves the executed result with its actual provenance,
 *   blocks further submission, refreshes authoritative detail, and requires explicit user review.
 */

import { useQuery } from "@tanstack/react-query";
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

export interface ExecutedPredictionState {
  readonly endpointId: string;
  readonly discoveredAtSubmit: CapturedEndpointIdentity;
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

export interface PredictionSubmissionContext {
  readonly detail: EndpointDetail | null;
  readonly detailRefreshing: boolean;
  readonly detailFailed: boolean;
  readonly prepared: PreparedPredictionContract | null;
  readonly evaluated: EvaluatedPredictionDraft | null;
  readonly capabilityGate: PredictionCapabilityGate;
}

/**
 * Framework-free reactive controller for prediction draft editing, explicit submission,
 * duplicate-click prevention, session/endpoint fencing, and stale-contract refresh.
 */
export class PredictionExecutionController {
  readonly #runtime: FrontendRuntime;
  readonly #listeners = new Set<() => void>();
  #snapshot: PredictionExecutionSnapshot;
  #submitSeq = 0;
  #inFlight = false;
  #submitAbort: AbortController | null = null;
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

  #emit(next: PredictionExecutionSnapshot): void {
    this.#snapshot = next;
    for (const listener of this.#listeners) {
      listener();
    }
  }

  /**
   * Synchronize endpoint or session epoch changes.
   * Immediately aborts in-flight requests and clears prior endpoint execution results so
   * late responses from a previous endpoint or session can never populate new context.
   */
  syncContext(endpointId: string | null, sessionEpoch: number): void {
    if (this.#disposed) return;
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
   * changes. Preserves any prior execution result for the same endpoint so provenance
   * comparisons remain visible after a generation-change refresh.
   */
  syncDetail(detail: EndpointDetail | null, prepared: PreparedPredictionContract | null): void {
    if (this.#disposed) return;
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
    if (this.#disposed || this.#snapshot.editorMode === mode) return;
    this.#emit({ ...this.#snapshot, editorMode: mode });
  }

  resetDraftToExample(detail: EndpointDetail | null): void {
    if (this.#disposed || !detail?.request_example) return;
    this.#emit({
      ...this.#snapshot,
      draft: createPredictionDraftFromExample(detail.request_example),
      submitError: null,
    });
  }

  updateRawText(rawText: string): void {
    if (this.#disposed) return;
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
    if (this.#disposed || !this.#snapshot.draft) return;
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
    if (this.#disposed || !this.#snapshot.draft) return;
    this.#emit({
      ...this.#snapshot,
      draft: appendDraftInstance(this.#snapshot.draft, templateInstance),
    });
  }

  removeInstance(instanceIndex: number): void {
    if (this.#disposed || !this.#snapshot.draft) return;
    this.#emit({
      ...this.#snapshot,
      draft: removeDraftInstance(this.#snapshot.draft, instanceIndex),
    });
  }

  acknowledgeRefreshedContract(): void {
    if (this.#disposed || this.#snapshot.staleState !== "awaiting_review") return;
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
    refetchDetail: () => Promise<{ readonly isError: boolean; readonly data?: unknown; readonly error?: unknown }>,
    initiatingEpoch: number = this.#runtime.sessionManager.getSnapshot().epoch,
    expectedSubmitSeq: number = this.#submitSeq,
    expectedEndpointId: string | null = this.#snapshot.endpointId,
  ): Promise<void> {
    if (this.#disposed || !expectedEndpointId) return;
    this.#emit({
      ...this.#snapshot,
      staleState: "refreshing",
      staleRefreshError: null,
    });
    const refreshResult = await refetchDetail();
    if (
      this.#disposed ||
      this.#submitSeq !== expectedSubmitSeq ||
      this.#snapshot.endpointId !== expectedEndpointId ||
      this.#runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
    ) {
      return;
    }
    if (refreshResult.isError || !refreshResult.data) {
      this.#emit({
        ...this.#snapshot,
        staleState: "refresh_failed",
        staleRefreshError: normalizeApiFailure(
          refreshResult.error ?? new Error("Endpoint detail refresh failed"),
          { service: "prediction", operationKind: "read" },
        ),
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
    refetchDetail: () => Promise<{ readonly isError: boolean; readonly data?: unknown; readonly error?: unknown }>,
  ): Promise<void> {
    if (this.#disposed || this.#inFlight) {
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
        this.#disposed ||
        this.#submitSeq !== submitSeq ||
        this.#snapshot.endpointId !== targetEndpointId ||
        this.#runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
      ) {
        return;
      }
      const comparison = compareProvenanceWithDiscovery(capturedIdentity, res.data.provenance);
      this.#emit({
        ...this.#snapshot,
        execution: {
          endpointId: targetEndpointId,
          discoveredAtSubmit: capturedIdentity,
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
        this.#disposed ||
        this.#submitSeq !== submitSeq ||
        this.#snapshot.endpointId !== targetEndpointId ||
        this.#runtime.sessionManager.getSnapshot().epoch !== initiatingEpoch
      ) {
        return;
      }
      this.#emit({
        ...this.#snapshot,
        submitError: normalizeApiFailure(error, {
          service: "prediction",
          operationKind: "mutation",
        }),
      });
    } finally {
      if (this.#submitSeq === submitSeq) {
        this.#inFlight = false;
        if (!this.#disposed) {
          this.#emit({
            ...this.#snapshot,
            submitting: false,
          });
        }
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#submitSeq += 1;
    this.#inFlight = false;
    this.#submitAbort?.abort();
    this.#submitAbort = null;
    this.#listeners.clear();
  }
}

export interface UsePredictionEndpointOptions {
  readonly runtime: FrontendRuntime;
  readonly session: SessionSnapshot;
  readonly endpointId: string | null;
  readonly advertisedDetailUrl?: string | undefined;
  readonly predictionCapabilityGate: PredictionCapabilityGate;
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
  const { runtime, session, endpointId, advertisedDetailUrl, predictionCapabilityGate } = options;
  const principal = session.principal;

  const [schemaCache] = useState(() => new PredictionSchemaCache(16));
  const controllerRef = useRef<PredictionExecutionController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = new PredictionExecutionController(runtime, endpointId);
  }
  const controller = controllerRef.current;

  useEffect(() => {
    return () => {
      schemaCache.clear();
      controller.dispose();
    };
  }, [schemaCache, controller]);

  useEffect(() => {
    controller.syncContext(endpointId, session.epoch);
  }, [controller, endpointId, session.epoch]);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const detailQuery = useQuery({
    queryKey:
      principal && endpointId
        ? buildProtectedQueryKeyFromPrincipal(
            CONTRACT_BUILD_METADATA.deployment_profile,
            session.epoch,
            principal,
            "prediction",
            "endpoint-detail",
            [endpointId],
          )
        : ["anonymous", "prediction", "endpoint-detail"],
    enabled: Boolean(principal && session.status === "authenticated" && endpointId),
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

  // Hide previously cached protected detail whenever authoritative retrieval fails (B1-V25).
  const detail: EndpointDetail | null = detailQuery.isError
    ? null
    : (detailQuery.data?.data ?? null);
  const detailRequestId = detailQuery.isError ? null : (detailQuery.data?.requestId ?? null);

  const prepared = useMemo(() => {
    if (!detail) return null;
    return schemaCache.getOrPrepare(detail);
  }, [detail, schemaCache]);

  useEffect(() => {
    controller.syncDetail(detail, prepared);
  }, [controller, detail, prepared]);

  const evaluated = useMemo(() => {
    if (!state.draft || !prepared) return null;
    return evaluatePredictionDraft(state.draft, prepared);
  }, [state.draft, prepared]);

  const submissionContext: PredictionSubmissionContext = {
    detail,
    detailRefreshing: detailQuery.isFetching,
    detailFailed: detailQuery.isError,
    prepared,
    evaluated,
    capabilityGate: predictionCapabilityGate,
  };

  const submissionGuard = controller.evaluateGuard(submissionContext);

  const refetchWrapper = async () => {
    const res = await detailQuery.refetch();
    return {
      isError: res.isError,
      data: res.data,
      error: res.error,
    };
  };

  return {
    detail,
    detailRequestId,
    detailPending: detailQuery.isPending,
    detailFetching: detailQuery.isFetching,
    detailFailure,
    prepared,
    evaluated,
    state,
    submissionGuard,
    canSubmit: submissionGuard.allowed,
    refetchDetail: async () => {
      await detailQuery.refetch();
    },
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
