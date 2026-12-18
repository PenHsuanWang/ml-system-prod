import { expect, test, type Page, type TestInfo } from "@playwright/test";

async function signIn(page: Page, path: string, username: string) {
  await page.goto(path);
  await page.getByTestId("tenant-input").fill("synthetic");
  await page.getByTestId("username-input").fill(username);
  await page.getByTestId("password-input").fill("a-test-password-123");
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText(username);
}

test("native discovery, policy-qualified registration, and the real browser ingestion flow", async ({ page, browser }, info) => {
  const reader = process.env["DIE_BROWSER_READER_ID"];
  if (!reader) throw new Error("DIE_BROWSER_READER_ID must come from the disposable native fixture");
  const requests: string[] = [];
  page.on("request", request => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  await signIn(page, "/studio/catalog", "manager");
  await page.getByLabel("Discovery provider").selectOption("oracle");
  await page.getByRole("button", { name: "shared", exact: true }).click();
  await page.getByRole("button", { name: "APP", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "MEASUREMENTS", exact: true }).click();
  await expect(page.getByRole("table", { name: "Authorized Oracle columns" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "BLOB" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("oracle-catalog.png") });

  await page.getByLabel("Discovery provider").selectOption("s3");
  await expect(page.getByRole("button", { name: "APP", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "shared", exact: true }).click();
  await page.getByRole("button", { name: "sample-data", exact: true }).click();
  await page.getByRole("button", { name: "equipment/", exact: true }).click();
  await expect(page.getByRole("rowheader", { name: "equipment/data # é%?.jsonl" })).toBeVisible();
  await page.getByRole("button", { name: "Next objects" }).click();
  await expect(page.getByRole("button", { name: "Next objects" })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("s3-catalog.png") });
  expect(requests.filter(request => request.startsWith("POST ") && request.includes("/ingestion/"))).toEqual([]);

  await page.getByTestId("nav-link-studio-source-manager").click();
  for (const provider of ["s3-object", "oracle-sql"]) {
    await page.getByRole("button", { name: "Register new source" }).click();
    await page.getByLabel("Source provider").selectOption(provider);
    await page.getByLabel("Source ID").fill(provider + "-browser");
    await page.getByLabel("Version", { exact: true }).fill("v1");
    await page.getByLabel("Approved connection").selectOption("shared");
    await page.getByLabel("Approved template").selectOption("fixture-template");
    await page.getByLabel(/Allowed actor IDs/).fill(reader);
    await page.getByRole("button", { name: "Review registration" }).click();
    await expect(page.getByRole("region", { name: "Registration review" })).toContainText("fixture-template");
    if (provider === "s3-object") await page.screenshot({ path: info.outputPath("source-registration-review.png") });
    const result = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/ingestion/sources"));
    await page.getByRole("button", { name: "Register source version", exact: true }).click();
    expect((await result).status()).toBe(201);
    await expect(page.getByRole("status").filter({ hasText: "Source state confirmed" })).toBeVisible();
  }
  await expect(page.getByText("Not verified", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("source-manager.png") });

  const consumer = await browser.newPage({ baseURL: page.url() });
  const consumerRequests: string[] = [];
  consumer.on("request", request => consumerRequests.push(new URL(request.url()).pathname));
  try {
    await signIn(consumer, "/studio/sources", "reader");
    await expect(consumer.getByTestId("nav-link-studio-source-manager")).toHaveCount(0);
    await expect(consumer.getByTestId("select-source-oracle-sql-browser-v1")).toBeVisible();
    await consumer.getByTestId("select-source-s3-object-browser-v1").click();
    await expect(consumer.getByTestId("inspect-source-id")).toHaveText("s3-object-browser");
    await consumer.getByTestId("ingestion-wizard-next").click();
    await consumer.getByTestId("ingestion-wizard-next").click();
    const admitted = consumer.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/ingestion/jobs"));
    await consumer.getByTestId("ingestion-submit-button").click();
    const response = await admitted;
    expect(response.status()).toBe(202);
    expect(response.request().headers()["idempotency-key"]).toBeTruthy();
    await expect(consumer.getByTestId("ingestion-submit-admitted")).toBeVisible();
    await consumer.getByTestId("admitted-inspect-job-link").click();
    await expect(consumer.getByText("PUBLISHED", { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    expect(consumerRequests.filter(path => path.endsWith("/ingestion/sources") || path.endsWith("/ingestion/templates"))).toEqual([]);
    await consumer.screenshot({ path: info.outputPath("published-ingestion.png") });
  } finally {
    await consumer.close();
  }
});

test("Source Manager sends typed Databricks registration and verifies immutable source state", async ({ page }, info) => {
  const reader = process.env["DIE_BROWSER_READER_ID"];
  if (!reader) throw new Error("DIE_BROWSER_READER_ID must come from the disposable native fixture");
  const mutations: { path: string; body: Record<string, unknown> | null }[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path.startsWith("/mgmt/api/v1/ingestion/"))
      mutations.push({ path, body: request.postDataJSON() });
  });
  await signIn(page, "/studio/source-manager", "manager");

  async function draft(version: string, maxRecords = 100_000) {
    await page.getByLabel("Source provider").selectOption("databricks-sql");
    const sourceId = page.getByLabel("Source ID");
    if (await sourceId.count()) await sourceId.fill("dbx-browser");
    await page.getByLabel("Version", { exact: true }).fill(version);
    await page.getByLabel("Approved connection").selectOption("shared");
    await page.getByLabel("catalog", { exact: true }).fill("synthetic");
    await page.getByLabel("schema", { exact: true }).fill("fdc");
    await page.getByLabel("table", { exact: true }).fill("trace");
    await page.getByLabel("Delta version").fill("128");
    await page.getByLabel("Column 1", { exact: true }).fill("temperature");
    await page.getByRole("combobox", { name: "Type 1", exact: true }).selectOption("float");
    await page.getByRole("button", { name: "Add predicate" }).click();
    await page.getByLabel("Predicate column 1", { exact: true }).fill("temperature");
    await page.getByRole("combobox", { name: "Operator 1", exact: true }).selectOption("ge");
    await page.getByLabel("Value 1 (JSON scalar)", { exact: true }).fill("0");
    await page.getByLabel("Maximum records").fill(String(maxRecords));
  }

  async function register(status: number, path: string) {
    await page.getByLabel(/Allowed actor IDs/).fill(reader!);
    const result = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(path));
    const previous = mutations.length;
    await page.getByRole("button", { name: "Review registration" }).click();
    await expect(page.getByRole("region", { name: "Registration review" })).toContainText("synthetic.fdc.trace @ 128");
    expect(mutations).toHaveLength(previous);
    await page.getByRole("button", { name: "Register source version", exact: true }).click();
    expect((await result).status()).toBe(status);
    expect(mutations).toHaveLength(previous + 1);
  }

  await page.getByRole("button", { name: "Register new source" }).click();
  await draft("v1");
  await page.getByRole("button", { name: "Review registration" }).click();
  await expect(page.getByRole("region", { name: "Registration review" })).toHaveCount(0);
  expect(mutations).toEqual([]);
  await register(201, "/ingestion/sources");
  expect(mutations[0]?.body).toEqual({
    source_id: "dbx-browser", version: "v1", adapter_type: "databricks-sql", connection_ref: "shared",
    table: ["synthetic", "fdc", "trace"], delta_version: 128,
    projection: [{ name: "temperature", type: "float" }],
    predicates: [{ column: "temperature", operator: "ge", value: 0 }],
    allowed_actor_ids: [reader], limits: {
      max_bytes: 16_777_216, max_records: 100_000, max_line_bytes: 1_048_576, timeout_seconds: 30,
    },
  });

  const disablePath = "/mgmt/api/v1/ingestion/sources/dbx-browser/versions/v1/disable";
  await page.route("**" + disablePath, async route => {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    await route.abort();
  }, { times: 1 });
  await page.getByRole("button", { name: "Disable version", exact: true }).click();
  await page.getByRole("button", { name: "Apply source state", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Source action outcome unknown" })).toBeVisible();
  await page.getByRole("button", { name: "Read current source version" }).click();
  await expect(page.getByRole("button", { name: "Enable version", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close recovery after review" }).click();
  expect(mutations.filter(item => item.path === disablePath)).toHaveLength(1);

  await page.getByRole("button", { name: "Register new source" }).click();
  await draft("v1");
  await register(201, "/ingestion/sources");
  await expect(page.getByRole("button", { name: "Enable version", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Register new source" }).click();
  await draft("v1", 100);
  await register(409, "/ingestion/sources");
  await expect(page.getByRole("alert").filter({ hasText: "An immutable version already exists" })).toBeVisible();
  await page.getByRole("button", { name: "Close registration" }).click();

  await page.getByRole("button", { name: "Register new version", exact: true }).click();
  await draft("v2");
  await register(201, "/ingestion/sources/dbx-browser/versions");
  expect(mutations[4]?.body).not.toHaveProperty("source_id");
  await expect(page.getByRole("button", { name: "Disable version", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Inspect dbx-browser v1" }).click();
  await page.getByRole("button", { name: "Enable version", exact: true }).click();
  await page.getByRole("button", { name: "Apply source state", exact: true }).click();
  await expect(page.getByRole("button", { name: "Disable version", exact: true })).toBeVisible();
  expect(mutations).toHaveLength(6);
  await page.screenshot({ path: info.outputPath("source-version-lifecycle.png") });
});

test("Catalog drops obsolete provider evidence and distinguishes native read outcomes", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname.includes("/catalog/native/")) calls.push(request.method() + " " + pathname);
  });
  const oraclePath = "**/catalog/native/oracle/connections";
  const s3Path = "**/catalog/native/s3/connections";
  let release: () => void = () => undefined;
  let dispatched: () => void = () => undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { dispatched = resolve; });
  let obsoleteFinished: Promise<void> | undefined;
  await page.route(oraclePath, route => {
    obsoleteFinished = held.then(async () => {
      try {
        await route.fulfill({ json: ["obsolete-oracle"] });
      } catch (error) {
        if (!route.request().failure()) throw error;
      }
    });
    dispatched();
    return obsoleteFinished;
  }, { times: 1 });
  await page.route(s3Path, route => route.fulfill({ json: [] }), { times: 1 });

  await signIn(page, "/studio/catalog", "manager");
  await page.getByLabel("Discovery provider").selectOption("oracle");
  await requested;
  await expect(page.getByText("Reading authorized metadata…", { exact: true })).toBeVisible();
  await page.getByLabel("Discovery provider").selectOption("s3");
  await expect(page.getByText("No authorized connections", { exact: true })).toBeVisible();
  release();
  await obsoleteFinished;
  await expect(page.getByRole("button", { name: "obsolete-oracle", exact: true })).toHaveCount(0);

  for (const { status, code, title } of [
    { status: 403, code: "FORBIDDEN", title: "Access restricted" },
    { status: 504, code: "CATALOG_TIMEOUT", title: "Metadata request timed out" },
    { status: 503, code: "CATALOG_UNAVAILABLE", title: "Metadata unavailable" },
  ]) {
    await page.route(oraclePath, route => route.fulfill({
      status, json: { code, message: "Synthetic metadata response", request_id: "fixture-request", retryable: false },
    }), { times: 1 });
    await page.getByLabel("Discovery provider").selectOption("oracle");
    await expect(page.getByText(title, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "obsolete-oracle", exact: true })).toHaveCount(0);
    await page.getByLabel("Discovery provider").selectOption("databricks");
  }
  expect(calls.filter(line => line.endsWith("/catalog/native/oracle/connections"))).toHaveLength(4);
  expect(calls.filter(line => line.endsWith("/catalog/native/s3/connections"))).toHaveLength(1);
  expect(calls.every(line => line.startsWith("GET "))).toBe(true);

  await page.getByLabel("Discovery provider").selectOption("oracle");
  await page.getByRole("button", { name: "shared", exact: true }).click();
  await expect(page.getByRole("button", { name: "APP", exact: true })).toBeVisible();
  await page.getByTestId("account-menu-trigger").click();
  await page.getByTestId("sign-out-button").click();
  await expect(page.getByTestId("login-form")).toBeVisible();
  await expect(page.getByRole("button", { name: "APP", exact: true })).toHaveCount(0);
  const beforeReader = calls.length;
  await page.getByTestId("tenant-input").fill("synthetic");
  await page.getByTestId("username-input").fill("reader");
  await page.getByTestId("password-input").fill("a-test-password-123");
  await page.getByTestId("sign-in-button").click();
  await expect(page.getByTestId("principal-username")).toHaveText("reader");
  await expect(page.getByLabel("Discovery provider")).toHaveCount(0);
  await expect(page.getByTestId("nav-link-studio-source-manager")).toHaveCount(0);
  expect(calls).toHaveLength(beforeReader);
});

for (const [provider, enrollment] of [["oracle-sql", "oracle"], ["s3-object", "s3"]] as const) {
  test(`Source Manager reloads and reviews the replacement ${provider} digest before registering`, async ({ page }) => {
    const reader = process.env["DIE_BROWSER_READER_ID"];
    if (!reader) throw new Error("DIE_BROWSER_READER_ID must come from the disposable native fixture");

    const writes: Array<{ expected_template_digest: string }> = [];
    const templates = "/mgmt/api/v1/ingestion/templates";
    const sources = "/mgmt/api/v1/ingestion/sources";
    let templateReads = 0;
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "GET" && path === templates) templateReads += 1;
      if (request.method() === "POST" && path === sources) writes.push(request.postDataJSON());
    });
    const source = provider + "-review";
    await signIn(page, "/studio/source-manager", "manager");
    await page.getByRole("button", { name: "Register new source" }).click();
    await page.getByLabel("Source provider").selectOption(provider);
    await page.getByLabel("Source ID").fill(source);
    await page.getByLabel("Version", { exact: true }).fill("v1");
    const originalTemplates = page.waitForResponse(response => new URL(response.url()).pathname === templates);
    await page.getByLabel("Approved connection").selectOption("shared");
    const [original] = await (await originalTemplates).json();
    await page.getByLabel("Approved template").selectOption("fixture-template");
    await page.getByLabel(/Allowed actor IDs/).fill(reader);
    const review = page.getByRole("region", { name: "Registration review" });
    await page.getByRole("button", { name: "Review registration" }).click();
    await expect(review).toContainText(original.template_digest);

    const replaced = await page.request.post(`/_fixture/replace-template/${enrollment}`);
    expect(replaced.ok()).toBe(true);
    const replacement = await replaced.json();
    expect(replacement.template_digest).not.toBe(original.template_digest);
    const response = () => page.waitForResponse(result =>
      result.request().method() === "POST" && new URL(result.url()).pathname === sources);
    const stale = response();
    await page.getByRole("button", { name: "Register source version", exact: true }).click();
    const rejected = await stale;
    expect(rejected.status()).toBe(400);
    expect(await rejected.json()).toMatchObject({ code: "SOURCE_CHANGED" });
    await expect(page.getByRole("alert").filter({ hasText: "Reload templates and review again" })).toBeVisible();
    await expect(review).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Review registration" })).toBeDisabled();
    expect(writes.map(body => body.expected_template_digest)).toEqual([original.template_digest]);
    expect(templateReads).toBe(1);

    await page.getByRole("button", { name: "Reload approved templates" }).click();
    await expect(page.getByLabel("Approved template")).toHaveValue("");
    await page.getByLabel("Approved template").selectOption("fixture-template");
    await expect(page.getByLabel("Source ID")).toHaveValue(source);
    await page.getByRole("button", { name: "Review registration" }).click();
    await expect(review).toContainText(replacement.template_digest);
    expect(writes).toHaveLength(1);
    expect(templateReads).toBe(2);

    const confirmed = response();
    await page.getByRole("button", { name: "Register source version", exact: true }).click();
    const admitted = await confirmed;
    expect(admitted.status()).toBe(201);
    expect(await admitted.json()).toMatchObject({
      source_id: source, configuration: { template_digest: replacement.template_digest },
    });
    expect(writes.map(body => body.expected_template_digest)).toEqual([original.template_digest, replacement.template_digest]);
  });
}

for (const provider of ["oracle", "s3"] as const) {
  test(`Catalog-only login can browse a ${provider}-only profile without doing acquisition`, async ({ page }) => {
    // Use the real native HTTP reads. Control only the advertised provider combination.
    await page.route("**/catalog/native/providers", route => route.fulfill({
      json: { databricks: false, oracle: provider === "oracle", s3: provider === "s3" },
    }));
    const writes: string[] = [];
    const disabledReads: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/mgmt/api/v1/") && !path.includes("/identity/") &&
          !["GET", "HEAD"].includes(request.method())) writes.push(path);
      if (path.endsWith(`/catalog/native/${provider === "oracle" ? "s3" : "oracle"}/connections`)) {
        disabledReads.push(path);
      }
    });
    await signIn(page, "/studio/catalog", "explorer");
    await expect(page).toHaveURL(/\/studio\/catalog$/);
    await expect(page.getByTestId("nav-link-studio-source-manager")).toHaveCount(0);
    await page.getByLabel("Discovery provider").selectOption(provider === "oracle" ? "s3" : "oracle");
    await expect(page.getByText("Provider disabled", { exact: true })).toBeVisible();
    expect(disabledReads).toEqual([]);

    await page.getByLabel("Discovery provider").selectOption(provider);
    await page.getByRole("button", { name: "shared", exact: true }).click();
    if (provider === "oracle") {
      await page.getByRole("button", { name: "APP", exact: true }).click();
      await page.getByRole("button", { name: "MEASUREMENTS", exact: true }).click();
      await expect(page.getByRole("table", { name: "Authorized Oracle columns" })).toBeVisible();
    } else {
      await page.getByRole("button", { name: "sample-data", exact: true }).click();
      await page.getByRole("button", { name: "equipment/", exact: true }).click();
      await expect(page.getByRole("table", { name: "Authorized object metadata" })).toBeVisible();
    }
    expect(writes).toEqual([]);
  });
}

const discoveryOnly = process.env["DIE_BROWSER_DISCOVERY_ONLY"];
if (discoveryOnly !== undefined && discoveryOnly !== "databricks") {
  if (discoveryOnly !== "oracle" && discoveryOnly !== "s3") {
    throw new Error("DIE_BROWSER_DISCOVERY_ONLY must be oracle or s3");
  }

  test(`actual discovery-only fixture: ${discoveryOnly}`, async ({ page }, info) => {
    const provider = discoveryOnly;
    const disabled = provider === "oracle" ? "s3" : "oracle";
    const catalog = "/mgmt/api/v1/catalog";
    const calls: Array<{ method: string; path: string }> = [];
    page.on("request", request => calls.push({
      method: request.method(), path: new URL(request.url()).pathname,
    }));
    const availability = page.waitForResponse(response =>
      new URL(response.url()).pathname === `${catalog}/native/providers`);

    await signIn(page, "/studio/catalog", "explorer");
    await expect(page).toHaveURL(/\/studio\/catalog$/);
    const picker = page.getByLabel("Discovery provider");
    await expect(picker).toHaveValue(provider);
    await expect(page.getByRole("button", { name: "shared", exact: true })).toBeVisible();
    await picker.selectOption(disabled);
    const advertised = await availability;
    expect(advertised.status()).toBe(200);
    expect(await advertised.json()).toEqual({
      databricks: false, oracle: provider === "oracle", s3: provider === "s3",
    });

    await expect(page.getByText("Provider disabled", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`${provider}-provider-disabled.png`), animations: "disabled" });
    await picker.selectOption("databricks");
    await expect(page.getByText("Provider disabled", { exact: true })).toBeVisible();
    await picker.selectOption(provider);
    await page.getByRole("button", { name: "shared", exact: true }).click();
    if (provider === "oracle") {
      await page.getByRole("button", { name: "APP", exact: true }).click();
      await page.getByRole("button", { name: "MEASUREMENTS", exact: true }).click();
      await expect(page.getByRole("table", { name: "Authorized Oracle columns" })).toBeVisible();
      await expect(page.getByRole("cell", { name: "NUMBER", exact: true })).toBeVisible();
    } else {
      await page.getByRole("button", { name: "sample-data", exact: true }).click();
      await page.getByRole("button", { name: "equipment/", exact: true }).click();
      await expect(page.getByRole("rowheader", { name: "equipment/data # é%?.jsonl" })).toBeVisible();
    }

    const prefix = `${catalog}/native/${provider}`;
    const reads = calls.filter(call => call.path.startsWith(prefix + "/"));
    expect(reads).toEqual([
      { method: "GET", path: prefix + "/connections" }, // Sole configured provider is preselected.
      { method: "GET", path: prefix + "/connections" }, // Returning to it establishes fresh evidence.
      ...(provider === "oracle" ? ["owners", "tables", "columns"] : ["buckets", "prefixes", "objects"])
        .map(level => ({ method: "GET", path: `${prefix}/shared/${level}` })),
    ]);
    expect(calls.filter(call =>
      call.path === catalog + "/connections" || call.path.startsWith(`${catalog}/native/${disabled}/`)
    )).toEqual([]);
    expect(calls.filter(call => call.path.startsWith("/mgmt/api/v1/ingestion"))).toEqual([]);
    expect(calls.filter(call =>
      /^\/(mgmt|gateway)\/api\/v1\//.test(call.path) && !call.path.includes("/identity/") &&
      !["GET", "HEAD"].includes(call.method)
    )).toEqual([]);
    await expect(page.getByTestId("nav-link-studio-source-manager")).toHaveCount(0);

    const authorization = await advertised.request().headerValue("authorization");
    expect(authorization).toBeTruthy();
    for (const resource of ["sources", "jobs"]) {
      const response = await page.request.get(`/mgmt/api/v1/ingestion/${resource}`, {
        headers: { Authorization: authorization! },
      });
      expect(response.status()).toBe(404);
    }
    await info.attach("native-metadata-reads", { body: JSON.stringify(reads), contentType: "application/json" });
    await page.screenshot({ path: info.outputPath(`${provider}-discovery-only.png`) });
  });
}

function trackDiscoveryOnlyReads(page: Page, info: TestInfo) {
  const requests: Array<{ path: string; method: string }> = [];
  page.on("request", request => requests.push({
    path: new URL(request.url()).pathname, method: request.method(),
  }));
  return async () => {
    const apiRequests = requests.filter(({ path }) => /^\/(mgmt|gateway)\/api\/v1\//.test(path));
    expect(apiRequests.filter(({ path, method }) => !path.includes("/identity/") &&
      (method !== "GET" || !/^\/(?:mgmt|gateway)\/api\/v1\/(?:catalog|platform)\//.test(path)),
    )).toEqual([]);
    await info.attach("catalog-only-request-ledger", {
      body: JSON.stringify(apiRequests), contentType: "application/json",
    });
  };
}

async function inspectCopied(page: Page, reference: string) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByTestId("explorer-inspector").getByRole("button", { name: "Copy reference" }).click();
  await expect(page.getByText("Copied reference.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(reference);
}

if (discoveryOnly === undefined || discoveryOnly === "databricks") {
  test("unified explorer: Databricks Find and Verify on actual Management", async ({ page }, info) => {
    const noWrites = trackDiscoveryOnlyReads(page, info);
    await signIn(page, "/studio/catalog", "explorer");
    await expect(page.getByLabel("Discovery provider")).toHaveValue("databricks");
    await page.getByTestId("catalog-item-synthetic").click();
    await page.getByTestId("catalog-schema-fdc").click();
    await page.getByTestId("catalog-table-select-event_trace").click();
    await expect(page.getByTestId("catalog-columns-table")).toContainText("temperature");
    await page.screenshot({ path: info.outputPath("explorer-databricks-browse.png") });
    await page.getByTestId("catalog-refresh-button").click();
    await expect(page.getByTestId("catalog-refresh-button")).toBeEnabled();
    await page.getByRole("button", { name: "Find", exact: true }).click();
    await page.getByLabel("Literal prefix", { exact: true }).fill("event_");
    await page.getByLabel("Literal prefix", { exact: true }).press("Enter");
    await page.getByRole("button", { name: "synthetic.fdc.event_unlisted" }).click();
    await expect(page.getByTestId("explorer-inspector")).toContainText("temperature");
    await inspectCopied(page, "synthetic.fdc.event_unlisted");
    await page.screenshot({ path: info.outputPath("explorer-databricks-find.png") });
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await page.getByLabel("Exact table").fill("event_unlisted");
    await page.getByRole("button", { name: "Verify resource" }).click();
    await expect(page.getByText("Visible exact resource verified")).toBeVisible();
    await page.screenshot({ path: info.outputPath("explorer-databricks-verify.png") });
    const search = "**/catalog/warehouse/tables/search?*";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(search, async route => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response }).catch(() => undefined);
    }, { times: 1 });
    await page.getByRole("button", { name: "Find", exact: true }).click();
    await page.getByLabel("Literal prefix", { exact: true }).fill("event_");
    const requested = page.waitForRequest(request => request.url().includes("/tables/search?"));
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await requested;
    await page.getByTestId("explorer-cancel").click();
    await expect(page.getByText(/Metadata request cancelled/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("explorer-cancelled.png") });
    release();
    if (!discoveryOnly) {
      let finishSwitch!: () => void;
      const switchGate = new Promise<void>(resolve => { finishSwitch = resolve; });
      await page.route(search, async route => {
        const response = await route.fetch();
        await switchGate;
        await route.fulfill({ response }).catch(() => undefined);
      }, { times: 1 });
      const inFlight = page.waitForRequest(request => request.url().includes("/tables/search?"));
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await inFlight;
      await page.getByLabel("Discovery provider").selectOption("oracle");
      finishSwitch();
      await page.getByRole("button", { name: "shared", exact: true }).click();
      await expect(page.getByRole("button", { name: "APP", exact: true })).toBeVisible();
      await page.getByLabel("Discovery provider").selectOption("s3");
      await expect(page.getByRole("button", { name: "APP", exact: true })).toHaveCount(0);
      await expect(page.getByText("synthetic.fdc.event_unlisted")).toHaveCount(0);
    }
    await noWrites();
  });
}

if (discoveryOnly === "oracle") {
  test("unified explorer: Oracle Find and Verify on actual Management", async ({ page }, info) => {
    const noWrites = trackDiscoveryOnlyReads(page, info);
    await signIn(page, "/studio/catalog", "explorer");
    await expect(page.getByLabel("Discovery provider")).toHaveValue("oracle");
    await page.getByRole("button", { name: "shared", exact: true }).click();
    await page.getByRole("button", { name: "APP", exact: true }).click();
    await page.getByRole("button", { name: "MEASUREMENTS", exact: true }).click();
    await expect(page.getByRole("table", { name: "Authorized Oracle columns" })).toContainText("BLOB");
    await page.screenshot({ path: info.outputPath("explorer-oracle-browse.png") });
    await page.getByRole("button", { name: "Find", exact: true }).click();
    await page.getByLabel("Literal prefix", { exact: true }).fill("MEASUREMENTS_");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByRole("button", { name: "APP.MEASUREMENTS_ARCHIVE" }).click();
    await inspectCopied(page, "APP.MEASUREMENTS_ARCHIVE");
    await page.screenshot({ path: info.outputPath("explorer-oracle-find.png") });
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await page.getByLabel("Exact table").fill("MEASUREMENTS_ARCHIVE");
    await page.getByRole("button", { name: "Verify resource" }).click();
    await expect(page.getByText("Visible exact resource verified")).toBeVisible();
    await page.screenshot({ path: info.outputPath("explorer-oracle-verify.png") });
    await page.getByLabel("Owner").fill("RESTRICTED");
    await page.getByRole("button", { name: "Verify resource" }).click();
    await expect(page.getByText("Access restricted", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy reference" })).toHaveCount(0);
    await page.screenshot({
      path: info.outputPath("oracle-provider-restricted.png"), fullPage: true, animations: "disabled",
    });
    await page.route("**/catalog/native/oracle/shared/table?*", () => new Promise<void>(resolve => {
      page.once("requestfailed", () => resolve());
    }), { times: 1 });
    await page.getByLabel("Owner").fill("APP");
    await page.getByRole("button", { name: "Verify resource" }).click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByText(/Metadata request cancelled/)).toBeVisible();
    await noWrites();
  });
}

if (discoveryOnly === "s3") {
  test("unified explorer: S3 literal identities, continuation and inspector", async ({ page }, info) => {
    const noWrites = trackDiscoveryOnlyReads(page, info);
    await signIn(page, "/studio/catalog", "explorer");
    await expect(page.getByLabel("Discovery provider")).toHaveValue("s3");
    await page.getByRole("button", { name: "shared", exact: true }).click();
    await page.getByRole("button", { name: "sample-data", exact: true }).click();
    await page.getByRole("button", { name: "equipment/", exact: true }).click();
    await page.getByRole("button", { name: "equipment/data # é%?.jsonl" }).click();
    await expect(page.getByTestId("explorer-inspector")).toContainText("14 bytes");
    await page.screenshot({ path: info.outputPath("explorer-s3-browse.png") });
    await page.getByRole("button", { name: "equipment/sub/", exact: true }).click();
    await expect(page.getByRole("rowheader", { name: "equipment/sub/child.jsonl" })).toBeVisible();
    await page.getByRole("button", { name: "Return to approved prefix" }).click();
    await page.getByRole("button", { name: "Find", exact: true }).click();
    await page.getByLabel("Literal prefix", { exact: true }).fill("trace");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByRole("button", { name: "equipment/trace file.jsonl" })).toBeVisible();
    await expect(page.getByRole("button", { name: "equipment/trace+file.jsonl" })).toBeVisible();
    await page.screenshot({ path: info.outputPath("explorer-s3-find.png") });
    await page.route(url => url.pathname.endsWith("/objects/search") && url.searchParams.has("cursor"),
      route => route.fulfill({ status: 422, json: { code: "SCHEMA_MISMATCH", message: "Expired cursor",
        request_id: "fixture-expired", retryable: false } }), { times: 1 });
    await page.getByRole("button", { name: "Next results" }).click();
    await expect(page.getByText(/continuation is invalid or expired/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("explorer-s3-incomplete.png") });
    await page.getByRole("button", { name: "Restart from first page" }).click();
    await page.getByRole("button", { name: "Next results" }).click();
    const literal = "equipment/trace%2B測試.jsonl";
    await page.getByRole("button", { name: literal }).click();
    await inspectCopied(page, literal);
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await page.getByLabel("Exact object key").fill(literal);
    await page.getByRole("button", { name: "Verify resource" }).click();
    await expect(page.getByText("Visible exact resource verified")).toBeVisible();
    await inspectCopied(page, literal);
    await page.screenshot({ path: info.outputPath("explorer-s3-verify.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("explorer-inspector")).toContainText(literal);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: info.outputPath("explorer-narrow.png"), fullPage: true });
    await noWrites();
  });
}

for (const scenario of [{
  profile: "databricks", provider: "Databricks", browsePath: "/catalog/warehouse/tables",
  findPath: "/catalog/warehouse/tables/search", searchPrefix: "event_", result: "synthetic.fdc.event_unlisted",
  browseResult: "event_trace",
}, {
  profile: "oracle", provider: "Oracle", browsePath: "/catalog/native/oracle/shared/tables",
  findPath: "/catalog/native/oracle/shared/tables/search", searchPrefix: "MEASUREMENTS_",
  result: "APP.MEASUREMENTS_ARCHIVE", browseResult: "MEASUREMENTS",
}] as const) {
  if (discoveryOnly !== scenario.profile) continue;
  test(`unified explorer: ${scenario.provider} Browse cancellation and recovery across operation modes`, async ({ page }, info) => {
    const noWrites = trackDiscoveryOnlyReads(page, info);
    let release!: () => void;
    let fetched!: () => void;
    let finished!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const upstreamReturned = new Promise<void>(resolve => { fetched = resolve; });
    const responseReleased = new Promise<void>(resolve => { finished = resolve; });
    const browseUrl = (url: URL) => url.pathname.endsWith(scenario.browsePath);
    await page.route(browseUrl, async route => {
      try {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        fetched();
        const body = await response.json();
        await gate;
        // Controlled late payload. The original endpoint executes against actual Management.
        await route.fulfill({ response, json: { ...body, items: [{ ...body.items[0], name: "OBSOLETE_BROWSE" }] } })
          .catch(() => undefined);
      } finally {
        finished();
      }
    }, { times: 1 });

    try {
      await signIn(page, "/studio/catalog", "explorer");
      await expect(page.getByLabel("Discovery provider")).toHaveValue(scenario.profile);
      if (scenario.profile === "databricks") {
        await page.getByTestId("catalog-item-synthetic").click();
        await page.getByTestId("catalog-schema-fdc").click();
      } else {
        await page.getByRole("button", { name: "shared", exact: true }).click();
        await page.getByRole("button", { name: "APP", exact: true }).click();
      }
      await upstreamReturned;
      await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`fix01-${scenario.profile}-browse-pending.png`) });
      const aborted = page.waitForEvent("requestfailed", request => browseUrl(new URL(request.url())));
      await page.getByRole("button", { name: "Find", exact: true }).click();
      await aborted;
      await expect(page.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
      await page.getByRole("textbox", { name: "Literal prefix", exact: true }).fill(scenario.searchPrefix);
      const found = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(scenario.findPath));
      await page.getByRole("button", { name: "Search", exact: true }).click();
      expect((await found).ok()).toBe(true);
      await page.getByRole("button", { name: scenario.result }).click();
      await expect(page.getByTestId("explorer-inspector")).toContainText(scenario.result);
      release();
      await responseReleased;
      await expect(page.getByText("OBSOLETE_BROWSE")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`fix01-${scenario.profile}-find-active.png`) });
      await page.getByRole("button", { name: "Browse", exact: true }).click();
      const recoveredRow = scenario.profile === "databricks"
        ? page.getByTestId(`catalog-table-select-${scenario.browseResult}`)
        : page.getByRole("button", { name: scenario.browseResult, exact: true });
      await expect(recoveredRow).toBeVisible();
      await expect(page.getByText("OBSOLETE_BROWSE")).toHaveCount(0);
      await expect(page.getByText(/Metadata request cancelled/)).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`fix01-${scenario.profile}-browse-recovered.png`) });
      await noWrites();
    } finally {
      release();
    }
  });
}
