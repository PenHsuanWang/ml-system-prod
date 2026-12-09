import type {
  DatasetMetadata, TrainingAttempt, TrainingBinding, TrainingEvaluation, TrainingJobSpec,
  TrainingMetrics, TrainingRecipeDetail, TrainingResourceProfile, TrainingSubmission,
} from "../../api/management/client";
import { TransportError, type JsonResponse } from "../../api/transport/httpClient";
import {
  TRAINING_NONTERMINAL_STATES, TRAINING_TERMINAL_STATES, TRAINING_JOB_OBSERVATION_POLICY,
  classifyObservationState,
} from "../../shared/observation/jobObservation";
import {
  analyzeConfigurationSchema, evaluateConfigDraft, prepareConfigurationSchema,
  type ConfigurationDraft, type PreparedConfigurationSchema,
} from "../../shared/schema/configurationSchema";
import {
  SAFE_RESOURCE_KEY_PATTERN, SAFE_SHA256_DIGEST_PATTERN, isValidImmutableResourceRef,
  verifyDatasetVersionIdentity, type DatasetVersionRef, type ModelBindingRef,
} from "../../shared/workflow/contextHandoff";

export const trainingStates = [...TRAINING_NONTERMINAL_STATES, ...TRAINING_TERMINAL_STATES];
export const isTerminalTraining = (state: string) =>
  classifyObservationState(TRAINING_JOB_OBSERVATION_POLICY, state) === "terminal";

export function invalidTrainingEvidence(response: JsonResponse<unknown>): never {
  throw new TransportError({
    kind: "invalid_response", status: response.status, requestId: response.requestId,
    contentType: response.contentType, errorCode: "INVALID_RESPONSE",
    message: "Training evidence could not be verified.",
  });
}

export function parseDatasetHandoff(value: string): DatasetVersionRef | null {
  if (value.length > 4096) return null;
  const lines = value.trim().split(/\r?\n/).filter(line => line.startsWith("kind=dataset_version "));
  if (lines.length !== 1) return null;
  const match = /^kind=dataset_version dataset_id=([^\s]+) version=([^\s]+)(?: content_digest=([a-f0-9]{64}))?$/.exec(lines[0]!);
  if (!match) return null;
  const ref = {
    kind: "dataset_version", dataset_id: match[1]!, version: match[2]!, content_digest: match[3],
  } as const;
  return validDatasetRef(ref) ? ref : null;
}

export function validDatasetRef(ref: DatasetVersionRef) {
  return ref.dataset_id !== "latest" && isValidImmutableResourceRef(ref);
}

export function datasetCompatibility(dataset: DatasetMetadata, recipe: TrainingRecipeDetail) {
  const ebm = recipe.dataset_schema_version !== null;
  if ([dataset.feature_shape, dataset.features, dataset.signal_order, dataset.pad_order]
      .some(field => field !== null && !Array.isArray(field))) return "unknown";
  if ((ebm && dataset.dataset_schema_version !== null && dataset.dataset_schema_version !== recipe.dataset_schema_version) ||
      (!ebm && dataset.dataset_schema_version === "ebm-feature-snapshot-v1") ||
      (dataset.feature_schema_version !== null && dataset.feature_schema_version !== recipe.input_schema_version) ||
      (dataset.feature_shape !== null && !sameSequence(dataset.feature_shape, recipe.feature_shape))) return "incompatible";
  if (!dataset.feature_schema_version) return "unknown";
  if (ebm) {
    if (!dataset.dataset_schema_version || !dataset.feature_shape || !dataset.signal_order || !dataset.pad_order) return "unknown";
    if (dataset.signal_order.length !== recipe.feature_shape[0] ||
        dataset.signal_order.some(signal => typeof signal !== "string" || !signal) ||
        new Set(dataset.signal_order).size !== dataset.signal_order.length ||
        !sameSequence(dataset.pad_order, ["P1", "P2", "P3", "P4"])) return "incompatible";
  } else {
    if (!dataset.features) return "unknown";
    if (!sameSequence(dataset.features, ["sensor_a", "sensor_b"])) return "incompatible";
  }
  if (dataset.samples) {
    const counts = [dataset.samples.training, dataset.samples.validation, dataset.samples.test];
    if (!counts.every(Number.isSafeInteger)) return "unknown";
    if (counts.some(count => count < 1)) return "incompatible";
  }
  return "compatible";
}

function sameSequence<T>(left: readonly T[], right: readonly T[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function compatibleProfile(profile: TrainingResourceProfile, recipe: TrainingRecipeDetail) {
  return profile.resource_profile_id === recipe.resource_profile_id &&
    Array.isArray(profile.recipes) && profile.recipes.some(ref => ref?.id === recipe.recipe.id && ref.version === recipe.recipe.version);
}

export function prepareTrainingSchema(recipe: TrainingRecipeDetail): PreparedConfigurationSchema {
  const schema = recipe.spec_schema;
  const prepared = prepareConfigurationSchema({
    schema, schemaIdentity: `training-recipe:${recipe.recipe.id}@${recipe.recipe.version}`, envelopeMode: "wrapped_spec",
  });
  if (!prepared.supported || !schema.properties || typeof schema.properties !== "object") return prepared;
  const { schema_version: _schemaVersion, recipe: _recipe, dataset: _dataset, resource_profile_id: _profile, ...properties } = schema.properties as Record<string, unknown>;
  return { ...prepared, structuredForm: analyzeConfigurationSchema({ ...schema, properties }).structuredForm };
}

export function retryDraft(spec: TrainingJobSpec): TrainingSubmission {
  const { schema_version, recipe, dataset, model, training, resource_profile_id, job_id } = spec;
  return {
    spec: { schema_version, recipe, dataset: { id: dataset.id, version: dataset.version }, model, training, resource_profile_id },
    retry_of_job_id: job_id,
  } as TrainingSubmission;
}

export function validateTrainingDraft(
  draft: ConfigurationDraft, prepared: PreparedConfigurationSchema, recipe: TrainingRecipeDetail,
  dataset: DatasetVersionRef, profile: string, retryOf: string | undefined,
): { request: TrainingSubmission; error?: never } | { request?: never; error: string } {
  if (!evaluateConfigDraft(draft, prepared).canSubmit) return { error: "Resolve the recipe schema errors before submission." };
  const request = draft.parsedValue as TrainingSubmission;
  const { spec } = request;
  if (spec.recipe.id !== recipe.recipe.id || spec.recipe.version !== recipe.recipe.version ||
      spec.dataset.id !== dataset.dataset_id || spec.dataset.version !== dataset.version ||
      spec.schema_version !== recipe.submit_example.spec.schema_version ||
      spec.model?.architecture !== recipe.architecture || spec.resource_profile_id !== profile ||
      (request.retry_of_job_id ?? undefined) !== retryOf) {
    return { error: "Recipe, dataset, resource profile and retry origin must match the verified selections." };
  }
  if (spec.model.architecture === "ebm_cnn_v1" && recipe.submit_example.spec.model?.architecture === "ebm_cnn_v1") {
    const config = { ...recipe.submit_example.spec.model.config, ...spec.model.config };
    const defaults = recipe.submit_example.spec.training;
    const settings = { ...defaults, ...spec.training } as Record<string, unknown>;
    if (!config.channels || !config.kernel_sizes || !config.strides ||
        [config.kernel_sizes, config.strides].some(pairs => pairs.length !== config.channels!.length || pairs.some(pair => pair.length !== 2))) {
      return { error: "Each EBM channel layer requires one two-dimensional kernel and stride." };
    }
    if (typeof settings.batch_size !== "number" || typeof settings.rank_group_size !== "number" ||
        settings.batch_size < settings.rank_group_size ||
        ![settings.cdf_anchor_weight, settings.cdf_mean_corr_weight, settings.wafer_rank_weight, settings.reconstruction_weight].some(weight => typeof weight === "number" && weight > 0)) {
      return { error: "EBM batch size must cover the rank group and at least one objective must have positive weight." };
    }
  }
  return { request };
}

export interface TrainingIntentEvidence {
  readonly request: TrainingSubmission;
  readonly datasetDigest: string;
}

function sameTrainingParameter(submitted: unknown, recorded: unknown): boolean {
  if (!Array.isArray(submitted)) return submitted === recorded;
  return Array.isArray(recorded) && submitted.length === recorded.length &&
    submitted.every((value, index) => sameTrainingParameter(value, recorded[index]));
}

function matchesSubmittedFields(submitted: object | undefined, recorded: unknown): boolean {
  if (submitted === undefined) return true;
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return false;
  const fields = recorded as Record<string, unknown>;
  return Object.entries(submitted).every(([key, value]) =>
    Object.hasOwn(fields, key) && sameTrainingParameter(value, fields[key]));
}

export function matchesTrainingSpec(spec: TrainingJobSpec, evidence: TrainingIntentEvidence) {
  const expected = evidence.request.spec;
  // Admission fills omitted fields. Compare explicit JSON values, preserving layer order.
  return spec.schema_version === expected.schema_version &&
    spec.recipe?.id === expected.recipe.id && spec.recipe.version === expected.recipe.version &&
    spec.resource_profile_id === expected.resource_profile_id && spec.model?.architecture === expected.model?.architecture &&
    matchesSubmittedFields(expected.model?.config, spec.model?.config) &&
    matchesSubmittedFields(expected.training, spec.training) &&
    spec.retry_of_job_id === (evidence.request.retry_of_job_id ?? null) &&
    verifyDatasetVersionIdentity({
      kind: "dataset_version", dataset_id: expected.dataset.id, version: expected.dataset.version,
      content_digest: evidence.datasetDigest,
    }, { dataset_id: spec.dataset?.id, version: spec.dataset?.version, content_digest: spec.dataset?.content_digest }).matched;
}

export function validTrainingAttempts(attempts: TrainingAttempt[]) {
  return Array.isArray(attempts) &&
    new Set(attempts.map(value => value?.attempt_id)).size === attempts.length &&
    new Set(attempts.map(value => value?.number)).size === attempts.length &&
    attempts.every(row => row && SAFE_RESOURCE_KEY_PATTERN.test(row.attempt_id) &&
      Number.isSafeInteger(row.number) && row.number >= 1 &&
      typeof row.state === "string" && typeof row.phase === "string" &&
      (row.heartbeat_at === null || Number.isFinite(row.heartbeat_at)));
}

export function validTrainingMetrics(metrics: TrainingMetrics, job: string, attempt: string) {
  if (metrics?.job_id !== job || metrics.attempt_id !== attempt || !Array.isArray(metrics.samples) ||
      metrics.samples.length > 1000) return false;
  if (metrics.status === "unknown") return metrics.samples.length === 0;
  if (metrics.status !== "recorded" || metrics.samples.length === 0) return false;
  let previous = -1;
  return metrics.samples.every(sample => {
    if (!sample || !Number.isInteger(sample.step) || sample.step <= previous || sample.step > 1000 ||
        !sample.values || typeof sample.values !== "object" || Array.isArray(sample.values)) return false;
    previous = sample.step;
    const values = Object.values(sample.values);
    return values.length > 0 && values.every(Number.isFinite);
  });
}

export function trainingBindingRef(binding: TrainingBinding, bindingId: string): ModelBindingRef | null {
  if (binding?.binding_id !== bindingId || typeof binding.registered_name !== "string" ||
      typeof binding.model_version !== "string" || typeof binding.manifest_digest !== "string") return null;
  const ref: ModelBindingRef = {
    kind: "model_binding", binding_id: bindingId, registered_name: binding.registered_name,
    model_version: binding.model_version, manifest_digest: binding.manifest_digest,
  };
  return isValidImmutableResourceRef(ref) ? ref : null;
}

export function validTrainingEvaluation(record: TrainingEvaluation, binding: TrainingBinding, spec: TrainingJobSpec) {
  return record?.model_binding_id === binding.binding_id &&
    record.manifest_digest === binding.manifest_digest && record.dataset_digest === spec.dataset.content_digest &&
    SAFE_RESOURCE_KEY_PATTERN.test(record.evaluation_id) && SAFE_SHA256_DIGEST_PATTERN.test(record.report_digest) &&
    typeof record.decision === "string" && typeof record.policy_version === "string" && typeof record.evaluator_version === "string" &&
    !!record.metrics && typeof record.metrics === "object" && !Array.isArray(record.metrics) &&
    Object.values(record.metrics).every(value => value === null || typeof value === "boolean" || Number.isFinite(value));
}
