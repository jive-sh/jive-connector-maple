import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import * as connection from "../src/component/connection";
import * as deviceSignIn from "../src/component/deviceSignIn";
import * as logs from "../src/component/logs";
import * as metrics from "../src/component/metrics";
import * as monitors from "../src/component/monitors";
import schema from "../src/component/schema";
import { createFakeMaple } from "./fake-maple";

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": async () => connection,
  "/convex/deviceSignIn.ts": async () => deviceSignIn,
  "/convex/metrics.ts": async () => metrics,
  "/convex/monitors.ts": async () => monitors,
  "/convex/logs.ts": async () => logs,
};

const CONNECTION_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(11)))}`;
const ORG = "acme-org";
const OWNER = "user_alex";
const CALLER = { holder: "workflow:observability", organization: ORG };
const ALL_RESOURCES = [
  { provider: "observability", resourceType: "metric" },
  { provider: "observability", resourceType: "monitor" },
  { provider: "observability", resourceType: "log" },
];

const action = (name: string) => makeFunctionReference<"action">(name);
const mutation = (name: string) => makeFunctionReference<"mutation">(name);
const query = (name: string) => makeFunctionReference<"query">(name);

let fake: ReturnType<typeof createFakeMaple>;
let t: TestConvex<typeof schema>;
const savedEnv: Record<string, string | undefined> = {};

const ENV_KEYS = ["CONNECTION_KEY", "MAPLE_REGION", "MAPLE_API_URL", "MAPLE_APP_URL", "MAPLE_INGEST_URL"] as const;

beforeAll(() => {
  fake = createFakeMaple();
});

afterAll(() => {
  fake.stop();
});

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env["CONNECTION_KEY"] = CONNECTION_KEY;
  process.env["MAPLE_REGION"] = "us";
  process.env["MAPLE_API_URL"] = fake.baseUrl;
  process.env["MAPLE_APP_URL"] = "https://app.maple.dev";
  process.env["MAPLE_INGEST_URL"] = fake.baseUrl;

  // Reset fake state
  fake.state.requests.length = 0;
  fake.state.verificationOrigin = "https://app.maple.dev";
  fake.state.pollSequence = [{ kind: "complete", token: "maple_ak_live_token_999" }];
  fake.state.session = {
    orgId: "org_maple_1",
    userId: "user_maple_1",
    roles: ["admin"],
    permissions: ["telemetry:read", "sources:manage", "alerts:manage"],
    authMode: "cli",
  };
  fake.state.organization = { id: "org_maple_1", name: "Acme Observability", slug: "acme-obs" };
  fake.state.failOrganizationStatus = null;
  fake.state.failSourceCreateStatus = null;
  fake.state.deleteSourceStatus = 200;
  fake.state.createdSources.length = 0;
  fake.state.deletedSources.length = 0;
  fake.state.revokedSessions.length = 0;
  fake.state.metricsCatalog = [];
  fake.state.timeseriesSeries = [];
  fake.state.promqlMatrix = [];
  fake.state.otlpMetricsPartialSuccess = null;
  fake.state.otlpLogsPartialSuccess = null;
  fake.state.ingestedMetrics.length = 0;
  fake.state.ingestedLogs.length = 0;
  fake.state.rules.clear();
  fake.state.incidents = [];
  fake.state.checks = [];
  fake.state.silences.clear();
  fake.state.logBreakdown = [];
  fake.state.logSearchPages = {};
  fake.state.nextIdCounter = 1;
  delete fake.state.everyCall;
  delete fake.state.everyIngest;

  t = convexTest(schema, modules);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

async function connectFull(requested = ALL_RESOURCES): Promise<string> {
  const result = await t.action(action("connection:connect"), {
    organization: ORG,
    reach: ["*"],
    blob: JSON.stringify({ deviceCode: "dev_code_direct", region: "us" }),
    requested,
  });
  expect(result).toMatchObject({ status: "connected" });
  return result.connection;
}

async function grantAll(connectionId: string) {
  await t.mutation(mutation("connection:allow"), {
    connection: connectionId,
    organization: ORG,
    holder: CALLER.holder,
    grants: [
      { resourceType: "metric", instance: "*", permission: "read" },
      { resourceType: "metric", instance: "*", permission: "ingest" },
      { resourceType: "metric", instance: "prod", permission: "ingest" },
      { resourceType: "monitor", instance: "*", permission: "read" },
      { resourceType: "monitor", instance: "*", permission: "write" },
      { resourceType: "log", instance: "*", permission: "read" },
      { resourceType: "log", instance: "*", permission: "ingest" },
    ],
  });
}

describe("connection.schema and connection.issue", () => {
  test("connection.schema returns serialized observability provider (metric, monitor, log)", async () => {
    const schemas = await t.query(query("connection:schema"), {});
    expect(schemas).toHaveLength(1);
    const provider = schemas[0]!;
    expect(provider.provider).toBe("observability");
    expect(provider.resourceTypes.map((r: { name: string }) => r.name)).toEqual(["metric", "monitor", "log"]);
    const metricType = provider.resourceTypes.find((r: { name: string }) => r.name === "metric")!;
    expect(metricType.operations.map((o: { name: string }) => o.name)).toEqual(["ingest", "ingestBatch", "query"]);
    const monitorType = provider.resourceTypes.find((r: { name: string }) => r.name === "monitor")!;
    expect(monitorType.operations.map((o: { name: string }) => o.name)).toEqual(["status", "mute", "unmute"]);
    const logType = provider.resourceTypes.find((r: { name: string }) => r.name === "log")!;
    expect(logType.operations.map((o: { name: string }) => o.name)).toEqual(["ingest", "query"]);
  });

  test("connection.issue always returns unavailable so credentials never leave the org server", async () => {
    const connectionId = await connectFull();
    await grantAll(connectionId);
    const issued = await t.action(action("connection:issue"), {
      connection: connectionId,
      caller: CALLER,
      grant: { resourceType: "metric", instance: "prod/http.requests", permission: "ingest" },
      job: {
        repository: { id: "1", owner: "jive-sh", name: "app" },
        environment: "latest",
        step: "deploy",
        idToken: null,
      },
    });
    expect(issued).toEqual({
      status: "unavailable",
      reason: "Maple credentials stay sealed on the organization server; call observability resource operations directly.",
    });
  });
});

describe("device sign-in, origins, permissions, rollback, and disconnect", () => {
  test("supports US origin with pending -> 429 slowDown -> complete -> disconnect lifecycle", async () => {
    fake.state.pollSequence = [
      { kind: "pending", interval: 2 },
      { kind: "slowDown" },
      { kind: "complete", token: "maple_ak_us_session_1" },
    ];

    const started = await t.action(action("deviceSignIn:start"), {
      owner: OWNER,
      organization: ORG,
      requested: ALL_RESOURCES,
    });
    expect(started).toMatchObject({
      status: "started",
      userCode: "MAPLE-4242",
      verificationUrl: "https://app.maple.dev/cli/device",
      verificationUrlComplete: "https://app.maple.dev/cli/device?code=MAPLE-4242",
    });

    // Advance past pollAt by patching the waiting row directly in convex-test for deterministic fast polling
    const advancePoll = async () => {
      await t.run(async (ctx) => {
        const rows = await ctx.db.query("deviceSignIns").collect();
        for (const row of rows) {
          if (row.state.status === "waiting") {
            await ctx.db.patch(row._id, { state: { ...row.state, pollAt: Date.now() - 1000 } });
          }
        }
      });
    };

    await advancePoll();
    const poll1 = await t.action(action("deviceSignIn:poll"), {
      owner: OWNER,
      requestId: started.requestId,
      organization: ORG,
      uses: [{ organization: ORG, reach: ["*"] }],
    });
    expect(poll1).toEqual({ status: "pending", pollAfterMs: 2000 });

    await advancePoll();
    const poll2 = await t.action(action("deviceSignIn:poll"), {
      owner: OWNER,
      requestId: started.requestId,
      organization: ORG,
      uses: [{ organization: ORG, reach: ["*"] }],
    });
    expect(poll2).toEqual({ status: "pending", pollAfterMs: 7000 });

    await advancePoll();
    const poll3 = await t.action(action("deviceSignIn:poll"), {
      owner: OWNER,
      requestId: started.requestId,
      organization: ORG,
      uses: [{ organization: ORG, reach: ["*"] }],
    });
    expect(poll3).toMatchObject({
      status: "connected",
      account: "Acme Observability",
    });
    expect(fake.state.createdSources).toHaveLength(1);
    expect(fake.state.createdSources[0]!.body).toEqual({
      name: "Jive observability",
      description: "Managed by jive-connector-maple",
      platform: "opentelemetry",
      allowed_signals: ["metrics", "logs"],
    });

    // Verify 90-day expiry stored on connection
    const connId = poll3.connectionId!;
    const st = await t.query(query("connection:status"), { connection: connId, organization: ORG });
    expect(st.status).toBe("connected");
    expect(st.expiresAt).toBeGreaterThan(Date.now() + 89 * 24 * 60 * 60 * 1000);

    // Disconnect deletes managed source (even if 404) and revokes CLI session
    fake.state.deleteSourceStatus = 404;
    const disc = await t.action(action("connection:disconnect"), { connection: connId, organization: ORG });
    expect(disc).toEqual({ status: "disconnected" });
    expect(fake.state.deletedSources).toEqual([fake.state.createdSources[0]!.id]);
    expect(fake.state.revokedSessions).toEqual(["maple_ak_us_session_1"]);
  });

  test("accepts EU verification origin and rejects hostile origin", async () => {
    fake.state.verificationOrigin = "https://app.eu.maple.dev";
    const euStarted = await t.action(action("deviceSignIn:start"), {
      owner: OWNER,
      organization: ORG,
      inputs: { region: "eu" },
      requested: ALL_RESOURCES,
    });
    expect(euStarted).toMatchObject({
      status: "started",
      verificationUrl: "https://app.eu.maple.dev/cli/device",
    });

    // Hostile origin must be rejected by defineDeviceSignIn
    fake.state.verificationOrigin = "https://evil.example.com";
    const hostileStarted = await t.action(action("deviceSignIn:start"), {
      owner: "user_other",
      organization: ORG,
      requested: ALL_RESOURCES,
    });
    expect(hostileStarted).toEqual({
      status: "refused",
      reason: "Maple couldn't start authorization. Try again.",
    });
  });

  test("handles denied and expired device sign-in states", async () => {
    fake.state.pollSequence = [{ kind: "denied" }];
    const started1 = await t.action(action("deviceSignIn:start"), {
      owner: OWNER,
      organization: ORG,
      requested: ALL_RESOURCES,
    });
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("deviceSignIns").collect();
      for (const row of rows) {
        if (row.state.status === "waiting") await ctx.db.patch(row._id, { state: { ...row.state, pollAt: 0 } });
      }
    });
    const denied = await t.action(action("deviceSignIn:poll"), {
      owner: OWNER,
      requestId: started1.requestId,
      organization: ORG,
      uses: [{ organization: ORG, reach: ["*"] }],
    });
    expect(denied).toMatchObject({ status: "denied" });

    fake.state.pollSequence = [{ kind: "expired" }];
    const started2 = await t.action(action("deviceSignIn:start"), {
      owner: OWNER,
      organization: ORG,
      requested: ALL_RESOURCES,
    });
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("deviceSignIns").collect();
      for (const row of rows) {
        if (row.state.status === "waiting") await ctx.db.patch(row._id, { state: { ...row.state, pollAt: 0 } });
      }
    });
    const expired = await t.action(action("deviceSignIn:poll"), {
      owner: OWNER,
      requestId: started2.requestId,
      organization: ORG,
      uses: [{ organization: ORG, reach: ["*"] }],
    });
    expect(expired).toEqual({ status: "expired" });
  });

  test("rejects namespace-limited roles and revokes CLI session", async () => {
    fake.state.session.namespaces = ["staging"];
    const result = await t.action(action("connection:connect"), {
      organization: ORG,
      reach: ["*"],
      blob: JSON.stringify({ deviceCode: "dev_ns", region: "us" }),
      requested: ALL_RESOURCES,
    });
    expect(result).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("namespace-limited"),
    });
    expect(fake.state.revokedSessions).toEqual(["maple_ak_live_token_999"]);
    expect(fake.state.createdSources).toHaveLength(0);
  });

  test("rejects insufficient permissions and revokes CLI session", async () => {
    fake.state.session.permissions = ["telemetry:read"];
    const result = await t.action(action("connection:connect"), {
      organization: ORG,
      reach: ["*"],
      blob: JSON.stringify({ deviceCode: "dev_perm", region: "us" }),
      requested: [{ provider: "observability", resourceType: "monitor" }],
    });
    expect(result).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("lacks the permissions"),
    });
    expect(fake.state.revokedSessions).toEqual(["maple_ak_live_token_999"]);
  });

  test("rolls back created source AND revokes CLI session when org fetch fails", async () => {
    fake.state.failOrganizationStatus = 500;
    const result = await t.action(action("connection:connect"), {
      organization: ORG,
      reach: ["*"],
      blob: JSON.stringify({ deviceCode: "dev_rollback", region: "us" }),
      requested: ALL_RESOURCES,
    });
    expect(result).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("could not identify the organization"),
    });
    expect(fake.state.createdSources).toHaveLength(1);
    expect(fake.state.deletedSources).toEqual([fake.state.createdSources[0]!.id]);
    expect(fake.state.revokedSessions).toEqual(["maple_ak_live_token_999"]);
  });

  test("monitor-only sign-in skips creating a managed OTLP source", async () => {
    const connId = await connectFull([{ provider: "observability", resourceType: "monitor" }]);
    expect(fake.state.createdSources).toHaveLength(0);
    await grantAll(connId);
    // Calling metric.ingest is refused at the gate because metric was not enabled on this connection
    const res = await t.action(action("metrics:ingest"), {
      connection: connId,
      caller: CALLER,
      id: "prod/cpu.usage",
      samples: [{ timestamp: Date.now(), value: 1, kind: "gauge" }],
    });
    expect(res).toMatchObject({ status: "refused" });
  });

  test("secretsOf scrubs both apiKey and sourceSecret from failure messages", async () => {
    const connId = await connectFull();
    await grantAll(connId);
    const leakedSecret = fake.state.createdSources[0]!.secret;
    // Inject sourceSecret inside OTLP partialSuccess errorMessage so MapleFailure message includes it
    fake.state.otlpMetricsPartialSuccess = {
      rejectedDataPoints: 1,
      errorMessage: `rejected with maple_ak_live_token_999 and ${leakedSecret}`,
    };
    const res = await t.action(action("metrics:ingest"), {
      connection: connId,
      caller: CALLER,
      id: "prod/cpu.usage",
      samples: [{ timestamp: 1_700_000_000_000, value: 0.5, kind: "gauge" }],
    });
    expect(res.status).toBe("refused");
    if (res.status === "refused") {
      expect(res.reason).not.toContain("maple_ak_live_token_999");
      expect(res.reason).not.toContain(leakedSecret);
    }
  });
});

describe("metrics resource operations", () => {
  test("list, get, ingest, ingestBatch, query (timeseries + PromQL), and CRUD refusals", async () => {
    const connId = await connectFull();
    await grantAll(connId);
    const expectedSourceSecret = fake.state.createdSources[0]!.secret;

    // CRUD refusals
    expect(
      await t.action(action("metrics:create"), { connection: connId, caller: CALLER, spec: {} }),
    ).toMatchObject({ status: "refused" });
    expect(
      await t.action(action("metrics:update"), { connection: connId, caller: CALLER, id: "prod/m", changes: {} }),
    ).toMatchObject({ status: "refused" });
    expect(
      await t.action(action("metrics:remove"), { connection: connId, caller: CALLER, id: "prod/m" }),
    ).toMatchObject({ status: "refused" });

    // list and get
    fake.state.metricsCatalog = [
      { name: "http.requests", type: "sum", service_name: "prod", unit: "1" },
      { name: "http.latency", type: "histogram", service_name: "prod", unit: "ms" },
      { name: "other.metric", type: "gauge", service_name: "staging", unit: "" },
    ];
    const listed = await t.action(action("metrics:list"), {
      connection: connId,
      caller: CALLER,
      parent: { namespace: "prod" },
    });
    expect(listed).toEqual({
      status: "listed",
      resources: [
        { id: "prod/http.requests", namespace: "prod", name: "http.requests", kind: "counter", unit: "1" },
        { id: "prod/http.latency", namespace: "prod", name: "http.latency", kind: "histogram", unit: "ms" },
      ],
    });

    const found = await t.action(action("metrics:get"), {
      connection: connId,
      caller: CALLER,
      id: "prod/http.latency",
    });
    expect(found).toEqual({
      status: "found",
      resource: { id: "prod/http.latency", namespace: "prod", name: "http.latency", kind: "histogram", unit: "ms" },
    });

    const missing = await t.action(action("metrics:get"), {
      connection: connId,
      caller: CALLER,
      id: "prod/does.not.exist",
    });
    expect(missing).toEqual({ status: "missing" });

    // ingest and ingestBatch
    const ingested = await t.action(action("metrics:ingest"), {
      connection: connId,
      caller: CALLER,
      id: "prod/http.requests",
      samples: [{ timestamp: 1_700_000_000_000, value: 5, kind: "counter", attributes: { env: "prod" } }],
    });
    expect(ingested).toEqual({ status: "accepted", count: 1 });
    expect(fake.state.ingestedMetrics[0]!.authorization).toBe(`Bearer ${expectedSourceSecret}`);

    const batchIngested = await t.action(action("metrics:ingestBatch"), {
      connection: connId,
      caller: CALLER,
      id: "prod",
      metrics: [
        { name: "a", samples: [{ timestamp: 1_700_000_000_000, value: 1, kind: "gauge" }] },
        { name: "b", unit: "ms", samples: [{ timestamp: 1_700_000_001_000, value: 2, kind: "histogram" }] },
      ],
    });
    expect(batchIngested).toEqual({ status: "accepted", count: 2 });

    // ingestBatch enforces namedOnly namespace grant (wildcard "*" does not cover ungranted namespace "staging")
    const ungrantedBatch = await t.action(action("metrics:ingestBatch"), {
      connection: connId,
      caller: CALLER,
      id: "staging",
      metrics: [{ name: "a", samples: [{ timestamp: 1_700_000_000_000, value: 1, kind: "gauge" }] }],
    });
    expect(ungrantedBatch).toMatchObject({ status: "refused" });

    // query via /v2/metrics/timeseries (simple + single groupBy)
    fake.state.timeseriesSeries = [
      { group: "/checkout", points: [{ timestamp: "2026-07-15T12:00:00.000Z", value: 15 }] },
    ];
    const tsQuery = await t.action(action("metrics:query"), {
      connection: connId,
      caller: CALLER,
      id: "prod/http.requests",
      from: Date.parse("2026-07-15T12:00:00.000Z"),
      to: Date.parse("2026-07-15T13:00:00.000Z"),
      aggregation: "sum",
      stepSeconds: 60,
      groupBy: ["http.route"],
    });
    expect(tsQuery).toEqual({
      status: "queried",
      series: [
        {
          attributes: { "http.route": "/checkout" },
          points: [{ timestamp: Date.parse("2026-07-15T12:00:00.000Z"), value: 15 }],
        },
      ],
    });
    const tsReq = fake.state.requests.find((r) => r.path === "/v2/metrics/timeseries")!;
    expect(tsReq.body).toMatchObject({
      aggregation: "sum",
      bucket_seconds: 60,
      group_by: "attribute",
      group_by_attribute_key: "http.route",
      filters: { metric_name: "http.requests", metric_type: "sum", service_name: "prod" },
    });

    // query via PromQL when filter is present
    fake.state.promqlMatrix = [
      { metric: { http_method: "POST", status_code: "500" }, values: [[1752580800, "42.5"]] },
    ];
    const promQuery = await t.action(action("metrics:query"), {
      connection: connId,
      caller: CALLER,
      id: "prod/http.requests",
      from: 1752580800000,
      to: 1752584400000,
      aggregation: "sum",
      stepSeconds: 60,
      filter: { "http.route": '/pay"x' },
      groupBy: ["http.method", "status.code"],
    });
    expect(promQuery).toEqual({
      status: "queried",
      series: [
        {
          attributes: { http_method: "POST", status_code: "500" },
          points: [{ timestamp: 1752580800000, value: 42.5 }],
        },
      ],
    });
    const promReq = fake.state.requests.find((r) => r.path === "/v2/metrics/prometheus/api/v1/query_range")!;
    expect(promReq.body).toMatchObject({
      query: 'sum by (http_method, status_code)(http_requests{job=~"prod(/prod)?", http_route="/pay\\"x"})',
      step: "60",
    });
  });
});

describe("monitors resource operations", () => {
  test("CRUD, namespace isolation, windowSeconds validation, status composition, mute, and unmute", async () => {
    const connId = await connectFull();
    await grantAll(connId);

    // Invalid windowSeconds refused
    const badWindow = await t.action(action("monitors:create"), {
      connection: connId,
      caller: CALLER,
      spec: {
        namespace: "prod",
        name: "Bad window",
        query: { kind: "metric", metric: "cpu", aggregation: "avg" },
        message: "msg",
        threshold: 0.9,
        operator: "gt",
        windowSeconds: 90,
      },
    });
    expect(badWindow).toMatchObject({ status: "refused", reason: expect.stringContaining("multiple of 60") });

    // Create metric monitor
    const created = await t.action(action("monitors:create"), {
      connection: connId,
      caller: CALLER,
      spec: {
        namespace: "prod",
        name: "High error count",
        query: { kind: "metric", metric: "http.errors", aggregation: "sum", filter: { route: "/api" } },
        message: "Errors spiked on /api",
        threshold: 10,
        operator: "gt",
        windowSeconds: 300,
        severity: "critical",
      },
    });
    expect(created.status).toBe("ready");
    if (created.status !== "ready") throw new Error("expected ready");
    expect(created.resource).toMatchObject({
      id: `prod/${created.resource.immutableId}`,
      namespace: "prod",
      name: "High error count",
      message: "Errors spiked on /api",
      threshold: 10,
      operator: "gt",
      windowSeconds: 300,
      severity: "critical",
      enabled: true,
      url: `https://app.maple.dev/alerts/rules/${created.resource.immutableId}`,
      query: { kind: "metric", metric: "http.errors", aggregation: "sum", filter: { route: "/api" } },
    });

    // Namespace isolation: reading with wrong namespace returns missing
    const wrongNs = await t.action(action("monitors:get"), {
      connection: connId,
      caller: CALLER,
      id: `staging/${created.resource.immutableId}`,
    });
    expect(wrongNs).toEqual({ status: "missing" });

    // List only returns rules in prod
    const listedProd = await t.action(action("monitors:list"), {
      connection: connId,
      caller: CALLER,
      parent: { namespace: "prod" },
    });
    expect(listedProd.status).toBe("listed");
    expect(listedProd.resources).toHaveLength(1);
    const listedStaging = await t.action(action("monitors:list"), {
      connection: connId,
      caller: CALLER,
      parent: { namespace: "staging" },
    });
    expect(listedStaging).toEqual({ status: "listed", resources: [] });

    // Update monitor
    const updated = await t.action(action("monitors:update"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
      changes: { threshold: 25, enabled: false, windowSeconds: 600 },
    });
    expect(updated).toMatchObject({
      status: "ready",
      resource: { threshold: 25, enabled: false, windowSeconds: 600 },
    });

    // Mute validation: empty reason, past timestamp, >30 days
    expect(
      await t.action(action("monitors:mute"), {
        connection: connId,
        caller: CALLER,
        id: created.resource.id,
        until: Date.now() + 3600_000,
        reason: "   ",
      }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("non-empty reason") });
    expect(
      await t.action(action("monitors:mute"), {
        connection: connId,
        caller: CALLER,
        id: created.resource.id,
        until: Date.now() - 1000,
        reason: "past",
      }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("future") });
    expect(
      await t.action(action("monitors:mute"), {
        connection: connId,
        caller: CALLER,
        id: created.resource.id,
        until: Date.now() + 31 * 24 * 60 * 60 * 1000,
        reason: "too long",
      }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("30 days") });

    // Mute and status composition
    const futureUntil = Date.now() + 3600_000;
    const muted = await t.action(action("monitors:mute"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
      until: futureUntil,
      reason: "Deploying v2",
    });
    expect(muted.status).toBe("muted");

    // Open warning incident -> warn state
    fake.state.incidents = [
      {
        id: "inc_warn",
        rule_id: created.resource.immutableId,
        status: "open",
        severity: "warning",
        first_triggered_at: "2026-07-15T10:00:00.000Z",
        last_triggered_at: "2026-07-15T10:05:00.000Z",
      },
    ];
    expect(
      await t.action(action("monitors:status"), {
        connection: connId,
        caller: CALLER,
        id: created.resource.id,
      }),
    ).toMatchObject({ status: "found", state: "warn", mutedUntil: futureUntil });

    // Open critical incident -> alert state + lastTriggeredAt + mutedUntil
    fake.state.incidents = [
      {
        id: "inc_1",
        rule_id: created.resource.immutableId,
        status: "open",
        severity: "critical",
        first_triggered_at: "2026-07-15T10:00:00.000Z",
        last_triggered_at: "2026-07-15T10:15:00.000Z",
      },
    ];
    const stAlert = await t.action(action("monitors:status"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
    });
    expect(stAlert).toEqual({
      status: "found",
      state: "alert",
      enabled: false,
      lastTriggeredAt: Date.parse("2026-07-15T10:15:00.000Z"),
      mutedUntil: futureUntil,
    });

    // Unmute with explicit silenceId
    if (muted.status === "muted") {
      expect(
        await t.action(action("monitors:unmute"), {
          connection: connId,
          caller: CALLER,
          id: created.resource.id,
          silenceId: muted.silenceId,
        }),
      ).toEqual({ status: "unmuted" });
    }

    // Mute again, then unmute without explicit silenceId ends all active silences for the rule
    const muted2 = await t.action(action("monitors:mute"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
      until: futureUntil,
      reason: "Second window",
    });
    expect(muted2.status).toBe("muted");
    const unmuted = await t.action(action("monitors:unmute"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
    });
    expect(unmuted).toEqual({ status: "unmuted" });

    // Resolved incident + skipped check -> noData
    fake.state.incidents = [
      {
        id: "inc_1",
        rule_id: created.resource.immutableId,
        status: "resolved",
        severity: "critical",
        last_triggered_at: "2026-07-15T10:15:00.000Z",
      },
    ];
    fake.state.checks = [{ status: "skipped", level: null, skip_reason: "no_data" }];
    expect(
      await t.action(action("monitors:status"), {
        connection: connId,
        caller: CALLER,
        id: created.resource.id,
      }),
    ).toMatchObject({ status: "found", state: "noData", mutedUntil: null });

    // Resolved incident + healthy check -> ok state + mutedUntil null
    fake.state.checks = [{ status: "healthy", level: null, skip_reason: null }];
    const stOk = await t.action(action("monitors:status"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
    });
    expect(stOk).toMatchObject({ status: "found", state: "ok", mutedUntil: null });

    // Create log and raw monitors and verify round-trip
    const logMonitor = await t.action(action("monitors:create"), {
      connection: connId,
      caller: CALLER,
      spec: {
        namespace: "prod",
        name: "Checkout error logs",
        query: { kind: "log", search: "timeout", severity: "error", filter: { service: "checkout" } },
        message: "Log errors spiked",
        threshold: 5,
        operator: "gte",
        windowSeconds: 300,
      },
    });
    expect(logMonitor).toMatchObject({
      status: "ready",
      resource: {
        query: { kind: "log", search: "timeout", severity: "error", filter: { service: "checkout" } },
      },
    });

    const rawMonitor = await t.action(action("monitors:create"), {
      connection: connId,
      caller: CALLER,
      spec: {
        namespace: "prod",
        name: "Raw SQL monitor",
        query: {
          kind: "raw",
          expression: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
        },
        message: "Raw SQL breached",
        threshold: 1,
        operator: "gt",
        windowSeconds: 60,
      },
    });
    expect(rawMonitor).toMatchObject({
      status: "ready",
      resource: {
        query: {
          kind: "raw",
          expression: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
        },
      },
    });

    // Remove monitor
    const removed = await t.action(action("monitors:remove"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
    });
    expect(removed).toEqual({ status: "removed" });
    const removedAgain = await t.action(action("monitors:remove"), {
      connection: connId,
      caller: CALLER,
      id: created.resource.id,
    });
    expect(removedAgain).toEqual({ status: "missing" });
  });
});

describe("logs resource operations", () => {
  test("list, get, ingest, paginated query, and CRUD refusals", async () => {
    const connId = await connectFull();
    await grantAll(connId);
    const expectedSourceSecret = fake.state.createdSources[0]!.secret;

    expect(
      await t.action(action("logs:create"), { connection: connId, caller: CALLER, spec: {} }),
    ).toMatchObject({ status: "refused" });

    fake.state.logBreakdown = [
      { name: "api-gateway", value: 120 },
      { name: "worker", value: 45 },
    ];
    const listed = await t.action(action("logs:list"), {
      connection: connId,
      caller: CALLER,
      parent: { namespace: "prod" },
    });
    expect(listed).toEqual({
      status: "listed",
      resources: [
        { id: "prod/api-gateway", namespace: "prod", stream: "api-gateway" },
        { id: "prod/worker", namespace: "prod", stream: "worker" },
      ],
    });

    // get missing when search returns empty, found when non-empty
    expect(
      await t.action(action("logs:get"), { connection: connId, caller: CALLER, id: "prod/empty" }),
    ).toEqual({ status: "missing" });

    fake.state.logSearchPages = {
      __first__: {
        data: [
          {
            timestamp: "2026-07-15T12:00:00.000Z",
            severity_text: "ERROR",
            severity_number: 17,
            service_name: "api-gateway",
            body: "checkout failed",
            log_attributes: { order_id: "ord_1" },
            resource_attributes: { "service.namespace": "prod" },
          },
        ],
        next_cursor: "cur_page_2",
      },
      cur_page_2: {
        data: [
          {
            timestamp: "2026-07-15T12:01:00.000Z",
            severity_text: "FATAL",
            severity_number: 21,
            service_name: "api-gateway",
            body: "panic in checkout",
            log_attributes: { order_id: "ord_2" },
            resource_attributes: { "service.namespace": "prod" },
          },
        ],
        next_cursor: null,
      },
    };

    expect(
      await t.action(action("logs:get"), { connection: connId, caller: CALLER, id: "prod/api-gateway" }),
    ).toEqual({
      status: "found",
      resource: { id: "prod/api-gateway", namespace: "prod", stream: "api-gateway" },
    });

    // ingest logs
    const ingested = await t.action(action("logs:ingest"), {
      connection: connId,
      caller: CALLER,
      id: "prod/api-gateway",
      entries: [
        { timestamp: 1_700_000_000_000, severity: "error", body: "boom", attributes: { route: "/checkout" } },
      ],
    });
    expect(ingested).toEqual({ status: "accepted", count: 1 });
    expect(fake.state.ingestedLogs[0]!.authorization).toBe(`Bearer ${expectedSourceSecret}`);

    // query page 1 + page 2 with cursor pagination
    const page1 = await t.action(action("logs:query"), {
      connection: connId,
      caller: CALLER,
      id: "prod/api-gateway",
      from: Date.parse("2026-07-15T11:00:00.000Z"),
      to: Date.parse("2026-07-15T13:00:00.000Z"),
      search: "checkout",
      severity: "error",
      limit: 1,
    });
    expect(page1).toEqual({
      status: "listed",
      cursor: "cur_page_2",
      entries: [
        {
          timestamp: Date.parse("2026-07-15T12:00:00.000Z"),
          severity: "error",
          body: "checkout failed",
          attributes: { "service.namespace": "prod", order_id: "ord_1" },
        },
      ],
    });

    const searchReq = fake.state.requests.find(
      (r) => r.path === "/v2/logs/search" && (r.body as Record<string, unknown>)["filters"] !== undefined && ((r.body as Record<string, unknown>)["filters"] as Record<string, unknown>)["body_search"] === "checkout",
    )!;
    expect(searchReq.body).toMatchObject({
      limit: 1,
      filters: {
        service_namespace: "prod",
        service_name: "api-gateway",
        body_search: "checkout",
        minimum_severity: 17,
      },
    });

    const page2 = await t.action(action("logs:query"), {
      connection: connId,
      caller: CALLER,
      id: "prod/api-gateway",
      from: Date.parse("2026-07-15T11:00:00.000Z"),
      to: Date.parse("2026-07-15T13:00:00.000Z"),
      cursor: "cur_page_2",
      limit: 1,
    });
    expect(page2).toEqual({
      status: "listed",
      cursor: null,
      entries: [
        {
          timestamp: Date.parse("2026-07-15T12:01:00.000Z"),
          severity: "fatal",
          body: "panic in checkout",
          attributes: { "service.namespace": "prod", order_id: "ord_2" },
        },
      ],
    });
  });
});

describe("the account's status", () => {
  const status = async () => (await t.query(query("connection:forOrganization"), { organization: ORG }))[0].status;
  const list = (connection: string) => t.action(action("metrics:list"), { connection, caller: CALLER, parent: { namespace: "prod" } });
  const ingest = (connection: string) => t.action(action("metrics:ingest"), {
    connection, caller: CALLER, id: "prod/http.requests", samples: [{ timestamp: Date.now(), value: 1, kind: "gauge" }],
  });
  let connected: string;
  beforeEach(async () => {
    connected = await connectFull();
    await grantAll(connected);
  });

  test("is expired once Maple refuses the API key, until the person signs in again", async () => {
    expect(await status()).toEqual({ _tag: "Connected" });
    fake.state.everyCall = () => Response.json({ error: { type: "authentication_error", code: "invalid_credentials" } }, { status: 401 });
    expect(await list(connected)).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
    delete fake.state.everyCall;
    expect(await connectFull()).toBe(connected);
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { name: "a missing scope", answer: () => Response.json({ error: { type: "permission_error", code: "insufficient_scope" } }, { status: 403 }) },
    { name: "a rate limit", answer: () => new Response(null, { status: 429, headers: { "retry-after": "5" } }) },
    { name: "an outage", answer: () => new Response(null, { status: 503 }) },
  ])("stays connected after $name", async ({ answer }) => {
    fake.state.everyCall = answer;
    expect(await list(connected)).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test("stays connected when ingest refuses the source's own secret", async () => {
    fake.state.everyIngest = () => new Response(null, { status: 401 });
    expect(await ingest(connected)).toMatchObject({ status: "refused", reason: expect.stringContaining("HTTP 401") });
    expect(await status()).toEqual({ _tag: "Connected" });
  });
});
