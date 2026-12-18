# IDE v2.0 — Multi-Source Independent Data Exploration

A Catalog reader can browse authorized external metadata through Management
without creating a source registration or starting an ML lifecycle. The
foundation qualifies the existing Data Catalog at `/studio/catalog`. Databricks
and Oracle expose exact table lookup and bounded prefix search. S3-compatible
discovery exposes exact object verification and single-directory prefix search
through the same Management API. The unified Explorer integrates these
operations with provider-native Browse, metadata inspection and copy.

## Boundaries

The existing Management process hosts Catalog HTTP, provider-specific
application services, deployment-owned discovery policies and bounded metadata
adapters. Management retains its normal Identity, SQL and platform dependencies.
Discovery itself requires no acquisition worker, RabbitMQ command, new storage,
background synchronization or ML lifecycle operation.

DIE already supplies approved File Batch acquisition, Databricks SQL, Oracle SQL
and S3-compatible acquisition, the immutable Source Catalog, native discovery,
initializer and deployment enrollment. File Batch has no remote discovery
provider. MinIO and AWS S3 belong to the S3-compatible family.

| Provider | Native hierarchy | Identity and scope |
|---|---|---|
| Databricks | Connection → Catalog → Schema → Table → Column | Approved connection, validated identifier path and allowlisted columns |
| Oracle | Connection → Owner → Table → Column | Approved connection, owner, table and exact allowed columns |
| S3 compatible | Connection → Bucket → Prefix → Object → Metadata | Approved connection, bucket, prefix and exact UTF-8 object key. A virtual prefix represents a grouping. |

The Identity permission `ml.catalog.read` grants the domain scope
`ml:catalog:read`. Provider policy further restricts the tenant, actor,
connection and resource. Relevant policies are checked both before and after
remote metadata reads. Browser requests contain validated identifiers, query
bounds and opaque continuations. Provision operators' credentials separately
from acquisition and MLflow credentials. Different filenames, aliases and
configured Oracle usernames are local checks. Site qualification verifies the
actual remote users, IAM principals and grants.

Source registration and acquisition approval, snapshot and dataset lineage,
training, model registration, tracking, deployment, Serving and Gateway
contracts remain governed by their existing rules. Discovery metadata conveys
no extraction approval or reliable revision history.

## Availability and verification

An enabled provider is configured. An approved connection in a list represents
a matching grant. A successful authorized metadata read is the evidence of
remote availability for that operation. An empty or filtered page describes
only the visible results returned for that page. Authorization denials,
dependency failures, deadlines and capacity exhaustion retain their current
HTTP semantics. Invalid enabled native enrollment can fail Management startup.
A runtime provider failure does not disable an unrelated provider.

The Explorer uses authoritative provider flags and independent Catalog
authorization. Find submits the active provider scope. Verify accepts an
exact identity under an authorized connection. The frontend validates returned
identity, binds continuations to the session and submitted scope, and
discards obsolete observations on provider or scope changes.
[Explorer behavior](../frontend/data-discovery-experience.md#unified-multi-source-workspace)

The lookup and search semantics below define interpretation for IDE-PR02–05.
Existing browse response types and HTTP error codes still apply.

| Result | Required evidence |
|---|---|
| `found` | Authorized remote read returns the exact identity. |
| `not_visible` | A complete bounded authorized query found no visible exact match. |
| `inconclusive` | Work budgets or incomplete pagination prevent a conclusive result. |
| `restricted` | The existing Identity permission or provider policy denies the operation. |
| `unavailable` | The configured runtime or provider dependency fails. |
| `timeout` | The existing metadata deadline expires. |

Use validated exact relational identifiers and bound metadata values. Enforce
existing scope filters before and after each provider read. Keep S3 to
ListObjectsV2. Compare the full UTF-8 key, distinguish objects from prefixes,
and make limits, continuation and incomplete verification explicit. Leave
content preview to a separately governed work package.

Databricks exposes exact table verification and catalog/schema-scoped
literal-prefix search through the same Catalog service and metadata worker.
Exact lookup reports `found`, `not_visible` or `inconclusive`. Search exposes
bounded page progress even when filtering removes every item in a page.
[Databricks discovery API](../multi-source-catalog-discovery.md#databricks-exact-lookup-and-prefix-search)

Oracle verifies an exact owner/table identity and searches one owner at a time
using explicit table grants. It checks returned parent identity before
projecting metadata and enforces the uppercase literal prefix at readback.
Both operations use the existing native runtime and HTTP disconnect behavior.
[Oracle discovery API](../multi-source-catalog-discovery.md#oracle-exact-lookup-and-prefix-search)

S3-compatible Browse, Exact Lookup and Scoped Search use one bounded `ListObjectsV2` call
per page, with explicit bucket and key-prefix policy and a verified signed
request. One startup-loaded connection mode governs response identity decoding
in all three operations. Exact keys, directory marker objects and virtual prefixes
retain distinct evidence. Browse and search continuations bind different query
identities. [S3 discovery API](../multi-source-catalog-discovery.md#s3-exact-object-lookup-and-prefix-search)

## Execution model

Databricks has its own bounded spawned metadata worker and SQL deadline. The
default operating budgets are a 90-second outer deadline and an 80-second SQL
cap. Browser cancellation can discard the result. The Backend request remains
bounded and does not provide immediate remote cancellation.

Oracle and S3 share two process slots per Management process by default, a
30-second deadline and a 256 KiB response bound. Native HTTP disconnect
signals the worker waiter to stop and reap its local child. An operation on
one provider can temporarily consume shared capacity that the other needs.
Capacity is reused after physical cleanup is confirmed. Cleanup makes at most
two forced-stop attempts. If exit remains unconfirmed, Management logs the
failure and withholds that slot until the affected Management workload is
safely replaced. Local child termination does not attest to remote-side query
termination. S3 cursor state
is bounded and local to each Management process, so a reader resumes from the
approved prefix after expiry or instance replacement.

## Delivery sequence

| PR | Work |
|---|---|
| IDE-PR01 | Qualify independent enablement, authorization, bounded execution and existing browser interactions |
| IDE-PR02 | Databricks API exact lookup and scoped literal-prefix search |
| IDE-PR03 | Oracle exact lookup and scoped table search |
| IDE-PR04 | S3-compatible exact object lookup and scoped prefix search |
| IDE-PR05 | Unified provider-native explorer experience |
| IDE-PR06 | Integrated browser, runtime and enterprise site qualification |
| IDE-PR07 | Optional governed content preview after separate approval |

The first six packages form the MVP roadmap. IDE-PR01 makes the foundation
available for engineering review. Site evidence and release authority follow
their existing process.

[ADR-023](../adr/023-governed-metadata-discovery.md) ·
[Independent qualification and operator guide](../deployment/independent-data-exploration-qualification.md)
