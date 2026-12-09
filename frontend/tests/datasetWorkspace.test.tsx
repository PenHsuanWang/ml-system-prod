import { act, StrictMode } from "react";
import { expect, it, vi } from "vitest";

import type {
  DatasetBuilderDetail,
  DatasetBuildJob,
  DatasetBuildRequest,
  DatasetLineage,
  DatasetMetadata,
  RawSnapshotMetadataResponse,
} from "../src/api/management/client";
import { App } from "../src/app/App";
import { createFrontendRuntime } from "../src/app/sessionRuntime";
import type { DualCapabilityState } from "../src/app/routeGuard";
import {
  checkedBuildDraft,
  checkInputRefs,
  checkLineage,
  checkSnapshotReadback,
  inputTotals,
  parseSnapshotReference,
  prepareBuilderSchema,
} from "../src/features/datasets/datasetBuildDomain";
import {
  createConfigDraftFromExample,
  evaluateConfigDraft,
  updateConfigDraftField,
  updateConfigDraftRawText,
} from "../src/shared/schema/configurationSchema";
import {
  installReactStrictModeDom,
  TestElement,
  TestEvent,
  type TestNode,
} from "./helpers/reactStrictModeDom";

const origin = "http://127.0.0.1:8080";
const datasetPath = "/mgmt/api/v1/datasets/synthetic-ds/versions/v1";
const jobsPath = "/mgmt/api/v1/datasets/build-jobs";
const sha = (char: string) => char.repeat(64);
const identityLinks = {
  login_url: "/mgmt/api/v1/identity/login",
  logout_url: "/mgmt/api/v1/identity/logout",
  me_url: "/mgmt/api/v1/identity/me",
};
const mgmtInfo = {
  service: "management" as const,
  swagger_url: "/mgmt/docs",
  redoc_url: "/mgmt/redoc",
  openapi_url: "/mgmt/openapi.json",
  capabilities_url: "/mgmt/api/v1/platform/capabilities",
  identity: identityLinks,
  sign_in: "POST /mgmt/api/v1/identity/login",
};
const inputRoles = ["fdc", "wafer"] as const;
const publishedSnapshot = (role: string): RawSnapshotMetadataResponse => ({
  snapshot_id: `snap-${role}`,
  job_id: `ingest-${role}`,
  source_id: `source-${role}`,
  source_version: "v1",
  source_configuration_digest: sha("a"),
  manifest_digest: sha("b"),
  content_digest: sha("c"),
  schema_version: "raw-json-object-v1",
  data_format: "jsonl",
  size_bytes: 500,
  record_count: 10,
  created_at: 1_700_000_000,
  source_revision: "synthetic",
});
const published = inputRoles.map(publishedSnapshot);
const exactInputs = published.map((snapshot, index) => ({
  role: inputRoles[index]!,
  snapshot_id: snapshot.snapshot_id,
  manifest_digest: snapshot.manifest_digest,
}));
const payload: DatasetBuildRequest = {
  builder_id: "ebm-dataset-builder",
  builder_version: "1.0.0",
  dataset_id: "synthetic-ds",
  version: "v1",
  configuration: {
    recipe_id: "synthetic-recipe",
    segment_id: 1,
    split_seed: 43,
    log1p: true,
  },
  inputs: exactInputs,
};
const keySchema = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$",
};
function builder(
  version: DatasetBuildRequest["builder_version"],
): DatasetBuilderDetail {
  return {
    builder_id: payload.builder_id,
    builder_version: version,
    input_schema_version:
      version === "1.0.0" ? "ebm-raw-input-v1" : "ebm-native-row-v1",
    output_schema_version: "ebm-feature-snapshot-v1",
    input_roles: [...inputRoles],
    feature_shape: [7, 4, 9, 31],
    max_input_snapshots: 32,
    max_input_bytes: 16_000_000,
    max_input_records: version === "1.0.0" ? 8192 : 50000,
    ...(version === "2.0.0" ? { native_limits: { row_bytes: 4096 } } : {}),
    submit_example: {
      ...payload,
      builder_version: version,
      dataset_id: "example-ebm",
      configuration: { ...payload.configuration, recipe_id: "example-recipe" },
      inputs: exactInputs.map((input) => ({
        ...input,
        snapshot_id: `example-${input.role}`,
      })),
    },
    request_schema: {
      type: "object",
      additionalProperties: false,
      required: [
        "builder_id",
        "builder_version",
        "dataset_id",
        "version",
        "configuration",
        "inputs",
      ],
      properties: {
        builder_id: { type: "string", const: payload.builder_id },
        builder_version: { type: "string", const: version },
        dataset_id: keySchema,
        version: keySchema,
        configuration: {
          type: "object",
          additionalProperties: false,
          required: ["recipe_id", "segment_id"],
          properties: {
            recipe_id: keySchema,
            segment_id: { type: "integer", minimum: 1, maximum: 2147483647 },
            split_seed: { type: "integer", minimum: 0 },
            log1p: { type: "boolean" },
          },
        },
        inputs: {
          type: "array",
          minItems: 2,
          maxItems: 32,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["role", "snapshot_id", "manifest_digest"],
            properties: {
              role: { type: "string", enum: inputRoles },
              snapshot_id: keySchema,
              manifest_digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
            },
          },
        },
      },
    },
  };
}
const metadata: DatasetMetadata = {
  dataset_id: payload.dataset_id,
  version: payload.version,
  visibility: "tenant",
  content_digest: sha("d"),
  created_at: 1_700_000_000,
  dataset_schema_version: "ebm-feature-snapshot-v1",
  feature_schema_version: null,
  feature_shape: [7, 4, 9, 31],
  features: null,
  signal_order: null,
  pad_order: null,
  feature_config: null,
  samples: null,
  lineage_status: "recorded",
  builder: { id: payload.builder_id, version: "2.0.0" },
};
const lineage: DatasetLineage = {
  dataset_id: metadata.dataset_id,
  version: metadata.version,
  content_digest: metadata.content_digest,
  status: "complete",
  reason: null,
  receipt_digest: sha("e"),
  receipt: {
    receipt_version: "ebm-dataset-build-receipt-v2",
    tenant_id: "tenant-b3",
    builder: { id: payload.builder_id, version: "2.0.0" },
    dataset: {
      id: metadata.dataset_id,
      version: metadata.version,
      content_digest: metadata.content_digest,
    },
    configuration: {
      ...payload.configuration,
      raw_input_schema: "ebm-raw-input-v1",
      alignment_policy: "common_interval_utc_1hz_linear_no_extrapolation_v1",
      split_policy: "sha256_lot_approximately_60_20_20_v1",
      feature_version: "fdc_spectrogram_v1",
    },
    inputs: published.map(
      ({ job_id: _job, created_at: _time, ...row }, index) => ({
        ...row,
        role: inputRoles[index]!,
      }),
    ),
    transformation: {
      id: "ebm-canonical-transform",
      version: "1.0.0",
      input_contract: "ebm-native-row-v1",
      canonical_contract: "ebm-raw-input-v1",
      quality_policy: "ebm-native-strict-v1",
      canonical_content_digest: sha("f"),
      native_fdc_rows: 20,
      native_wafer_rows: 4,
      selected_observations: 20,
      canonical_traces: 4,
      selected_lots: 2,
      selected_wafers: 4,
    },
  },
};

const job = (state: DatasetBuildJob["state"]): DatasetBuildJob => ({
  job_id: "build-job1",
  dataset_id: payload.dataset_id,
  version: payload.version,
  state,
  spec_digest: sha("a"),
  created_at: 1_700_000_001,
  updated_at: 1_700_000_002,
  deadline: 1_700_001_001,
  attempt_count: 1,
  error_code: null,
  status_url: `${jobsPath}/build-job1`,
  result_url: `${jobsPath}/build-job1/result`,
});
const successResult = {
  job_id: "build-job1",
  dataset_id: metadata.dataset_id,
  version: metadata.version,
  content_digest: metadata.content_digest,
  receipt_digest: lineage.receipt_digest,
  dataset_url: datasetPath,
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "X-Request-ID": "req-b3" },
  });
const page = (
  items: unknown[],
  offset = 0,
  next_offset: number | null = null,
) => json({ items, limit: 25, offset, next_offset });

function find(
  node: TestNode,
  test: (element: TestElement) => boolean,
): TestElement | undefined {
  if (node instanceof TestElement && test(node)) return node;
  for (const child of node.childNodes) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return undefined;
}

async function mount(
  initialPath: string,
  permissions: string[],
  capabilityIds: string[],
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
) {
  const dom = installReactStrictModeDom();
  vi.stubGlobal("location", new URL(initialPath, origin));
  const runtime = createFrontendRuntime({
    origin,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input), origin);
      if (url.pathname === "/mgmt/api/v1/platform/info") return json(mgmtInfo);
      if (url.pathname.endsWith("/identity/login"))
        return json({
          access_token: "synthetic-b3",
          token_type: "bearer",
          expires_in: 3600,
        });
      if (url.pathname.endsWith("/identity/me"))
        return json({
          user_id: "user-b3",
          tenant_id: "tenant-b3",
          username: "user-b3",
          permissions,
        });
      if (url.pathname.endsWith("/identity/logout"))
        return new Response(null, { status: 204 });
      return handler(url, init);
    },
  });
  runtime.sessionManager.applyIdentityDiscovery(mgmtInfo, null);
  await runtime.sessionManager.login({
    tenant_id: "tenant-b3",
    username: "user-b3",
    password: "fixture-password",
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.container as unknown as HTMLElement);
  const setCapabilities = (ids: string[]) => {
    const capabilitiesOverride: DualCapabilityState = {
      management: ids.length
        ? {
            status: "available",
            requestId: null,
            items: ids.map((id) => ({
              id,
              method: "GET",
              url: datasetPath,
              description: id,
              known: true,
              exposedInProxy: true,
            })),
          }
        : { status: "empty", items: [], requestId: null },
      prediction: { status: "empty", items: [], requestId: null },
    };
    return act(async () =>
      root.render(
        <StrictMode>
          <App
            runtime={runtime}
            initialPath={initialPath}
            capabilitiesOverride={capabilitiesOverride}
          />
        </StrictMode>,
      ),
    );
  };
  await setCapabilities(capabilityIds);
  const id = (value: string) =>
    find(dom.container, (e) => e.getAttribute("data-testid") === value);
  const control = (label: string, tag = "BUTTON") =>
    find(
      dom.container,
      (element) =>
        element.tagName === tag && element.textContent.trim() === label,
    );
  async function until(assert: () => void) {
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
      });
      assert();
    });
  }
  async function click(element: TestElement | undefined, count = 1) {
    expect(element).toBeDefined();
    await act(async () => {
      for (let i = 0; i < count; i++)
        element!.dispatchEvent(
          Object.assign(new TestEvent("click", { bubbles: true }), {
            button: 0,
          }),
        );
    });
  }
  return {
    ...dom,
    runtime,
    setCapabilities,
    id,
    control,
    until,
    click,
    close: async () => {
      await act(async () => {
        root.unmount();
        runtime.dispose();
        await Promise.resolve();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      vi.unstubAllGlobals();
      dom.teardown();
    },
  };
}

async function assignPasted(ui: Awaited<ReturnType<typeof mount>>, input: typeof exactInputs[number]) {
  await act(async () => {
    const select = ui.id("build-input-role")!;
    select.value = input.role;
    select.dispatchEvent(new TestEvent("change", { bubbles: true }));
    ui.setInputValue(ui.id("build-input-reference")!, JSON.stringify(input));
  });
  await ui.click(ui.control("Assign pasted reference"));
}

it("DS-01–06: renders distinct builder cards without detail probes and fails closed on an unsupported exact schema", async () => {
  const requests: string[] = [];
  const ui = await mount("/studio/builders", ["ml:dataset:manage", "ml:ingestion:read"],
    ["dataset-build", "snapshot-read"], (url) => {
      requests.push(url.pathname);
      if (url.pathname.endsWith("/datasets/builders")) {
        return json((["1.0.0", "2.0.0"] as const).map((version) => {
          const detail = builder(version);
          return {
            builder_id: detail.builder_id, builder_version: detail.builder_version,
            input_schema_version: detail.input_schema_version, output_schema_version: detail.output_schema_version,
          };
        }));
      }
      if (url.pathname.endsWith("/versions/2.0.0")) {
        return json({ ...builder("2.0.0"), request_schema: { $ref: "https://fixture.invalid/build.json" } });
      }
      return json({}, 404);
    });
  try {
    await ui.until(() => expect(ui.id("dataset-builder-cards")).toBeDefined());
    expect(ui.id("configure-builder-ebm-dataset-builder-1.0.0")).toBeDefined();
    expect(ui.id("configure-builder-ebm-dataset-builder-2.0.0")).toBeDefined();
    expect(requests.filter((path) => path.includes("/versions/"))).toEqual([]);
    expect(ui.id("dataset-build-step")).toBeUndefined();
    await ui.click(ui.id("configure-builder-ebm-dataset-builder-2.0.0"));
    await ui.until(() => expect(ui.container.textContent).toContain("Unsupported builder request schema"));
    expect(new Set(requests.filter((path) => path.includes("/versions/")))).toEqual(new Set([
      "/mgmt/api/v1/datasets/builders/ebm-dataset-builder/versions/2.0.0",
    ]));
    expect(ui.id("dataset-build-step")).toBeUndefined();
  } finally {
    await ui.close();
  }
});

it("DS-10–27: verifies the assigned inputs against exact aggregate limits and fences obsolete readback", async () => {
  const extra = publishedSnapshot("extra-fdc");
  const invalid = { ...publishedSnapshot("wrong-format"), schema_version: "unknown" };
  const snapshots = [...published, extra, invalid];
  const reads: string[] = [];
  const holds: Array<{ signal: AbortSignal; resolve: (value: Response) => void }> = [];
  let responseMode: "bytes" | "records" | "pending" | "valid" = "bytes";
  const ui = await mount("/studio/builders/ebm-dataset-builder/versions/1.0.0",
    ["ml:dataset:manage", "ml:ingestion:read"], ["dataset-build", "snapshot-read"],
    (url, init) => {
      if (url.pathname.includes("/builders/")) {
        return json({ ...builder("1.0.0"), max_input_snapshots: 3, max_input_bytes: 1800, max_input_records: 40 });
      }
      if (url.pathname.endsWith("/ingestion/snapshots")) {
        const offset = Number(url.searchParams.get("offset"));
        return json({ items: offset ? snapshots : [], offset, limit: 25, next_offset: offset ? null : 25 });
      }
      const row = snapshots.find((item) => url.pathname.endsWith("/" + item.snapshot_id));
      if (!row) return json({}, 404);
      reads.push(row.snapshot_id);
      if (responseMode === "pending") {
        return new Promise((resolve) => holds.push({ signal: init!.signal!, resolve }));
      }
      return json({
        ...row,
        size_bytes: responseMode === "bytes" && row === extra ? 1200 : row.size_bytes,
        record_count: responseMode === "records" && row === extra ? 30 : row.record_count,
      });
    });
  try {
    await ui.until(() => expect(ui.id("build-snapshot-picker-table")).toBeDefined());
    expect(ui.control("Verify selected inputs")?.disabled).toBe(true);
    await ui.click(ui.control("Next page"));
    const select = ui.id("build-input-role")!;
    await act(async () => {
      select.value = "fdc";
      select.dispatchEvent(new TestEvent("change", { bubbles: true }));
    });
    await ui.until(() => expect(ui.id("build-snapshot-picker-select-snap-fdc")?.disabled).toBe(false));
    expect(ui.id("build-snapshot-picker-select-snap-wrong-format")?.disabled).toBe(true);
    await ui.click(ui.id("build-snapshot-picker-select-snap-fdc"));
    await assignPasted(ui, { ...exactInputs[0]!, role: "wafer" });
    expect(ui.container.textContent).toContain("This snapshot is already assigned");
    await assignPasted(ui, { role: "fdc", snapshot_id: extra.snapshot_id, manifest_digest: extra.manifest_digest });
    await assignPasted(ui, exactInputs[1]!);
    expect(ui.container.textContent).toContain("2 assigned");
    expect(reads).toEqual([]);
    expect(ui.id("dataset-build-to-configure")?.disabled).toBe(true);
    for (const mode of ["bytes", "records"] as const) {
      responseMode = mode;
      await ui.click(ui.control("Verify selected inputs"));
      await ui.until(() => expect(ui.container.textContent).toContain("exceed this builder’s aggregate limit"));
      expect(ui.id("dataset-build-to-configure")?.disabled).toBe(true);
    }
    expect(reads).toEqual(["snap-fdc", "snap-extra-fdc", "snap-wafer", "snap-fdc", "snap-extra-fdc", "snap-wafer"]);

    responseMode = "pending";
    await ui.click(ui.control("Verify selected inputs"));
    await ui.until(() => expect(holds).toHaveLength(1));
    await ui.click(ui.control("Remove snap-extra-fdc"));
    expect(holds[0]!.signal.aborted).toBe(true);
    await act(async () => holds[0]!.resolve(json(published[0])));
    expect(ui.id("build-verified-inputs")).toBeUndefined();

    responseMode = "valid";
    await ui.click(ui.control("Verify selected inputs"));
    await ui.until(() => expect(ui.id("build-verified-inputs")?.textContent).toContain("2 snapshots"));
    expect(ui.id("dataset-build-to-configure")?.disabled).toBe(false);
  } finally {
    await ui.close();
  }
});

it("retains exact admission under navigation, recovery denial, and an invalid 202, then resolves by identical replay", async () => {
  const posts: { body: string; key: string | null }[] = [];
  let resolveFirst: (response: Response) => void = () => undefined;
  const postFirst = new Promise<Response>((resolve) => {
    resolveFirst = resolve;
  });
  let snapshotDenied = false;
  let oversizedRecovery = false;
  const snapshotReads = new Set<string>();
  const ui = await mount(
    "/studio/builders/ebm-dataset-builder/versions/1.0.0",
    ["ml:dataset:manage", "ml:ingestion:read"],
    ["dataset-build", "snapshot-read"],
    (url, init) => {
      if (url.pathname === "/mgmt/api/v1/datasets/builders")
        return json([builder("1.0.0"), builder("2.0.0")]);
      if (url.pathname.includes("/builders/"))
        return json(
          builder(url.pathname.endsWith("2.0.0") ? "2.0.0" : "1.0.0"),
        );
      if (url.pathname === "/mgmt/api/v1/ingestion/snapshots")
        return page(published);
      if (url.pathname.startsWith("/mgmt/api/v1/ingestion/snapshots/")) {
        const snapshot = published.find((row) =>
          url.pathname.endsWith(row.snapshot_id),
        );
        snapshotReads.add(url.pathname);
        return snapshotDenied
          ? json({ code: "FORBIDDEN" }, 403)
          : json(oversizedRecovery ? { ...snapshot, size_bytes: 16_000_001 } : snapshot);
      }
      if (url.pathname === jobsPath && init?.method === "POST") {
        posts.push({
          body: String(init.body),
          key: new Headers(init.headers).get("Idempotency-Key"),
        });
        if (posts.length === 1) return postFirst;
        if (posts.length === 2)
          return json({ code: "CAPACITY_EXHAUSTED" }, 429);
        if (posts.length === 3)
          return json(
            { ...job("QUEUED"), result_url: `${jobsPath}/another/result` },
            202,
          );
        return json(job("QUEUED"), 202);
      }
      return json({}, 404);
    },
  );
  try {
    await ui.until(() => expect(ui.id("build-input-role")).toBeDefined());
    expect(ui.id("dataset-build-step")?.getAttribute("data-step")).toBe("1");
    expect(ui.id("dataset-build-to-configure")?.disabled).toBe(true);
    for (const input of exactInputs) await assignPasted(ui, input);
    expect(snapshotReads.size).toBe(0);
    expect(posts).toHaveLength(0);
    await ui.click(ui.control("Verify selected inputs"));
    await ui.until(() => expect(ui.id("build-verified-inputs")).toBeDefined());
    expect(snapshotReads.size).toBe(2);
    await ui.click(ui.id("dataset-build-to-configure"));
    expect(ui.id("dataset-build-step")?.getAttribute("data-step")).toBe("2");
    expect(ui.id("field-dataset_id")).toBeDefined();
    await ui.click(ui.id("dataset-build-config-mode-json"));
    await act(async () =>
      ui.setInputValue(
        ui.id("dataset-build-config-raw-json-input")!,
        JSON.stringify(payload),
      ),
    );
    expect(ui.id("dataset-build-preview")).toBeUndefined();
    expect(ui.id("dataset-build-to-review")?.disabled).toBe(false);
    await act(async () =>
      ui.setInputValue(
        ui.id("dataset-build-config-raw-json-input")!,
        JSON.stringify({
          ...payload,
          inputs: [
            { ...exactInputs[0], manifest_digest: sha("0") },
            exactInputs[1],
          ],
        }),
      ),
    );
    expect(ui.id("dataset-build-preview")).toBeUndefined();
    await act(async () =>
      ui.setInputValue(
        ui.id("dataset-build-config-raw-json-input")!,
        JSON.stringify(payload),
      ),
    );
    expect(ui.id("dataset-build-preview")).toBeUndefined();
    expect(ui.id("dataset-build-to-review")?.disabled).toBe(true);
    await ui.click(ui.id("dataset-build-back-inputs"));
    await ui.click(ui.control("Verify selected inputs"));
    await ui.until(() => expect(ui.id("build-verified-inputs")).toBeDefined());
    await ui.click(ui.id("dataset-build-to-configure"));
    await ui.click(ui.id("dataset-build-to-review"));
    await ui.until(() => expect(ui.id("dataset-build-preview")).toBeDefined());
    expect(JSON.parse(ui.id("dataset-build-preview")!.textContent)).toEqual(payload);
    expect(posts).toHaveLength(0);
    await ui.click(ui.control("Review and submit build"));
    await ui.click(ui.id("confirm-dialog-confirm"), 2);
    expect(posts).toHaveLength(1);
    await ui.click(ui.control("All builders", "A"));
    await ui.until(() => expect(ui.id("configure-builder-ebm-dataset-builder-2.0.0")).toBeDefined());
    await ui.click(ui.id("configure-builder-ebm-dataset-builder-2.0.0"));
    await ui.until(() =>
      expect(ui.container.textContent).toContain("ebm-native-row-v1"),
    );
    await act(async () =>
      resolveFirst(json({ code: "UPSTREAM_UNAVAILABLE" }, 503)),
    );
    await ui.until(() =>
      expect(ui.control("Recover original admission")).toBeDefined(),
    );
    expect(ui.id("dataset-build-preview")).toBeUndefined();
    expect(posts).toHaveLength(1);

    snapshotDenied = true;
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() =>
      expect(ui.container.textContent).toContain(
        "Build inputs need reauthorization",
      ),
    );
    expect(posts).toHaveLength(1);
    expect(ui.container.textContent).not.toContain(
      payload.configuration.recipe_id,
    );

    snapshotDenied = false;
    oversizedRecovery = true;
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() => expect(ui.container.textContent).toContain("BUILD_RECOVERY_UNVERIFIED"));
    expect(posts).toHaveLength(1);
    oversizedRecovery = false;
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() => expect(posts).toHaveLength(2));
    await ui.until(() =>
      expect(ui.control("Recover original admission")).toBeDefined(),
    );
    expect(ui.id("dataset-build-admitted")).toBeUndefined();
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() => expect(posts).toHaveLength(3));
    await ui.until(() =>
      expect(ui.control("Recover original admission")).toBeDefined(),
    );
    expect(ui.id("dataset-build-admitted")).toBeUndefined();
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() => expect(ui.id("dataset-build-admitted")).toBeDefined());
    expect(posts).toHaveLength(4);
    expect(posts[0]?.key).toMatch(/^[\x21-\x7e]{1,128}$/);
    expect(posts[1]).toEqual(posts[0]);
    expect(posts[2]).toEqual(posts[0]);
    expect(posts[3]).toEqual(posts[0]);
    expect(JSON.parse(posts[0]!.body)).toEqual(payload);
    expect(ui.id("training-dataset-handoff")).toBeUndefined();
    await act(async () => {
      await ui.runtime.sessionManager.logout();
    });
    expect(ui.id("dataset-build-admitted")).toBeUndefined();
  } finally {
    await ui.close();
  }
});

it.each(["dataset-build", "snapshot-read"])("requires a new Dataset replay preflight after %s is lost and restored", async revoked => {
  const posts: Array<{ body: string; key: string | null }> = [];
  const readSnapshots: string[] = [];
  let hold = false;
  let finishPreflight: ((reply: Response) => void) | undefined;
  const capabilities = ["dataset-build", "snapshot-read"];
  const ui = await mount("/studio/builders/ebm-dataset-builder/versions/1.0.0",
    ["ml:dataset:manage", "ml:ingestion:read"], capabilities, (url, init) => {
      if (url.pathname.includes("/builders/")) return json(builder("1.0.0"));
      if (url.pathname.endsWith("/ingestion/snapshots")) return page(published);
      const snapshot = published.find(row => url.pathname.endsWith(`/snapshots/${row.snapshot_id}`));
      if (snapshot) {
        readSnapshots.push(snapshot.snapshot_id);
        if (hold && snapshot.snapshot_id === exactInputs.at(-1)?.snapshot_id) {
          return new Promise<Response>(resolve => { finishPreflight = resolve; });
        }
        return json(snapshot);
      }
      if (url.pathname === jobsPath && init?.method === "POST") {
        posts.push({ body: String(init.body), key: new Headers(init.headers).get("Idempotency-Key") });
        return posts.length === 1 ? json({ code: "UPSTREAM_UNAVAILABLE" }, 503) : json(job("QUEUED"), 202);
      }
      return page([]);
    });
  try {
    await ui.until(() => expect(ui.id("build-input-role")).toBeDefined());
    for (const input of exactInputs) await assignPasted(ui, input);
    await ui.click(ui.control("Verify selected inputs"));
    await ui.until(() => expect(ui.id("build-verified-inputs")).toBeDefined());
    await ui.click(ui.id("dataset-build-to-configure"));
    await ui.click(ui.id("dataset-build-config-mode-json"));
    await act(async () => ui.setInputValue(ui.id("dataset-build-config-raw-json-input")!, JSON.stringify(payload)));
    await ui.click(ui.id("dataset-build-to-review"));
    await ui.click(ui.control("Review and submit build"));
    await ui.click(ui.id("confirm-dialog-confirm"));
    await ui.until(() => expect(ui.control("Recover original admission")).toBeDefined());
    expect(posts).toHaveLength(1);
    await ui.click(ui.control("Check existing build jobs", "A"));
    hold = true;
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() => expect(finishPreflight).toBeDefined());
    await ui.setCapabilities(capabilities.filter(id => id !== revoked));
    expect(ui.container.textContent).toContain("Restore build and input access");
    expect(posts).toHaveLength(1);
    await ui.setCapabilities(capabilities);
    const held = published.find(row => row.snapshot_id === exactInputs.at(-1)?.snapshot_id);
    await act(async () => { finishPreflight!(json(held)); });
    await ui.until(() => expect(ui.container.textContent).not.toContain("request is in flight"));
    expect(posts).toHaveLength(1);
    expect(ui.control("Recover original admission")).toBeDefined();
    hold = false;
    const priorReads = readSnapshots.length;
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() => expect(ui.id("dataset-build-admitted")).toBeDefined());
    expect(readSnapshots.slice(priorReads)).toEqual(exactInputs.map(input => input.snapshot_id));
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(posts[0]?.key).toBeTruthy();
  } finally { await ui.close(); }
});

it("DS-54–58: a conflicted replay stays unresolved across read-only job inspection until explicit abandonment", async () => {
  const postKeys: Array<string | null> = [];
  let jobLists = 0;
  const ui = await mount("/studio/builders/ebm-dataset-builder/versions/1.0.0",
    ["ml:dataset:manage", "ml:ingestion:read"], ["dataset-build", "snapshot-read"],
    (url, init) => {
      if (url.pathname.includes("/builders/")) return json(builder("1.0.0"));
      if (url.pathname.endsWith("/ingestion/snapshots")) return page(published);
      if (url.pathname.includes("/ingestion/snapshots/")) {
        return json(published.find((row) => url.pathname.endsWith(row.snapshot_id)));
      }
      if (url.pathname === jobsPath && init?.method === "POST") {
        postKeys.push(new Headers(init.headers).get("Idempotency-Key"));
        return postKeys.length === 1
          ? json({ code: "UPSTREAM_UNAVAILABLE" }, 503)
          : json({ code: "IDEMPOTENCY_CONFLICT" }, 409);
      }
      if (url.pathname === jobsPath) {
        jobLists++;
        return page(jobLists === 1 ? [] : [job("RUNNING")]);
      }
      return json({}, 404);
    });
  try {
    await ui.until(() => expect(ui.id("build-input-role")).toBeDefined());
    for (const input of exactInputs) await assignPasted(ui, input);
    await ui.click(ui.control("Verify selected inputs"));
    await ui.until(() => expect(ui.id("build-verified-inputs")).toBeDefined());
    await ui.click(ui.id("dataset-build-to-configure"));
    await ui.click(ui.id("dataset-build-config-mode-json"));
    await act(async () => ui.setInputValue(
      ui.id("dataset-build-config-raw-json-input")!, JSON.stringify(payload),
    ));
    await ui.click(ui.id("dataset-build-to-review"));
    await ui.click(ui.control("Review and submit build"));
    await ui.click(ui.id("confirm-dialog-confirm"));
    await ui.until(() => expect(ui.control("Recover original admission")?.disabled).toBe(false));
    await ui.click(ui.control("Recover original admission"));
    await ui.until(() => expect(ui.control("Recover original admission")?.disabled).toBe(true));
    expect(postKeys).toEqual([expect.any(String), postKeys[0]]);
    await ui.click(ui.control("Check existing build jobs", "A"));
    await ui.until(() => expect(ui.id("dataset-build-jobs-table")).toBeDefined());
    expect(jobLists).toBeGreaterThan(0);
    expect(ui.control("Recover original admission")?.disabled).toBe(true);
    expect(postKeys).toHaveLength(2);

    await ui.click(ui.control("Review abandonment"));
    await ui.click(ui.id("confirm-dialog-cancel"));
    expect(ui.control("Recover original admission")?.disabled).toBe(true);
    await ui.click(ui.control("Review abandonment"));
    await ui.click(ui.id("confirm-dialog-confirm"));
    expect(ui.control("Recover original admission")).toBeUndefined();
    expect(postKeys).toHaveLength(2);
  } finally {
    await ui.close();
  }
});

it("requires current job status, gates result on SUCCEEDED, and removes complete receipt content after 200 restricted", async () => {
  let state: DatasetBuildJob["state"] = "RUNNING";
  let status: DatasetLineage["status"] = "complete";
  let resultReads = 0;
  let mutations = 0;
  const ui = await mount(
    "/studio/dataset-builds/build-job1",
    ["ml:dataset:read"],
    ["dataset-read"],
    (url, init) => {
      if (init?.method === "POST") mutations++;
      if (url.pathname === `${jobsPath}/build-job1`) return json(job(state));
      if (url.pathname === `${jobsPath}/build-job1/result`) {
        resultReads++;
        return json(successResult);
      }
      if (url.pathname === datasetPath) return json(metadata);
      if (url.pathname === `${datasetPath}/lineage`)
        return json(
          status === "complete"
            ? lineage
            : {
                ...lineage,
                status,
                reason: status === "restricted" ? "input_access_required" : "legacy_metadata_missing",
              },
        );
      return json({}, 404);
    },
  );
  try {
    expect(resultReads).toBe(0);
    await ui.click(ui.control("Start observing"));
    await ui.until(() =>
      expect(ui.id("dataset-build-job-state")?.textContent).toContain(
        "RUNNING",
      ),
    );
    expect(resultReads).toBe(0);
    await ui.click(ui.control("Stop observing"));
    expect(mutations).toBe(0);
    state = "UNRECOGNIZED" as DatasetBuildJob["state"];
    await ui.click(ui.control("Resume observation"));
    await ui.until(() =>
      expect(ui.container.textContent).toContain(
        "Invalid build status response",
      ),
    );
    expect(ui.id("dataset-build-job-state")).toBeUndefined();
    expect(ui.control("Resume observation")).toBeDefined();
    expect(resultReads).toBe(0);
    state = "SUCCEEDED";
    await ui.click(ui.control("Resume observation"));
    await ui.until(() =>
      expect(ui.id("dataset-complete-lineage")).toBeDefined(),
    );
    const terminalState = ui.id("dataset-build-job-state");
    expect(terminalState?.textContent).toBe("●SUCCEEDED");
    expect(terminalState && find(terminalState, (node) => node.textContent === "SUCCEEDED"))
      .toBeDefined();
    expect(ui.id("dataset-content-digest")?.textContent).toBe(
      metadata.content_digest,
    );
    expect(ui.id("dataset-receipt-digest")?.textContent).toBe(
      lineage.receipt_digest,
    );
    expect(ui.id("dataset-native-transformation")?.textContent).toContain(
      "selected_observations",
    );
    expect(ui.id("training-dataset-handoff-copy")).toBeDefined();

    expect(ui.container.textContent).toContain("Training samplesUnavailable");
    expect(ui.container.textContent).toContain("Validation samplesUnavailable");
    expect(ui.container.textContent).toContain("Test samplesUnavailable");

    let finishCopy: (() => void) | undefined;
    vi.stubGlobal("navigator", {
      clipboard: { writeText: () => new Promise<void>((resolve) => { finishCopy = resolve; }) },
    });
    await ui.click(ui.id("training-dataset-handoff-copy"));
    expect(finishCopy).toBeDefined();
    status = "restricted";
    await ui.click(ui.control("Refresh lineage"));
    await ui.until(() =>
      expect(ui.container.textContent).toContain("Restricted lineage"),
    );
    expect(ui.container.textContent).toContain("input_access_required");
    expect(ui.container.textContent).not.toContain(sha("e"));
    expect(ui.container.textContent).not.toContain("source-fdc");
    expect(ui.id("training-dataset-handoff")).toBeDefined();
    expect(ui.id("training-dataset-handoff-link")).toBeUndefined();
    await act(async () => finishCopy!());
    expect(ui.id("training-dataset-handoff-copy-status")?.textContent).toBe("");
    const entries = ui.runtime.queryCache
      .getSnapshot()
      .client.getQueryCache()
      .getAll()
      .filter((query) => query.queryKey.includes("dataset-lineage"));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.state.data).toMatchObject({
      receipt: null,
      receipt_digest: null,
    });
    status = "incomplete";
    await ui.click(ui.control("Refresh lineage"));
    await ui.until(() => expect(ui.container.textContent).toContain("Incomplete lineage"));
    expect(ui.container.textContent).toContain("legacy_metadata_missing");
    expect(ui.id("dataset-receipt-digest")).toBeUndefined();
    expect(ui.id("training-dataset-handoff")).toBeDefined();
  } finally {
    await ui.close();
  }
});

it("refreshes stopped Build Jobs without resuming or publishing stale results", async () => {
  let statusReads = 0;
  let posts = 0;
  let response = () => json(job("RUNNING"));
  const ui = await mount("/studio/dataset-builds/build-job1", ["ml:dataset:read"], ["dataset-read"], (url, init) => {
    if (init?.method === "POST") posts++;
    if (url.pathname === `${jobsPath}/build-job1`) { statusReads++; return response(); }
    if (url.pathname.endsWith("/result")) return json(successResult);
    if (url.pathname === datasetPath) return json(metadata);
    if (url.pathname.endsWith("/lineage")) return json(lineage);
    return json({}, 404);
  });
  try {
    await ui.click(ui.control("Start observing"));
    await ui.until(() => expect(ui.id("dataset-build-job-state")?.textContent).toContain("RUNNING"));
    await ui.click(ui.control("Stop observing"));
    async function refresh(expectation: () => void) {
      const before = statusReads;
      await ui.click(ui.control("Refresh status"));
      await ui.until(expectation);
      expect(statusReads - before).toBe(1);
      expect(ui.control("Stop observing")).toBeUndefined();
    }
    response = () => json(job("SUCCEEDED"));
    await refresh(() => expect(ui.id("training-dataset-handoff")).toBeDefined());
    response = () => new Response(JSON.stringify({ code: "RATE_LIMITED" }), {
      status: 429, headers: { "Content-Type": "application/json", "Retry-After": "130" },
    });
    await refresh(() => expect(ui.container.textContent).toContain("Build status unavailable"));
    expect(ui.id("training-dataset-handoff")).toBeUndefined();
    response = () => json({ ...job("SUCCEEDED"), status_url: jobsPath + "/wrong" });
    await refresh(() => expect(ui.container.textContent).toContain("Invalid build status response"));
    expect(ui.id("training-dataset-handoff")).toBeUndefined();
    response = () => json({ code: "FORBIDDEN" }, 403);
    await refresh(() => expect(ui.container.textContent).toContain("Job not visible"));
    expect(ui.id("dataset-build-job-state")).toBeUndefined();
    response = () => json(job("RUNNING"));
    await refresh(() => expect(ui.id("dataset-build-job-state")?.textContent).toContain("RUNNING"));
    expect(ui.control("Stop observing")).toBeUndefined();
    expect(posts).toBe(0);
  } finally { await ui.close(); }
});

it("suppresses a direct dataset handoff until the lineage matches the exact dataset version", async () => {
  let response: DatasetLineage = { ...lineage, content_digest: sha("a") };
  const ui = await mount(
    "/studio/datasets/synthetic-ds/versions/v1",
    ["ml:dataset:read"],
    ["dataset-read"],
    (url) => {
      if (url.pathname === datasetPath) return json(metadata);
      if (url.pathname === `${datasetPath}/lineage`) return json(response);
      return json({}, 404);
    },
  );
  try {
    await ui.until(() =>
      expect(ui.container.textContent).toContain(
        "Inconsistent lineage evidence",
      ),
    );
    expect(ui.id("dataset-content-digest")?.textContent).toBe(
      metadata.content_digest,
    );
    expect(ui.id("dataset-receipt-digest")).toBeUndefined();
    expect(ui.id("training-dataset-handoff")).toBeUndefined();

    response = lineage;
    await ui.click(ui.control("Refresh lineage"));
    await ui.until(() =>
      expect(ui.id("training-dataset-handoff-copy")).toBeDefined(),
    );
  } finally {
    await ui.close();
  }
});

it("uses backend pagination for a dataset reader and protects invisible version readback", async () => {
  const requests: URL[] = [];
  const ui = await mount(
    "/studio/datasets",
    ["ml:dataset:read"],
    ["dataset-read"],
    (url) => {
      requests.push(url);
      if (url.pathname === "/mgmt/api/v1/datasets") {
        return url.searchParams.get("offset") === "25"
          ? page(
              [
                {
                  dataset_id: metadata.dataset_id,
                  version_count: 1,
                  last_published_at: 1_700_000_001,
                },
              ],
              25,
            )
          : page([], 0, 25);
      }
      if (url.pathname === datasetPath) return json({}, 404);
      if (url.pathname === "/mgmt/api/v1/datasets/synthetic-ds/versions")
        return page([metadata]);
      return json({}, 404);
    },
  );
  try {
    await ui.until(() =>
      expect(ui.control("Next page")?.getAttribute("disabled")).toBeNull(),
    );
    await ui.click(ui.control("Next page"));
    await ui.until(() => expect(ui.control("synthetic-ds", "A")).toBeDefined());
    expect(
      requests.some((url) => url.searchParams.get("offset") === "25"),
    ).toBe(true);
    await ui.click(ui.control("synthetic-ds", "A"));
    await ui.until(() => expect(ui.control("v1", "A")).toBeDefined());
    await ui.click(ui.control("v1", "A"));
    await ui.until(() =>
      expect(ui.container.textContent).toContain("Not found or not visible"),
    );
    expect(ui.id("training-dataset-handoff")).toBeUndefined();
    expect(requests.some((url) => url.pathname.includes("/builders"))).toBe(
      false,
    );
  } finally {
    await ui.close();
  }
});

it.each([403, 404] as const)("keeps an HTTP %s lineage denial visible after prior authorized readback", async status => {
  let denial = false;
  let reads = 0;
  let metadataReads = 0;
  const ui = await mount("/studio/datasets/synthetic-ds/versions/v1", ["ml:dataset:read"], ["dataset-read"], (url) => {
    if (url.pathname === datasetPath) { metadataReads++; return json(metadata); }
    if (url.pathname.endsWith("/lineage")) {
      reads++;
      return denial ? json({ code: status === 403 ? "FORBIDDEN" : "NOT_FOUND" }, status) : json(lineage);
    }
    return json({}, 404);
  });
  try {
    await ui.until(() => expect(ui.id("dataset-receipt-digest")).toBeDefined());
    const before = { reads, metadataReads };
    denial = true;
    await ui.click(ui.control("Refresh lineage"));
    await ui.until(() => expect(ui.container.textContent).toContain(status === 403 ? "Access restricted" : "Not found or not visible"));
    expect(ui.id("dataset-receipt-digest")).toBeUndefined();
    expect(ui.id("training-dataset-handoff")).toBeUndefined();
    expect(ui.id("dataset-content-digest")?.textContent).toBe(metadata.content_digest);
    expect({ reads: reads - before.reads, metadataReads: metadataReads - before.metadataReads }).toEqual({ reads: 1, metadataReads: 0 });
    const client = ui.runtime.queryCache.getSnapshot().client;
    for (const query of client.getQueryCache().getAll().filter(entry => entry.queryKey.includes("dataset-lineage"))) {
      expect(query.state.data).toBeUndefined();
    }
    denial = false;
    await ui.click(ui.control("Refresh lineage"));
    await ui.until(() => expect(ui.id("dataset-receipt-digest")).toBeDefined());
    expect(reads - before.reads).toBe(2);
  } finally { await ui.close(); }
});

it.each([
  {
    permissions: ["ml:dataset:manage"],
    message: "Dataset Build is unavailable",
  },
  { permissions: ["ml:predict"], message: "Route Restricted" },
])(
  "distinguishes an unavailable build profile from denied access",
  async ({ permissions, message }) => {
    const requests: string[] = [];
    const ui = await mount("/studio/builders", permissions, [], (url) => {
      requests.push(url.pathname);
      return json({}, 404);
    });
    try {
      expect(ui.container.textContent).toContain(message);
      expect(requests.filter((path) => path.includes("/builders"))).toEqual([]);
    } finally {
      await ui.close();
    }
  },
);

it("bounds builder inputs and keeps exact version and receipt identities distinct", () => {
  const detail = builder("2.0.0");
  const prepared = prepareBuilderSchema(detail);
  expect(prepared.supported && prepared.structuredForm.supported).toBe(true);
  const makeDraft = (request: Record<string, unknown>) =>
    createConfigDraftFromExample(request, prepared.schemaIdentity);
  expect(checkedBuildDraft(makeDraft(payload), prepared, detail)).toBeNull();
  for (const reserved of [{ dataset_id: "dataset-demo" }, { dataset_id: "latest" }, { version: "latest" }]) {
    expect(checkedBuildDraft(makeDraft({
      ...payload, builder_version: "2.0.0", ...reserved,
    }), prepared, detail)).toBeNull();
  }
  expect(
    checkedBuildDraft(
      makeDraft({ ...payload, builder_version: "2.0.0" }),
      prepared,
      detail,
    )?.inputs,
  ).toEqual(exactInputs);
  expect(
    checkedBuildDraft(
      makeDraft({
        ...payload,
        builder_version: "2.0.0",
        configuration: { ...payload.configuration, segment_id: 0 },
      }),
      prepared,
      detail,
    ),
  ).toBeNull();
  expect(checkInputRefs(detail, exactInputs.slice(0, 1))).toMatch(/role/i);
  expect(checkInputRefs(detail, [...exactInputs, exactInputs[0]!])).toMatch(
    /once/i,
  );
  expect(
    checkInputRefs(detail, [
      ...exactInputs,
      { ...exactInputs[0]!, snapshot_id: "snap-fdc-2" },
    ]),
  ).toBeNull();
  expect(
    checkInputRefs({ ...detail, max_input_snapshots: 1 }, exactInputs),
  ).toMatch(/limit/i);
  expect(
    inputTotals({ ...detail, max_input_bytes: 900 }, published).exceedsLimit,
  ).toBe(true);
  expect(
    parseSnapshotReference(JSON.stringify(exactInputs[0]))?.manifest_digest,
  ).toBe(sha("b"));
  expect(
    checkSnapshotReadback(exactInputs[0]!, {
      ...published[0]!,
      manifest_digest: sha("a"),
    }).status,
  ).toBe("identity_mismatch");
  expect(
    checkSnapshotReadback(exactInputs[0]!, {
      ...published[0]!,
      schema_version: "ebm-raw-input-v1",
    }).status,
  ).toBe("incompatible");
  expect(checkLineage(lineage, metadata, sha("a"))).toBe(false);
  expect(checkLineage(lineage, { ...metadata, content_digest: sha("a") })).toBe(
    false,
  );
  expect(checkLineage(lineage, metadata, sha("e"))).toBe(true);
  const receipt = lineage.receipt!;
  expect(
    checkLineage(
      {
        ...lineage,
        receipt: {
          ...receipt,
          receipt_version: "ebm-dataset-build-receipt-v1",
        },
      },
      metadata,
    ),
  ).toBe(true);
  expect(
    checkLineage(
      {
        ...lineage,
        status: "incomplete",
        reason: "legacy_metadata_missing",
        receipt: null,
        receipt_digest: null,
      },
      metadata,
    ),
  ).toBe(true);
});

it.each([
  ["dataset_id", "dataset-demo"],
  ["dataset_id", "latest"],
  ["version", "latest"],
] as const)(
  "rejects reserved %s %s in structured and raw JSON drafts",
  (field, value) => {
    const detail = builder("1.0.0");
    const prepared = prepareBuilderSchema(detail);
    if (!prepared.supported) throw new Error("Expected a supported builder schema");
    const draft = createConfigDraftFromExample(payload, prepared.schemaIdentity);
    expect(checkedBuildDraft(draft, prepared, detail)).toEqual(payload);

    const structured = updateConfigDraftField(draft, prepared, [field], value);
    const raw = updateConfigDraftRawText(
      draft,
      JSON.stringify({ ...payload, [field]: value }),
    );
    for (const edited of [structured, raw]) {
      expect(evaluateConfigDraft(edited, prepared).canSubmit).toBe(true);
      expect(checkedBuildDraft(edited, prepared, detail)).toBeNull();
    }
  },
);

it("rejects premature result reads and does not follow a mismatched publication target", async () => {
  const observedPaths: string[] = [];
  let responseBody = {
    ...successResult,
    dataset_url: "/mgmt/api/v1/datasets/another/versions/v1",
  };
  const ui = await mount(
    "/studio/dataset-builds/build-job1",
    ["ml:dataset:read"],
    ["dataset-read"],
    (url) => {
      observedPaths.push(url.pathname);
      if (url.pathname === `${jobsPath}/build-job1`)
        return json(job("SUCCEEDED"));
      if (url.pathname === `${jobsPath}/build-job1/result`)
        return json(responseBody);
      return json({}, 404);
    },
  );
  try {
    await expect(
      ui.runtime.managementClient.getDatasetBuildResult(job("QUEUED")),
    ).rejects.toMatchObject({
      code: "BUILD_NOT_PUBLISHED",
    });
    expect(observedPaths).not.toContain(`${jobsPath}/build-job1/result`);
    await ui.click(ui.control("Start observing"));
    await ui.until(() =>
      expect(ui.container.textContent).toContain("Invalid response"),
    );
    expect(ui.id("training-dataset-handoff")).toBeUndefined();
    expect(observedPaths).not.toContain(datasetPath);
    responseBody = { ...successResult, job_id: "build-job2" };
    await expect(
      ui.runtime.managementClient.getDatasetBuildResult(job("SUCCEEDED")),
    ).rejects.toMatchObject({
      kind: "invalid_response",
    });
  } finally {
    await ui.close();
  }
});
