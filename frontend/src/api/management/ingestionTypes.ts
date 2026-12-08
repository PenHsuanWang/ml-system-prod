import type { components } from "../generated/management";

type Schemas = components["schemas"];
type IngestionSchema<Key extends string, DisabledShape> =
  Key extends keyof Schemas ? Schemas[Key] : DisabledShape;

// Disabled runtimes omit ingestion routes and schemas entirely. The fallback only describes
// what gated callers type-check against and never adds routes or capabilities to the bundle.
export type IngestionJobState =
  | "QUEUED"
  | "ACQUIRING"
  | "VALIDATING"
  | "PUBLISHING"
  | "PUBLISHED"
  | "RETRY_WAIT"
  | "NEEDS_RECONCILIATION"
  | "FAILED"
  | "CANCELLED";

export type AvailableSourceItem = IngestionSchema<
  "AvailableSourceResponse",
  {
    adapter_type: string;
    data_format: string;
    limits: { [key: string]: number };
    schema_version: string;
    source_id: string;
    version: string;
  }
>;

export type AvailableSourcePageResponse = IngestionSchema<
  "AvailableSourcePage",
  {
    has_more: boolean;
    items: AvailableSourceItem[];
    limit: number;
    next_offset: number | null;
  }
>;

export type IngestionSubmitRequestBody = IngestionSchema<
  "IngestionSubmitRequest",
  {
    max_bytes?: number | null;
    max_records?: number | null;
    source_id: string;
    source_version: string;
    timeout_seconds?: number | null;
  }
>;

export type IngestionJobMetadataResponse = IngestionSchema<
  "IngestionJobMetadata",
  {
    attempt_count: number;
    attempt_id: string | null;
    cancel_requested: boolean;
    created_at: number;
    deadline: number;
    error_code: string | null;
    job_id: string;
    result_url: string;
    revision: number;
    snapshot_id: string;
    source_id: string;
    source_version: string;
    state: IngestionJobState;
    status_url: string;
  }
>;

export type IngestionJobPageResponse = IngestionSchema<
  "MetadataPage_IngestionJobMetadata_",
  {
    items: IngestionJobMetadataResponse[];
    limit: number;
    next_offset: number | null;
    offset: number;
  }
>;

export type RawSnapshotMetadataResponse = IngestionSchema<
  "RawSnapshotMetadata",
  {
    content_digest: string;
    created_at: number;
    data_format: string;
    job_id: string;
    manifest_digest: string;
    record_count: number;
    schema_version: string;
    size_bytes: number;
    snapshot_id: string;
    source_configuration_digest: string;
    source_id: string;
    source_revision: string;
    source_version: string;
  }
>;

export type RawSnapshotPageResponse = IngestionSchema<
  "MetadataPage_RawSnapshotMetadata_",
  {
    items: RawSnapshotMetadataResponse[];
    limit: number;
    next_offset: number | null;
    offset: number;
  }
>;
