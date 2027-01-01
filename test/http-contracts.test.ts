import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import schema from "../src/component/schema";
import { API_KEY, APP, FakeMaple, wire } from "./fake-maple";

/**
 * Real HTTP wire-contract & pagination tests for `jive-connector-maple`:
 * - Complete pagination for monitor and dashboard lists, name lookups, and monitor routing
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
  test("paginates monitors:list and dashboards:list across cursors and filters other namespaces", async () => {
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
  });

  test("refuses repeated dashboard cursors without disclosing them", async () => {
    maple.answers.set("GET /v2/dashboards", () =>
      Response.json({ object: "list", data: [dashboardFixture("d-loop", "prod")], has_more: true, next_cursor: `private-cursor-${API_KEY}` }),
    );
    const looped = await run("dashboards:list", { connection, organization: ORG, parent: { namespace: "prod" } });
    expect(looped).toEqual({ status: "refused", reason: expect.stringContaining("repeated a cursor") });
    expect(JSON.stringify(looped)).not.toContain("private-cursor");
    expect(JSON.stringify(looped)).not.toContain(API_KEY);
    expect(maple.sent("GET", "/v2/dashboards")).toHaveLength(2);
  });

  test.each([
    { name: "no cursor", fields: "{}" },
    { name: "a null cursor", fields: '{"next_cursor":null}' },
    { name: "an empty cursor", fields: '{"next_cursor":""}' },
    { name: "a blank cursor", fields: '{"next_cursor":"   "}' },
  ])("refuses more results with $name", async ({ fields }) => {
    maple.answers.set("GET /v2/dashboards", () => Response.json({ data: [dashboardFixture("d1", "prod")], has_more: true, ...wire(fields) }));
    const result = await run("dashboards:list", { connection, organization: ORG, parent: { namespace: "prod" } });
    expect(result).toEqual({ status: "refused", reason: expect.stringContaining("without a usable cursor") });
    expect(maple.seen).toHaveLength(1);
  });

  test.each([{ fields: "{}" }, { fields: '{"next_cursor":"more"}' }])("requires an explicit end signal with $fields", async ({ fields }) => {
    maple.answers.set("GET /v2/alerts/rules", () => Response.json({ data: [], ...wire(fields) }));
    const result = await run("monitors:list", { connection, organization: ORG, parent: { namespace: "prod" } });
    expect(result).toEqual({ status: "refused", reason: expect.stringContaining("whether the list was complete") });
    expect(maple.seen).toHaveLength(1);
  });

  const resources = [
    { module: "dashboards", path: "/v2/dashboards", fixture: dashboardFixture },
    { module: "monitors", path: "/v2/alerts/rules", fixture: ruleFixture },
  ];

  test.each(resources)("$module accept a final twentieth page and refuse a twenty-first", async ({ module, path, fixture }) => {
    const list = () => run(`${module}:list`, { connection, organization: ORG, parent: { namespace: "prod" } });
    for (const total of [20, 21]) {
      maple.seen = [];
      maple.answers.set(`GET ${path}`, ({ query }) => {
        const page = Number(Option.getOrElse(Option.fromUndefinedOr(query["cursor"]), () => "1"));
        return Response.json({ data: [fixture(String(page), "prod")], has_more: page < total, next_cursor: String(page + 1) });
      });
      const result = await list();
      expect(maple.sent("GET", path)).toHaveLength(20);
      if (total === 20) {
        expect(result).toMatchObject({ status: "listed", resources: Array.from({ length: 20 }, (_, i) => ({ id: `prod/${i + 1}` })) });
      } else {
        expect(result).toEqual({ status: "refused", reason: expect.stringContaining("exceeds 20 pages") });
      }
    }
  });

  test.each(resources)("$module require a complete scan to establish a match or absence", async ({ module, path, fixture }) => {
    const resolve = (name: string) => run(`${module}:resolve`, { connection, organization: ORG, name: `prod/${name}` });
    const first = { ...fixture("first", "prod"), name: "overview" };
    maple.answers.set(`GET ${path}/first`, () => Response.json(first));
    maple.answers.set(`GET ${path}`, ({ query }) => {
      const cursor = Option.getOrElse(Option.fromUndefinedOr(query["cursor"]), () => "");
      return Response.json({ data: cursor === "" ? [first] : [], has_more: true, next_cursor: cursor === "a+b/=" ? "b" : "a+b/=" });
    });
    expect(await resolve("first")).toEqual({ status: "resolved", immutableId: "first" });
    expect(maple.sent("GET", path)).toHaveLength(0);
    for (const name of ["overview", "missing"]) {
      maple.seen = [];
      expect(await resolve(name)).toEqual({ status: "refused", reason: expect.stringContaining("repeated a cursor") });
      expect(maple.sent("GET", path).map(({ query }) => query)).toEqual([{ limit: "100" }, { limit: "100", cursor: "a+b/=" }, { limit: "100", cursor: "b" }]);
    }
  });

  test.each(resources)("$module refuse a missing name when Maple still has results after page 20", async ({ module, path }) => {
    maple.answers.set(`GET ${path}`, () => Response.json({ data: [], has_more: true, next_cursor: String(maple.seen.length) }));
    const result = await run(`${module}:resolve`, { connection, organization: ORG, name: "prod/missing" });
    expect(result).toEqual({ status: "refused", reason: expect.stringContaining("exceeds 20 pages") });
    expect(maple.sent("GET", path)).toHaveLength(20);
  });

  test.each(resources)("$module refuse ambiguous names only within the requested namespace", async ({ module, path, fixture }) => {
    const resolve = () => run(`${module}:resolve`, { connection, organization: ORG, name: "prod/overview" });
    for (const namespace of ["staging", "prod"]) {
      maple.answers.set(`GET ${path}`, ({ query }) => {
        const first = Option.isNone(Option.fromUndefinedOr(query["cursor"]));
        const row = first ? fixture("first", "prod") : fixture("second", namespace);
        return Response.json({ data: [{ ...row, name: "overview" }], has_more: first, next_cursor: "second" });
      });
      if (namespace === "staging") {
        expect(await resolve()).toEqual({ status: "resolved", immutableId: "first" });
      } else {
        expect(await resolve()).toEqual({ status: "refused", reason: expect.stringContaining("multiple resources match") });
      }
    }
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
