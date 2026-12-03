/**
 * Minimal Published Raw Snapshot handoff contract for future Dataset Workspace (FE-PR08 / B3)
 * and Agent A FE-PR05 Resource Handoff alignment (FE07-T08).
 *
 * Preserves exact backend publication identity (`snapshot_id` + `manifest_digest`) without
 * inventing a Project aggregate, pipeline ID, or EBM-specific input role assignment.
 */

import type { RawSnapshotMetadataResponse } from "../../api/management/client";
import { assertValidResourceIdentifier } from "../../api/transport/urlResolver";

/** Backend SHA-256 hex digest contract (64 lowercase hexadecimal characters). */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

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
 * raw snapshot metadata. Fails closed if `snapshot_id`, `manifest_digest` (64-char hex SHA-256),
 * `content_digest`, `source_configuration_digest`, or core source identity fields are malformed.
 */
export function buildPublishedSnapshotHandoff(
  snapshot: RawSnapshotMetadataResponse,
): PublishedSnapshotHandoff {
  try {
    assertValidResourceIdentifier(snapshot.snapshot_id, "Snapshot ID");
    assertValidResourceIdentifier(snapshot.job_id, "Job ID");
    assertValidResourceIdentifier(snapshot.source_id, "Source ID");
    assertValidResourceIdentifier(snapshot.source_version, "Source version");
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? `Cannot build Dataset Workspace handoff: ${error.message}`
        : "Cannot build Dataset Workspace handoff: malformed publication identifier.",
    );
  }
  if (!isValidSha256Hex(snapshot.manifest_digest)) {
    throw new Error(
      "Cannot build Dataset Workspace handoff: manifest_digest must be a 64-character lowercase SHA-256 hex digest.",
    );
  }
  if (
    !isValidSha256Hex(snapshot.content_digest) ||
    !isValidSha256Hex(snapshot.source_configuration_digest)
  ) {
    throw new Error(
      "Cannot build Dataset Workspace handoff: content_digest and source_configuration_digest must be valid 64-character SHA-256 hex digests.",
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
