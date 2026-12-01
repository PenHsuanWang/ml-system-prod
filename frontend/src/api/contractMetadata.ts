/** Build-input metadata generated from the verified OpenAPI contract bundle. */

import rawMetadata from "./generated/contract-metadata.json";

export interface GeneratedContractDigest {
  readonly file: string;
  readonly role: string;
  readonly sha256: string;
}

export interface ContractBuildMetadata {
  readonly deployment_profile: string;
  readonly provenance_status: "VERIFIED" | "UNVERIFIED";
  readonly manifest_source_revision: string | null;
  readonly observed_git_revision: string | null;
  readonly generator: {
    readonly name: string;
    readonly version: string;
  };
  readonly contracts: {
    readonly management: GeneratedContractDigest;
    readonly prediction: GeneratedContractDigest;
  };
}

export const CONTRACT_BUILD_METADATA: ContractBuildMetadata =
  rawMetadata as ContractBuildMetadata;
