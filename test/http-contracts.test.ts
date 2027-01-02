import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import schema from "../src/component/schema";
import { API_KEY, APP, FakeMaple, wire } from "./fake-maple";

/**
 * Real HTTP wire-contract & pagination tests for `jive-connector-maple`:
 * - Multi-page cursor pagination & 20-page cursor-loop cap on `monitors:list` and `dashboards:list`
 * - Dashboard cross-namespace isolation, optimistic concurrency 409, PATCH/DELETE 404, and bare-ID reach enforcement
 * - `401 -> SignInExpired` vs `403`/`429 (Retry-After)`/`503`/malformed-JSON across monitors, dashboards, and metrics
 * - `connection:request` replacement warnings and subset resource-type gating with zero HTTP leakage
 */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/metrics.ts": () => import("../src/component/metrics"),
  "/convex/monitors.ts": () => import("../src/component/monitors"),
  "/convex/logs.ts": () => import("../src/component/logs"),
  "/convex/dashboards.ts": () => import("../src/component/dashboards"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "MAPLE_REGION", "MAPLE_API_URL", "MAPLE_APP_URL", "MAPLE_INGEST_URL"] as const;
const before = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));

const ORG = "acme-org";
const METRIC = { provider: "observability", resourceType: "metric" };
const MONITOR = { provider: "observability", resourceType: "monitor" };
const LOG = { provider: "observability", resourceType: "log" };
const DASHBOARD = { provider: "observability", resourceType: "dashboard" };
const ALL_RESOURCES = [METRIC, MONITOR, LOG, DASHBOARD];

type Args = Record<string, unknown>;

const connectedAs = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;

let maple = new FakeMaple();
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);

const ruleFixture = (id: string, ns: string) => ({
  id,
  name: `Rule ${id}`,
  notes: "note",
  enabled: true,
  severity: "warning",
  tags: [`ns:${ns}`],
  signal_type: "raw_query",
  comparator: "gt",
  threshold: 1,
  window_minutes: 5,
  raw_query_sql: "SELECT 1",
  ...wire('{"last_evaluated_at":null}'),
});

const dashboardFixture = (id: string, ns: string, version = 1) => ({
  id,
  name: `Dash ${id}`,
  ...wire('{"description":null,"refresh_interval_seconds":null}'),
  tags: [`ns:${ns}`],
  time_range: { type: "relative", value: "24h" },
  sections: [],
  variables: [],
  widgets: [],
  version,
});

beforeEach(async () => {
  await maple.stop();
  maple = new FakeMaple();
  for (const name of ENVIRONMENT) delete process.env[name];
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(21)))}`;
  process.env["MAPLE_API_URL"] = maple.address;
  process.env["MAPLE_APP_URL"] = APP;
  process.env["MAPLE_INGEST_URL"] = maple.address;
  t = convexTest(schema, modules);
  connection = connectedAs(
    await run("connection:connect", {
      organization: ORG,
      reach: ["*"],
      blob: JSON.stringify({ deviceCode: "dev_code_direct", region: "us" }),
      requested: [...ALL_RESOURCES],
    }),
  );
  maple.seen = [];
});

afterAll(async () => {
  await maple.stop();
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});

describe("multi-page pagination and loop protection", () => {
  test("paginates monitors:list and dashboards:list across cursors, filters other namespaces, and caps infinite cursor loops at 20 pages", async () => {
    maple.answers.set("GET /v2/alerts/rules", (req) => {
      const cursor = Option.getOrElse(Option.fromUndefinedOr(req.query["cursor"]), () => "");
      if (cursor === "") {
        return Response.json({
          object: "list",
          data: [ruleFixture("r1", "prod"), ruleFixture("r-other", "staging")],
          has_more: true,
          next_cursor: "cur-2",
        });
      }
      return Response.json({
        object: "list",
        data: [ruleFixture("r2", "prod")],
        has_more: false,
        ...wire('{"next_cursor":null}'),
      });
    });

    const monitors = Schema.decodeUnknownSync(
      Schema.Struct({ status: Schema.Literal("listed"), resources: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    )(await run("monitors:list", { connection, organization: ORG, parent: { namespace: "prod" } }));
    expect(monitors.resources.map(({ id }) => id)).toEqual(["prod/r1", "prod/r2"]);
    expect(maple.sent("GET", "/v2/alerts/rules").map(({ query }) => query)).toEqual([{ limit: "100" }, { limit: "100", cursor: "cur-2" }]);

    maple.answers.set("GET /v2/dashboards", (req) => {
      const cursor = Option.getOrElse(Option.fromUndefinedOr(req.query["cursor"]), () => "");
      if (cursor === "") {
        return Response.json({
          object: "list",
          data: [dashboardFixture("d1", "prod"), dashboardFixture("d-other", "staging")],
          has_more: true,
          next_cursor: "dcur-2",
        });
      }
      return Response.json({
        object: "list",
        data: [dashboardFixture("d2", "prod")],
        has_more: false,
        ...wire('{"next_cursor":null}'),
      });
    });

    const dashboards = Schema.decodeUnknownSync(
      Schema.Struct({ status: Schema.Literal("listed"), resources: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    )(await run("dashboards:list", { connection, organization: ORG, parent: { namespace: "prod" } }));
    expect(dashboards.resources.map(({ id }) => id)).toEqual(["prod/d1", "prod/d2"]);

    // Infinite cursor loop terminates at MAX_LIST_PAGES (20) rather than hanging.
    maple.seen = [];
    maple.answers.set("GET /v2/dashboards", () =>
      Response.json({ object: "list", data: [dashboardFixture("d-loop", "prod")], has_more: true, next_cursor: "stuck" }),
    );
    const looped = await run("dashboards:list", { connection, organization: ORG, parent: { namespace: "prod" } });
    expect(looped).toMatchObject({ status: "listed" });
    expect(maple.sent("GET", "/v2/dashboards")).toHaveLength(20);
  });

  test("paginates alert destinations during monitors:create and attaches enabled destinations across pages", async () => {
    maple.answers.set("GET /v2/alerts/destinations", (req) => {
      const cursor = Option.getOrElse(Option.fromUndefinedOr(req.query["cursor"]), () => "");
      if (cursor === "") {
        return Response.json({
          object: "list",
          data: [{ id: "dest_p1", enabled: false }],
          has_more: true,
          next_cursor: "d-page-2",
        });
      }
      return Response.json({
        object: "list",
        data: [{ id: "dest_p2", enabled: true }],
        has_more: false,
        ...wire('{"next_cursor":null}'),
      });
    });

    const created = await run("monitors:create", {
      connection,
      organization: ORG,
      spec: {
        namespace: "prod",
        name: "Scrape failing",
        query: { kind: "metric", metric: "jive.convex.scrape.deployments_total", aggregation: "max", filter: { status: "error" } },
        message: "Convex usage scrape failing",
        threshold: 0,
        operator: "gt",
        windowSeconds: 900,
        severity: "critical",
        enabled: true,
      },
    });
    expect(created).toMatchObject({ status: "ready" });
    expect(maple.sent("GET", "/v2/alerts/destinations").map(({ query }) => query)).toEqual([{ limit: "100" }, { limit: "100", cursor: "d-page-2" }]);
    expect(maple.bodies("POST", "/v2/alerts/rules")).toMatchObject([{ destination_ids: ["dest_p2"], window_minutes: 15, threshold: 0, severity: "critical" }]);
  });
});

describe("dashboard cross-namespace isolation, concurrency 409, 404 races, and bare-ID reach checks", () => {
  test("hides dashboards in other namespaces, surfaces 409 concurrency conflict, handles 404 PATCH/DELETE, and enforces reach on bare IDs", async () => {
    maple.dashboards.set("dash_prod", dashboardFixture("dash_prod", "prod", 2));
    maple.dashboards.set("dash_staging", dashboardFixture("dash_staging", "staging", 1));

    // Cross-namespace read/update/remove sees missing and never writes.
    expect(await run("dashboards:get", { connection, organization: ORG, id: "staging/dash_prod" })).toEqual({ status: "missing" });
    expect(await run("dashboards:update", { connection, organization: ORG, id: "staging/dash_prod", changes: { name: "Hijack" } })).toEqual({
      status: "missing",
    });
    expect(await run("dashboards:remove", { connection, organization: ORG, id: "staging/dash_prod" })).toEqual({ status: "missing" });
    expect(maple.seen.filter(({ method }) => method === "PATCH" || method === "DELETE")).toEqual([]);

    // Optimistic concurrency 409 returns explicit refusal.
    const staleUpdate = await run("dashboards:update", {
      connection,
      organization: ORG,
      id: "prod/dash_prod",
      changes: { name: "Stale", expectedVersion: 1 },
    });
    expect(staleUpdate).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("changed concurrently"),
    });

    // 404 on PATCH / DELETE race returns missing cleanly.
    maple.answers.set("PATCH /v2/dashboards/dash_prod", () => Response.json({ error: "not_found" }, { status: 404 }));
    expect(await run("dashboards:update", { connection, organization: ORG, id: "prod/dash_prod", changes: { name: "Race" } })).toEqual({ status: "missing" });
    maple.answers.set("DELETE /v2/dashboards/dash_prod", () => Response.json({ error: "not_found" }, { status: 404 }));
    expect(await run("dashboards:remove", { connection, organization: ORG, id: "prod/dash_prod" })).toEqual({ status: "missing" });

    // Narrow reach connection accepts bare ID in reach and refuses bare ID outside reach with zero writes.
    const narrow = connectedAs(
      await run("connection:connect", {
        organization: ORG,
        reach: ["prod"],
        blob: JSON.stringify({ deviceCode: "dev_code_direct", region: "us" }),
        requested: [...ALL_RESOURCES],
      }),
    );
    maple.seen = [];
    expect(await run("dashboards:get", { connection: narrow, organization: ORG, id: "dash_prod" })).toMatchObject({
      status: "found",
      resource: { id: "prod/dash_prod", immutableId: "dash_prod" },
    });
    expect(await run("dashboards:get", { connection: narrow, organization: ORG, id: "dash_staging" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(await run("dashboards:update", { connection: narrow, organization: ORG, id: "dash_staging", changes: { name: "Nope" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(await run("dashboards:remove", { connection: narrow, organization: ORG, id: "dash_staging" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(maple.seen.filter(({ method }) => method === "PATCH" || method === "DELETE")).toEqual([]);
  });
});

describe("HTTP error contracts and subset resource-type gating", () => {
  test("preserves Retry-After on 429, keeps connection live on 403/429/503/bad-JSON, and expires connection on 401", async () => {
    maple.maybeEveryCall = Option.some(() => Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "17" } }));
    const limited = await run("dashboards:list", { connection, organization: ORG, parent: { namespace: "prod" } });
    expect(limited).toMatchObject({ status: "refused", reason: expect.stringContaining("HTTP 429 (retry after 17s)") });
    expect(JSON.stringify(limited)).not.toContain(API_KEY);

    for (const badResponse of [
      () => Response.json({ error: API_KEY }, { status: 403 }),
      () => Response.json({ error: { message: `invalid with ${API_KEY}` } }, { status: 400 }),
      () => Response.json({ error: API_KEY }, { status: 503 }),
      () => new Response(`<html>${API_KEY}</html>`, { status: 200 }),
    ]) {
      maple.maybeEveryCall = Option.some(badResponse);
      const answer = await run("monitors:list", { connection, organization: ORG, parent: { namespace: "prod" } });
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(API_KEY);
      expect(await query("connection:forOrganization", { organization: ORG })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);
    }

    // 401 expires the sign-in.
    maple.maybeEveryCall = Option.some(() => Response.json({ error: "unauthorized" }, { status: 401 }));
    expect(await run("dashboards:list", { connection, organization: ORG, parent: { namespace: "prod" } })).toMatchObject({ status: "refused" });
    expect(await query("connection:forOrganization", { organization: ORG })).toMatchObject([{ connection, status: { _tag: "SignInExpired" } }]);
  });

  test("warns about dropped resource types on replacement and gates disabled resource types with zero HTTP calls", async () => {
    const subset = [MONITOR];
    const asked = Schema.decodeUnknownSync(
      Schema.StructWithRest(Schema.Struct({ status: Schema.Literal("ready"), warning: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]),
    )(await query("connection:request", { requested: subset, replacing: { connection, organization: ORG } }));
    expect(asked.warning).toContain("lose access");

    const replaced = connectedAs(
      await run("connection:connect", {
        organization: ORG,
        reach: ["*"],
        blob: JSON.stringify({ deviceCode: "dev_code_direct", region: "us" }),
        requested: subset,
      }),
    );
    expect(replaced).toBe(connection);
    maple.seen = [];
    const blocked = await run("dashboards:list", { connection, organization: ORG, parent: { namespace: "prod" } });
    expect(blocked).toMatchObject({ status: "refused", reason: expect.stringContaining("isn't enabled on this connection") });
    expect(maple.seen).toEqual([]);
    const accounts = Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ connection: Schema.String, resources: Schema.Array(Schema.Struct({ resourceType: Schema.String })) })),
    )(await query("connection:forOrganization", { organization: ORG }));
    expect(Option.getOrThrow(Arr.head(accounts)).resources).toEqual([{ resourceType: "monitor" }]);
  });
});

describe("metric batch name validation wire contract", () => {
  test("rejects a mixed batch with a digit-first metric name after a valid item with zero outbound requests", async () => {
    const sample = { timestamp: 1_700_000_000_000, value: 42, kind: "counter" };
    const refused = await run("metrics:ingestBatch", {
      connection,
      organization: ORG,
      id: "prod",
      metrics: [
        { name: "http.requests_total", samples: [sample] },
        { name: "9bad", samples: [{ ...sample, value: 7 }] },
      ],
    });
    expect(refused).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('Invalid metric name "9bad" for namespace "prod".'),
    });
    expect(maple.seen).toEqual([]);
    expect(await query("connection:forOrganization", { organization: ORG })).toMatchObject([{ connection, status: { _tag: "Connected" } }]);
  });

  test("sends one OTLP request for a valid letter-first batch preserving names, sample count, and single namespace reach", async () => {
    const narrow = connectedAs(
      await run("connection:connect", {
        organization: ORG,
        reach: ["prod"],
        blob: JSON.stringify({ deviceCode: "dev_code_direct", region: "us" }),
        requested: [...ALL_RESOURCES],
      }),
    );
    maple.seen = [];
    const batch = [
      { name: "http.server.request_duration-ms", unit: "ms", samples: [{ timestamp: 1_700_000_000_000, value: 25, kind: "histogram" }] },
      {
        name: "worker.queue_depth2",
        samples: [
          { timestamp: 1_700_000_001_000, value: 4, kind: "gauge" },
          { timestamp: 1_700_000_002_000, value: 6, kind: "gauge" },
        ],
      },
    ];
    expect(await run("metrics:ingestBatch", { connection: narrow, organization: ORG, id: "staging", metrics: batch })).toMatchObject({ status: "refused" });
    expect(maple.seen).toEqual([]);

    expect(await run("metrics:ingestBatch", { connection: narrow, organization: ORG, id: "prod", metrics: batch })).toEqual({ status: "accepted", count: 3 });
    expect(maple.sent("POST", "/v1/metrics")).toHaveLength(1);
    const body = Schema.decodeUnknownSync(
      Schema.Struct({
        resourceMetrics: Schema.Array(
          Schema.Struct({
            scopeMetrics: Schema.Array(
              Schema.Struct({
                metrics: Schema.Array(Schema.Struct({ name: Schema.String })),
              }),
            ),
          }),
        ),
      }),
    )(Option.getOrThrow(Arr.head(maple.bodies("POST", "/v1/metrics"))));
    expect(body.resourceMetrics.flatMap(({ scopeMetrics }) => scopeMetrics.flatMap(({ metrics }) => metrics.map(({ name }) => name)))).toEqual([
      "http.server.request_duration-ms",
      "worker.queue_depth2",
    ]);
  });
});
