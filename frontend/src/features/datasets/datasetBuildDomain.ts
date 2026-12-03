import type {
  DatasetBuilderDetail,
  DatasetBuildRequest,
  DatasetLineage,
  DatasetMetadata,
  RawSnapshotMetadataResponse,
} from "../../api/management/client";
import {
  analyzeConfigurationSchema,
  evaluateConfigDraft,
  prepareConfigurationSchema,
  type ConfigurationDraft,
  type PreparedConfigurationSchema,
} from "../../shared/schema/configurationSchema";
import {
  evaluateHandoffReadback,
  isValidImmutableResourceRef,
  SAFE_SHA256_DIGEST_PATTERN,
  verifyDatasetVersionIdentity,
  verifyRawSnapshotIdentity,
  type DatasetVersionRef,
  type RawSnapshotRef,
} from "../../shared/workflow/contextHandoff";

export type BuildInput = DatasetBuildRequest["inputs"][number];
type BuilderInputContract = Pick<
  DatasetBuilderDetail,
  | "input_roles"
  | "max_input_snapshots"
  | "max_input_bytes"
  | "max_input_records"
>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSnapshotReference(text: string): RawSnapshotRef | null {
  if (text.length > 4096) return null;
  try {
    const data: unknown = JSON.parse(text);
    if (
      !isObject(data) ||
      typeof data.snapshot_id !== "string" ||
      typeof data.manifest_digest !== "string"
    )
      return null;
    const ref: RawSnapshotRef = {
      kind: "raw_snapshot",
      snapshot_id: data.snapshot_id,
      manifest_digest: data.manifest_digest,
    };
    return isValidImmutableResourceRef(ref) ? ref : null;
  } catch {
    return null;
  }
}

export function getBuildInputs(value: unknown): BuildInput[] | null {
  if (!isObject(value) || !Array.isArray(value.inputs)) return null;
  const inputs: BuildInput[] = [];
  for (const input of value.inputs as unknown[]) {
    if (
      !isObject(input) ||
      typeof input.role !== "string" ||
      typeof input.snapshot_id !== "string" ||
      typeof input.manifest_digest !== "string" ||
      !isValidImmutableResourceRef({
        kind: "raw_snapshot",
        snapshot_id: input.snapshot_id,
        manifest_digest: input.manifest_digest,
      })
    )
      return null;
    // Role membership is validated against the selected builder before any read or submission.
    inputs.push({
      role: input.role as BuildInput["role"],
      snapshot_id: input.snapshot_id,
      manifest_digest: input.manifest_digest,
    });
  }
  return inputs;
}

export function checkInputRefs(
  builder: BuilderInputContract,
  inputs: readonly BuildInput[],
): string | null {
  if (inputs.length > builder.max_input_snapshots)
    return "Snapshot count exceeds the builder limit.";
  if (new Set(inputs.map((input) => input.snapshot_id)).size !== inputs.length)
    return "Each snapshot can be assigned only once.";
  const roles = new Set(inputs.map((input) => input.role));
  if (
    roles.size !== builder.input_roles.length ||
    !builder.input_roles.every((role) => roles.has(role))
  ) {
    return "Assign at least one snapshot to each required input role.";
  }
  return null;
}

export function snapshotCompatibility(snapshot: RawSnapshotMetadataResponse) {
  if (!snapshot.schema_version || !snapshot.data_format) {
    return {
      compatible: false,
      reason: "Snapshot format or storage schema is unknown.",
    };
  }
  // Builder input_schema_version describes the rows inside the JSONL envelope.
  // The snapshot metadata describes the outer storage contract shared by both EBM builders.
  if (
    snapshot.schema_version !== "raw-json-object-v1" ||
    snapshot.data_format !== "jsonl"
  ) {
    return {
      compatible: false,
      reason:
        "The builder requires JSONL with the raw-json-object-v1 storage schema.",
    };
  }
  if (
    ![snapshot.size_bytes, snapshot.record_count].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  ) {
    return {
      compatible: false,
      reason: "Usable snapshot byte and record counts are required.",
    };
  }
  return { compatible: true };
}

export function checkSnapshotReadback(
  input: BuildInput,
  snapshot: RawSnapshotMetadataResponse,
) {
  const expected: RawSnapshotRef = { kind: "raw_snapshot", ...input };
  return evaluateHandoffReadback({
    requestedId: input.snapshot_id,
    detail: snapshot,
    isPending: false,
    verifyIdentity: (actual) => verifyRawSnapshotIdentity(expected, actual),
    checkCompatible: snapshotCompatibility,
  });
}

export function inputTotals(
  builder: BuilderInputContract,
  snapshots: readonly RawSnapshotMetadataResponse[],
) {
  const bytes = snapshots.reduce((sum, row) => sum + row.size_bytes, 0);
  const records = snapshots.reduce((sum, row) => sum + row.record_count, 0);
  return {
    bytes,
    records,
    exceedsLimit:
      bytes > builder.max_input_bytes || records > builder.max_input_records,
  };
}

export function prepareBuilderSchema(
  builder: DatasetBuilderDetail,
): PreparedConfigurationSchema {
  const schema = builder.request_schema;
  const prepared = prepareConfigurationSchema({
    schema,
    schemaIdentity: `dataset-builder:${builder.builder_id}@${builder.builder_version}`,
    envelopeMode: "direct",
  });
  if (!prepared.supported || !isObject(schema.properties)) return prepared;
  // The ResourcePicker owns inputs. Project only the structured presentation; retain the
  // compiled full request schema and all fixed constants for both editor modes.
  const {
    inputs: _inputs,
    builder_id: _id,
    builder_version: _version,
    ...fields
  } = schema.properties;
  const { structuredForm } = analyzeConfigurationSchema({
    ...schema,
    properties: fields,
  });
  return { ...prepared, structuredForm };
}

export function checkedBuildDraft(
  draft: ConfigurationDraft,
  prepared: PreparedConfigurationSchema,
  builder: DatasetBuilderDetail,
) {
  const check = evaluateConfigDraft(draft, prepared);
  if (!check.canSubmit || !isObject(draft.parsedValue)) return null;
  const value = draft.parsedValue;
  if (
    value.builder_id !== builder.builder_id ||
    value.builder_version !== builder.builder_version ||
    value.dataset_id === "dataset-demo" ||
    value.dataset_id === "latest" ||
    value.version === "latest"
  )
    return null;
  const inputs = getBuildInputs(value);
  if (!inputs || checkInputRefs(builder, inputs)) return null;
  return value as DatasetBuildRequest;
}

export function datasetRef(metadata: DatasetMetadata): DatasetVersionRef {
  return {
    kind: "dataset_version",
    dataset_id: metadata.dataset_id,
    version: metadata.version,
    content_digest: metadata.content_digest,
  };
}

export function checkLineage(
  lineage: DatasetLineage,
  metadata: DatasetMetadata,
  expectedReceipt?: string,
) {
  const exact = datasetRef(metadata);
  if (!verifyDatasetVersionIdentity(exact, lineage).matched) return false;
  if (lineage.status !== "complete") return true;
  const receipt = lineage.receipt;
  if (
    !receipt ||
    !SAFE_SHA256_DIGEST_PATTERN.test(lineage.receipt_digest ?? "") ||
    (expectedReceipt !== undefined &&
      lineage.receipt_digest !== expectedReceipt) ||
    !receipt.dataset ||
    !receipt.builder ||
    !receipt.configuration ||
    !Array.isArray(receipt.inputs)
  )
    return false;
  if (
    !receipt.inputs.every(
      (input) =>
        input &&
        SAFE_SHA256_DIGEST_PATTERN.test(input.manifest_digest) &&
        SAFE_SHA256_DIGEST_PATTERN.test(input.content_digest) &&
        SAFE_SHA256_DIGEST_PATTERN.test(input.source_configuration_digest),
    )
  )
    return false;
  if (
    !verifyDatasetVersionIdentity(exact, {
      ...receipt.dataset,
      dataset_id: receipt.dataset.id,
    }).matched ||
    (metadata.builder &&
      (receipt.builder.id !== metadata.builder.id ||
        receipt.builder.version !== metadata.builder.version))
  )
    return false;
  if (receipt.receipt_version === "ebm-dataset-build-receipt-v1") return true;
  return (
    receipt.receipt_version === "ebm-dataset-build-receipt-v2" &&
    SAFE_SHA256_DIGEST_PATTERN.test(
      receipt.transformation?.canonical_content_digest ?? "",
    )
  );
}
