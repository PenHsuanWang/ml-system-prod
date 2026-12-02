/**
 * Minimal Published Raw Snapshot handoff contract for future Dataset Workspace (FE-PR08 / B3)
 * and Agent A FE-PR05 Resource Handoff alignment (FE07-T08).
 *
 * Preserves exact backend publication identity (`snapshot_id` + `manifest_digest`) without
 * inventing a Project aggregate, pipeline ID, or EBM-specific input role assignment.
 */

import type { RawSnapshotMetadataResponse } from "../../api/management/client";

export interface PublishedSnapshotReference {
  readonly snapshot_id: string;
  readonly manifest_digest: string;
}

export interface PublishedSnapshotHandoffContext {
  readonly source_id: string;
  readonly source_version: string;
  readonly source_revision: string;
  readonly schema_version: string;
  readonly data_format: string;
}

export interface PublishedSnapshotHandoff extends PublishedSnapshotReference {
  readonly context: PublishedSnapshotHandoffContext;
}

/**
 * Construct an immutable Dataset Workspace handoff reference from authoritative published
 * raw snapshot metadata. Fails closed if `snapshot_id` or `manifest_digest` is absent.
 */
export function buildPublishedSnapshotHandoff(
  snapshot: RawSnapshotMetadataResponse,
): PublishedSnapshotHandoff {
  if (
    typeof snapshot.snapshot_id !== "string" ||
    snapshot.snapshot_id.trim() === "" ||
    typeof snapshot.manifest_digest !== "string" ||
    snapshot.manifest_digest.trim() === ""
  ) {
    throw new Error(
      "Cannot build Dataset Workspace handoff without authoritative snapshot_id and manifest_digest.",
    );
  }
  return Object.freeze({
    snapshot_id: snapshot.snapshot_id,
    manifest_digest: snapshot.manifest_digest,
    context: Object.freeze({
      source_id: snapshot.source_id,
      source_version: snapshot.source_version,
      source_revision: snapshot.source_revision,
      schema_version: snapshot.schema_version,
      data_format: snapshot.data_format,
    }),
  });
}

/** Serialize the exact minimal reference payload `{ snapshot_id, manifest_digest }` for copy/handoff. */
export function serializeSnapshotReferenceJson(reference: PublishedSnapshotReference): string {
  return JSON.stringify(
    {
      snapshot_id: reference.snapshot_id,
      manifest_digest: reference.manifest_digest,
    },
    null,
    2,
  );
}
