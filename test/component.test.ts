import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Record as Rec, Schema, Struct } from "effect";
import { observability } from "jive-resource-provider-observability";
import schema from "../src/component/schema";
import { mapleIdentity } from "../src/identity";
import { API_KEY, APP, FakeMaple, SOURCE_SECRET, wire, type Json, type Poll, type Seen } from "./fake-maple";

/** The component's own functions on an in-memory Convex: the ownership and reach checks, and Maple behind them. */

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
const OWNER = "user-1";
const [METRIC, MONITOR, LOG, DASHBOARD] = [
  { provider: "observability", resourceType: "metric" },
  { provider: "observability", resourceType: "monitor" },
  { provider: "observability", resourceType: "log" },
  { provider: "observability", resourceType: "dashboard" },
] as const;
const ALL_RESOURCES = [METRIC, MONITOR, LOG, DASHBOARD];
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type Args = Record<string, unknown>;

const reader =
  <S extends Schema.ConstraintDecoder<unknown>>(shape: S) =>
  (answer: unknown): S["Type"] =>
    Schema.decodeUnknownSync(shape)(answer);
/** The first item, or a failure that says there is none. */
const first = <A>(list: ReadonlyArray<A>): A => Option.getOrThrow(Arr.head(list));
const last = <A>(list: ReadonlyArray<A>): A => Option.getOrThrow(Arr.last(list));
/** The id of the connection a sign-in answered with; throws for a refusal, naming it. */
const connectedAs = (answer: unknown): string => reader(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;
const startedAs = (answer: unknown): string => reader(Schema.Struct({ status: Schema.Literal("started"), requestId: Schema.String }))(answer).requestId;
const monitorIn = (answer: unknown) =>
  reader(Schema.Struct({ status: Schema.Literal("ready"), resource: Schema.Struct({ id: Schema.String, immutableId: Schema.String }) }))(answer).resource;
const accountsIn = reader(Schema.Array(Schema.Struct({ connection: Schema.String, status: Schema.Unknown })));
const text =
  (body: string, status = 200) =>
  () =>
    new Response(body, { status, headers: { "content-type": "application/json" } });
const answering =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

let maple = new FakeMaple();
let t: TestConvex<typeof schema>;
let connection: string;

const run = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);
const mutation = (name: string, args: Args) => t.mutation(makeFunctionReference<"mutation", Args, unknown>(name), args);
const call = (name: string, args: Args) => run(name, { connection, organization: ORG, ...args });
const connect = (requested: ReadonlyArray<Args> = ALL_RESOURCES, blob = JSON.stringify({ deviceCode: "dev_code_direct", region: "us" })) =>
  run("connection:connect", { organization: ORG, reach: ["*"], blob, requested: [...requested] });
const connectWithReach = (reach: ReadonlyArray<string>, requested: ReadonlyArray<Args> = ALL_RESOURCES) =>
  run("connection:connect", {
    organization: ORG,
    reach: [...reach],
    blob: JSON.stringify({ deviceCode: "dev_code_direct", region: "us" }),
    requested: [...requested],
  });
const status = async () => first(accountsIn(await query("connection:forOrganization", { organization: ORG }))).status;
const header = ({ headers }: Seen, name: string): string => Option.getOrThrow(Rec.get(headers, name));
/** What Maple revoked: the API key each end of a session was sent with. */
const revoked = () => maple.sent("DELETE", "/api/auth/cli/session").map((request) => header(request, "authorization"));
/** The span a request asks about, and the rest of what it says. */
const spanIn = (asked: Json) => {
  const { start_time, end_time } = reader(Schema.Struct({ start_time: Schema.String, end_time: Schema.String }))(asked);
  return { span: Date.parse(end_time) - Date.parse(start_time), rest: Struct.omit(asked, ["start_time", "end_time"]) };
};
const deletedSources = () => maple.seen.filter(({ method, path }) => method === "DELETE" && path.startsWith("/v2/sources/")).map(({ path }) => path);

const useConnection = async (requested: ReadonlyArray<Args> = ALL_RESOURCES) => {
  connection = connectedAs(await connect(requested));
  maple.seen = [];
};

beforeEach(async () => {
  await maple.stop();
  maple = new FakeMaple();
  for (const name of ENVIRONMENT) delete process.env[name];
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(11)))}`;
  process.env["MAPLE_API_URL"] = maple.address;
  process.env["MAPLE_APP_URL"] = APP;
  process.env["MAPLE_INGEST_URL"] = maple.address;
  t = convexTest(schema, modules);
});
afterAll(async () => {
  await maple.stop();
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});

describe("the connection", () => {
  test("describes the observability provider: metric, monitor, log, and dashboard with permissionCapabilities", async () => {
    const Providers = Schema.Array(
      Schema.Struct({
        provider: Schema.String,
        resourceTypes: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            module: Schema.String,
            permissions: Schema.Array(Schema.String),
            permissionCapabilities: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
            operations: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        ),
      }),
    );
    const providers = Schema.decodeUnknownSync(Providers)(await query("connection:schema", {}));
    expect(
      providers.map(({ provider, resourceTypes }) => ({
        provider,
        types: resourceTypes.map((type) => ({
          name: type.name,
          module: type.module,
          permissions: type.permissions,
          permissionCapabilities: type.permissionCapabilities,
          operations: type.operations.map(({ name }) => name),
        })),
      })),
    ).toEqual([
      {
        provider: "observability",
        types: [
          {
            name: "metric",
            module: "metrics",
            permissions: [...observability.resourceTypes.metric.permissions],
            permissionCapabilities: Option.some(observability.resourceTypes.metric.permissionCapabilities),
            operations: ["ingest", "ingestBatch", "query"],
          },
          {
            name: "monitor",
            module: "monitors",
            permissions: [...observability.resourceTypes.monitor.permissions],
            permissionCapabilities: Option.some(observability.resourceTypes.monitor.permissionCapabilities),
            operations: ["status", "mute", "unmute"],
          },
          {
            name: "log",
            module: "logs",
            permissions: [...observability.resourceTypes.log.permissions],
            permissionCapabilities: Option.some(observability.resourceTypes.log.permissionCapabilities),
            operations: ["ingest", "query"],
          },
          {
            name: "dashboard",
            module: "dashboards",
            permissions: [...observability.resourceTypes.dashboard.permissions],
            permissionCapabilities: Option.some(observability.resourceTypes.dashboard.permissionCapabilities),
            operations: [],
          },
        ],
      },
    ]);
    for (const resourceType of providers.flatMap((provider) => provider.resourceTypes)) {
      const maybeCapabilities = resourceType.permissionCapabilities;
      expect(Option.isSome(maybeCapabilities)).toBe(true);
      if (Option.isSome(maybeCapabilities)) {
        const capabilities = maybeCapabilities.value;
        expect(Object.keys(capabilities).sort()).toEqual([...resourceType.permissions].sort());
        for (const entries of Object.values(capabilities)) {
          expect(entries.length).toBeGreaterThan(0);
          expect(entries.every((entry) => entry.trim().length > 0)).toBe(true);
        }
      }
    }
  });

  test("offers the device sign-in option and flat setup metadata through connection.options", async () => {
    expect(await query("connection:options", {})).toEqual([
      {
        id: "default",
        label: mapleIdentity.signIn.label,
        description: mapleIdentity.signIn.description,
        canonicalType: mapleIdentity.signIn.canonicalType,
        signInHost: mapleIdentity.signIn.declaration.signInHost,
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    ]);
  });

  test("exposes no post-sign-in setup steps through connection.setupSteps", async () => {
    expect(await query("connection:setupSteps", {})).toEqual([]);
  });

  test("drains deprecated grants table rows in bounded batches via connection.clearGrants", async () => {
    await useConnection();
    await t.run(async ({ db }) => {
      const connId = Option.getOrThrow(Option.fromNullOr(db.normalizeId("connections", connection)));
      for (const instance of ["prod/a", "prod/b", "prod/c"]) {
        await db.insert("grants", {
          connection: connId,
          holder: "workflow:legacy",
          organization: ORG,
          resourceType: "monitor",
          instance,
          permission: "read",
          names: "resource",
        });
      }
    });
    expect(await mutation("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await mutation("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 1, done: true });
    expect(await mutation("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
  });

  test("gives no job a credential", async () => {
    await useConnection();
    const job = { repository: { id: "1", owner: "jive-sh", name: "app" }, environment: "latest", step: "deploy", ...wire('{"idToken":null}') };
    expect(await call("connection:issue", { grant: { resourceType: "metric", instance: "prod/http.requests", permission: "ingest" }, job })).toEqual({
      status: "unavailable",
      reason: "Maple credentials stay sealed on the organization server; call observability resource operations directly.",
    });
    expect(maple.seen).toEqual([]);
  });

  test("lasts 90 days, under the name of the organization at Maple", async () => {
    const start = Date.now();
    expect(await connect()).toMatchObject({ status: "connected", account: { id: "org_maple_1", name: "Acme Observability" } });
    const { expiresAt } = first(
      reader(Schema.Array(Schema.Struct({ expiresAt: Schema.Number })))(await query("connection:forOrganization", { organization: ORG })),
    );
    expect(expiresAt).toBeGreaterThanOrEqual(start + 90 * DAY);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 90 * DAY);
  });

  test.each([
    { name: "its slug without a name", organization: '{"id":"o1","name":null,"slug":"acme"}', account: "acme" },
    { name: "its slug with a blank name", organization: '{"id":"o1","name":"  ","slug":"acme"}', account: "acme" },
    { name: "its id with a blank slug", organization: '{"id":"o1","name":"","slug":" "}', account: "o1" },
    { name: "its id with neither", organization: '{"id":"o1"}', account: "o1" },
  ])("is named after $name", async ({ organization, account }) => {
    maple.answers.set("GET /v2/organization", text(organization));
    expect(await connect()).toMatchObject({ status: "connected", account: { id: "o1", name: account } });
  });

  test("makes one source for metrics and logs, which every ingest is sent with", async () => {
    await connect();
    expect(maple.bodies("POST", "/v2/sources")).toEqual([
      { name: "Jive observability", description: "Managed by jive-connector-maple", platform: "opentelemetry", allowed_signals: ["metrics", "logs"] },
    ]);
  });

  test("makes no source for monitors alone, and serves nothing else then", async () => {
    await useConnection([MONITOR]);
    expect(maple.sources).toEqual([]);
    expect(await call("metrics:ingest", { id: "prod/cpu.usage", samples: [{ timestamp: Date.now(), value: 1, kind: "gauge" }] })).toMatchObject({
      status: "refused",
    });
    expect(maple.seen).toEqual([]);
  });

  test("ends by deleting its source and revoking its API key", async () => {
    await useConnection();
    maple.answers.set("DELETE /v2/sources/src_1", answering({}, 404));
    expect(await run("connection:disconnect", { connection, organization: ORG })).toEqual({ status: "disconnected" });
    expect(maple.seen.map((request) => ({ ...Struct.pick(request, ["method", "path"]), authorization: header(request, "authorization") }))).toEqual([
      { method: "DELETE", path: "/v2/sources/src_1", authorization: `Bearer ${API_KEY}` },
      { method: "DELETE", path: "/api/auth/cli/session", authorization: `Bearer ${API_KEY}` },
    ]);
  });

  test("ends without its source being deleted, whatever Maple answers to that", async () => {
    await useConnection();
    maple.answers.set("DELETE /v2/sources/src_1", answering({}, 500));
    expect(await run("connection:disconnect", { connection, organization: ORG })).toEqual({ status: "disconnected" });
    expect(revoked()).toEqual([`Bearer ${API_KEY}`]);
  });

  test("with no source ends its API key alone", async () => {
    await useConnection([MONITOR]);
    expect(await run("connection:disconnect", { connection, organization: ORG })).toEqual({ status: "disconnected" });
    expect(maple.seen.map(({ path }) => path)).toEqual(["/api/auth/cli/session"]);
  });

  test.each([{ code: 401 }, { code: 404 }])("ends when Maple says with HTTP $code that the API key is gone", async ({ code }) => {
    await useConnection();
    maple.answers.set("DELETE /api/auth/cli/session", answering({}, code));
    expect(await run("connection:disconnect", { connection, organization: ORG })).toEqual({ status: "disconnected" });
  });

  test("doesn't end while Maple keeps its API key", async () => {
    await useConnection();
    maple.answers.set("DELETE /api/auth/cli/session", answering({}, 500));
    expect(await run("connection:disconnect", { connection, organization: ORG })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("ending the Maple CLI session: Maple answered HTTP 500"),
    });
  });
});

describe("a sign-in is refused, and what it made is undone,", () => {
  const LIMITED = "this Maple account has a namespace-limited role that cannot access Maple telemetry REST APIs";
  const LACKING = "this Maple account lacks the permissions required for the requested observability resources";
  const REFUSED = "Maple refused the sign-in";
  const UNUSABLE = "Maple couldn't be reached, or answered something its API doesn't describe";
  const NO_SOURCE = "Maple could not create the managed OTLP source for metric and log ingestion";
  const UNREADABLE_SOURCE = 'Maple created the managed OTLP source, but its response could not be read; a source named "Jive observability" may remain';
  const NO_ORGANIZATION = "Maple could not identify the organization for this sign-in";
  const session = (changes: Json) => answering({ ...new FakeMaple().session, ...changes });

  test.each([
    {
      name: "before Maple approved it",
      route: "POST /api/auth/cli/device/token",
      answer: answering({ status: "pending" }),
      reason: "Maple is waiting for the person to approve the sign-in",
    },
    { name: "when asked too often", route: "POST /api/auth/cli/device/token", answer: answering({}, 429), reason: "Maple asked for a longer polling interval" },
    {
      name: "when declined",
      route: "POST /api/auth/cli/device/token",
      answer: answering({ status: "denied" }),
      reason: "the sign-in was declined on Maple's page",
    },
    {
      name: "when its code expired",
      route: "POST /api/auth/cli/device/token",
      answer: answering({ status: "expired" }),
      reason: "the Maple sign-in code expired",
    },
    { name: "when Maple refuses the code", route: "POST /api/auth/cli/device/token", answer: answering({ error: API_KEY }, 400), reason: REFUSED },
    {
      name: "without a token",
      route: "POST /api/auth/cli/device/token",
      answer: answering({ status: "complete", token: "", orgId: "o", userId: "u" }),
      reason: UNUSABLE,
    },
    { name: "when the token's answer can't be read", route: "POST /api/auth/cli/device/token", answer: text(API_KEY), reason: UNUSABLE },
  ])("$name", async ({ route, answer, reason }) => {
    maple.answers.set(route, answer);
    expect(await connect()).toEqual({ status: "refused", reason: `connecting failed: ${reason}` });
    expect(maple.seen).toHaveLength(1);
  });

  test.each([
    { name: "when its session can't be checked", route: "GET /api/auth/session", answer: answering({}, 500), reason: REFUSED, sources: 0 },
    { name: "when its session can't be read", route: "GET /api/auth/session", answer: text("[]"), reason: UNUSABLE, sources: 0 },
    { name: "for a role limited to namespaces", route: "GET /api/auth/session", answer: session({ namespaces: ["staging"] }), reason: LIMITED, sources: 0 },
    { name: "for a role limited to no namespace", route: "GET /api/auth/session", answer: session({ namespaces: [] }), reason: LIMITED, sources: 0 },
    {
      name: "for a role that can't read",
      route: "GET /api/auth/session",
      answer: session({ permissions: ["sources:manage", "alerts:manage", "dashboards:edit"] }),
      reason: LACKING,
      sources: 0,
    },
    {
      name: "for a role that can't manage sources",
      route: "GET /api/auth/session",
      answer: session({ permissions: ["telemetry:read", "alerts:manage", "dashboards:edit"] }),
      reason: LACKING,
      sources: 0,
    },
    {
      name: "for a role that can't manage alerts",
      route: "GET /api/auth/session",
      answer: session({ permissions: ["telemetry:read", "sources:manage", "dashboards:edit"] }),
      reason: LACKING,
      sources: 0,
    },
    {
      name: "for a role that can't edit dashboards",
      route: "GET /api/auth/session",
      answer: session({ permissions: ["telemetry:read", "sources:manage", "alerts:manage"] }),
      reason: LACKING,
      sources: 0,
    },
    { name: "when Maple makes no source", route: "POST /v2/sources", answer: answering({ id: "src_1", secret: "s" }, 403), reason: NO_SOURCE, sources: 0 },
    { name: "when the source has no secret", route: "POST /v2/sources", answer: answering({ id: "src_1", secret: "" }), reason: NO_SOURCE, sources: 1 },
    { name: "when the source omits its secret", route: "POST /v2/sources", answer: answering({ id: "src_1" }), reason: NO_SOURCE, sources: 1 },
    { name: "when the source has no id", route: "POST /v2/sources", answer: answering({ id: "", secret: "s" }), reason: UNREADABLE_SOURCE, sources: 0 },
    { name: "when the source answer can't be read", route: "POST /v2/sources", answer: text("not json"), reason: UNREADABLE_SOURCE, sources: 0 },
    {
      name: "when the organization can't be asked for",
      route: "GET /v2/organization",
      answer: answering({ id: "o1" }, 500),
      reason: NO_ORGANIZATION,
      sources: 1,
    },
    { name: "when the organization has no id", route: "GET /v2/organization", answer: answering({ id: "" }), reason: NO_ORGANIZATION, sources: 1 },
  ])("$name", async ({ route, answer, reason, sources }) => {
    maple.answers.set(route, answer);
    expect(await connect()).toEqual({ status: "refused", reason: `connecting failed: ${reason}` });
    const expectedSources = ["/v2/sources/src_1"].slice(0, sources);
    expect(deletedSources()).toEqual(expectedSources);
    expect(maple.seen.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual([...expectedSources, "/api/auth/cli/session"]);
    expect(revoked()).toEqual([`Bearer ${API_KEY}`]);
  });

  test("and its API key revoked even when its source can't be deleted", async () => {
    maple.answers.set("GET /v2/organization", answering({}, 500));
    maple.answers.set("DELETE /v2/sources/src_1", answering({}, 500));
    expect(await connect()).toMatchObject({ status: "refused" });
    expect(revoked()).toEqual([`Bearer ${API_KEY}`]);
  });

  test.each([
    { name: "text that isn't JSON", blob: "dev_code" },
    { name: "no device code", blob: '{"region":"us"}' },
    { name: "an empty device code", blob: '{"deviceCode":"","region":"us"}' },
    { name: "a region Maple hasn't", blob: '{"deviceCode":"dev_code","region":"mars"}' },
    { name: "a region of null", blob: '{"deviceCode":"dev_code","region":null}' },
  ])("for $name", async ({ blob }) => {
    expect(await connect(ALL_RESOURCES, blob)).toEqual({ status: "refused", reason: "connecting failed: what was brought is not a Maple device sign-in" });
    expect(maple.seen).toEqual([]);
  });

  test("for a role that covers less than was asked, not for one that covers it", async () => {
    maple.session = { ...maple.session, permissions: ["telemetry:read", "alerts:manage"], ...wire('{"namespaces":null,"scopes":null}') };
    expect(await connect([MONITOR, LOG])).toMatchObject({ status: "refused" });
    expect(await connect([MONITOR])).toMatchObject({ status: "connected" });
  });
});

describe("the device sign-in", () => {
  const start = (changes: Args = {}) => run("deviceSignIn:start", { owner: OWNER, organization: ORG, requested: ALL_RESOURCES, ...changes });
  /** Polls once, as if the time to wait had passed. */
  const poll = async (requestId: string, uses: ReadonlyArray<Args> = [{ organization: ORG, reach: ["*"] }]) => {
    await t.run(async ({ db }) => {
      for (const row of await db.query("deviceSignIns").withIndex("by_creation_time").take(256))
        if (row.state.status === "waiting") await db.patch(row._id, { state: { ...row.state, pollAt: 0 } });
    });
    return await run("deviceSignIn:poll", { owner: OWNER, organization: ORG, requestId, uses: [...uses] });
  };

  test("waits for the person, more slowly once Maple asks for it, and connects once approved", async () => {
    maple.polls = [{ kind: "pending" }, { kind: "slowDown" }, { kind: "complete", token: API_KEY }];
    const started = await start();
    expect(started).toMatchObject({
      status: "started",
      userCode: "MAPLE-4242",
      verificationUrl: `${APP}/cli/device`,
      verificationUrlComplete: `${APP}/cli/device?code=MAPLE-4242`,
    });
    expect(maple.bodies("POST", "/api/auth/cli/device")).toEqual([{ deviceName: "Jive" }]);
    const requestId = startedAs(started);
    expect(await poll(requestId)).toEqual({ status: "pending", pollAfterMs: 2000 });
    expect(await poll(requestId)).toEqual({ status: "pending", pollAfterMs: 7000 });
    expect(await poll(requestId)).toEqual({ status: "connected", account: "Acme Observability", connectionId: expect.any(String) });
    expect(maple.bodies("POST", "/api/auth/cli/device/token")).toEqual(Array.from({ length: 3 }, () => ({ deviceCode: "dev_code_abc123" })));
  });

  const endings: ReadonlyArray<{ readonly name: string; readonly polled: Poll; readonly ending: Json }> = [
    { name: "declined", polled: { kind: "denied" }, ending: { status: "denied", reason: "the sign-in was declined on Maple's page" } },
    { name: "expired", polled: { kind: "expired" }, ending: { status: "expired" } },
  ];
  test.each(endings)("says when it was $name", async ({ polled, ending }) => {
    maple.polls = [polled];
    expect(await poll(startedAs(await start()))).toEqual(ending);
  });

  test("says why Maple's account can't be connected", async () => {
    maple.session = { ...maple.session, permissions: [] };
    expect(await poll(startedAs(await start()))).toMatchObject({ status: "refused", reason: expect.stringContaining("lacks the permissions") });
  });

  test("says when the API key of the sign-in it replaces is still valid", async () => {
    await useConnection();
    maple.polls = [{ kind: "complete", token: "maple_ak_second" }];
    maple.answers.set("DELETE /api/auth/cli/session", answering({}, 500));
    expect(await poll(startedAs(await start()))).toMatchObject({ status: "connected", previousNotEnded: expect.stringContaining("HTTP 500") });
  });

  test.each([
    {
      name: "another organization too",
      uses: [
        { organization: ORG, reach: ["*"] },
        { organization: "other", reach: ["*"] },
      ],
    },
    { name: "some namespaces alone", uses: [{ organization: ORG, reach: ["prod"] }] },
    { name: "all namespaces and one more", uses: [{ organization: ORG, reach: ["*", "prod"] }] },
    { name: "no namespace", uses: [{ organization: ORG, reach: [] }] },
  ])("doesn't connect for $name", async ({ uses }) => {
    expect(await poll(startedAs(await start()), uses)).toEqual({
      status: "refused",
      reason: "A Maple sign-in serves only the organization that started it, with all namespaces",
    });
    expect(maple.sent("POST", "/api/auth/cli/device/token")).toEqual([]);
  });

  test("opens only Maple's own pages, in the US or the EU", async () => {
    maple.verificationOrigin = "https://app.eu.maple.dev";
    expect(await start({ owner: "eu", inputs: { region: "eu" } })).toMatchObject({ status: "started", verificationUrl: "https://app.eu.maple.dev/cli/device" });
    maple.verificationOrigin = "https://evil.example.com";
    expect(await start()).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
  });

  test("shows the page alone when Maple sends no page with the code in it", async () => {
    const grant = { deviceCode: "dev", userCode: "MAPLE-1", verificationUri: `${APP}/cli/device`, expiresIn: 600 };
    maple.answers.set("POST /api/auth/cli/device", answering({ ...grant, ...wire('{"verificationUriComplete":null}') }));
    const started = await start();
    expect(started).toMatchObject({ status: "started", verificationUrl: `${APP}/cli/device` });
    expect(started).not.toHaveProperty("verificationUrlComplete");
  });

  test("refuses a region Maple hasn't, asked for or set", async () => {
    expect(await start({ inputs: { region: "mars" } })).toEqual({ status: "refused", reason: 'Unsupported Maple region "mars". Use "us" or "eu".' });
    process.env["MAPLE_REGION"] = "ap-south";
    expect(await start()).toEqual({ status: "refused", reason: 'Unsupported Maple region "ap-south". Use "us" or "eu".' });
    expect(maple.seen).toEqual([]);
    expect(await start({ inputs: { region: " EU " } })).toMatchObject({ status: "started" });
  });

  test.each([
    { inputs: {}, app: "https://app.maple.dev" },
    { inputs: { region: "eu" }, app: "https://app.eu.maple.dev" },
  ])("connects to the region it started in, whose pages are on $app", async ({ inputs, app }) => {
    delete process.env["MAPLE_APP_URL"];
    const connected = await poll(startedAs(await start({ inputs })));
    connection = reader(Schema.Struct({ connectionId: Schema.String }))(connected).connectionId;
    const spec = { namespace: "prod", name: "m", message: "", threshold: 1, operator: "gt", windowSeconds: 60, query: { kind: "raw", expression: "SELECT 1" } };
    expect(await call("monitors:create", { spec })).toMatchObject({ status: "ready", resource: { url: `${app}/alerts/rules/alrt_2` } });
  });

  test("starts for nothing but Maple's own resource types", async () => {
    expect(await start({ requested: [{ provider: "git-host", resourceType: "repository" }] })).toMatchObject({ status: "refused" });
    expect(maple.seen).toEqual([]);
  });

  test("doesn't start when Maple refuses to", async () => {
    maple.answers.set("POST /api/auth/cli/device", answering({}, 500));
    expect(await start()).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
  });
});

describe("a call to Maple", () => {
  beforeEach(() => useConnection());
  const list = () => call("metrics:list", { parent: { namespace: "prod" } });
  const ingest = () => call("metrics:ingest", { id: "prod/cpu.usage", samples: [{ timestamp: 1_700_000_000_000, value: 0.5, kind: "gauge" }] });

  test("is sent with the API key, and an ingest with the source's own secret", async () => {
    await list();
    await ingest();
    expect(
      maple.seen.map((request) => ({
        authorization: header(request, "authorization"),
        accept: header(request, "accept"),
        agent: header(request, "user-agent"),
      })),
    ).toEqual([
      { authorization: `Bearer ${API_KEY}`, accept: "application/json", agent: "jive-connector-maple" },
      { authorization: `Bearer ${SOURCE_SECRET}`, accept: "application/json", agent: "jive-connector-maple" },
    ]);
  });

  test("expires the sign-in once Maple refuses the API key, until the person signs in again", async () => {
    expect(await status()).toEqual({ _tag: "Connected" });
    maple.maybeEveryCall = Option.some(answering({ error: { type: "authentication_error", code: "invalid_credentials" } }, 401));
    expect(await list()).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
    maple.maybeEveryCall = Option.none();
    expect(connectedAs(await connect())).toBe(connection);
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    {
      name: "a missing scope",
      answer: answering({ error: { type: "permission_error", code: "insufficient_scope" } }, 403),
      said: "listing Maple metrics: Maple answered HTTP 403",
    },
    {
      name: "a rate limit",
      answer: () => Response.json({}, { status: 429, headers: { "retry-after": "5" } }),
      said: "listing Maple metrics: Maple answered HTTP 429 (retry after 5s)",
    },
    { name: "a rate limit that names no time", answer: answering({}, 429), said: "listing Maple metrics: Maple answered HTTP 429" },
    {
      name: "an outage",
      answer: () => Response.json({}, { status: 503, headers: { "retry-after": "5" } }),
      said: "listing Maple metrics: Maple answered HTTP 503",
    },
    {
      name: "a redirect, which isn't followed",
      answer: () => Response.redirect(`${maple.address}/elsewhere`),
      said: "listing Maple metrics: Maple answered HTTP 302",
    },
    {
      name: "an answer that can't be read",
      answer: answering({ data: "none" }),
      said: "listing Maple metrics: Maple answered something its API doesn't describe (HTTP 200)",
    },
  ])("leaves the account connected after $name", async ({ answer, said }) => {
    maple.maybeEveryCall = Option.some(answer);
    expect(await list()).toEqual({ status: "refused", reason: expect.stringMatching(new RegExp(`${said.replaceAll(/[()]/g, "\\$&")}$`)) });
    expect(await status()).toEqual({ _tag: "Connected" });
    expect(maple.seen).toHaveLength(1);
  });

  test("leaves the account connected when ingest refuses the source's own secret", async () => {
    maple.answers.set("POST /v1/metrics", answering({}, 401));
    expect(await ingest()).toMatchObject({ status: "refused", reason: expect.stringContaining("HTTP 401") });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test("never answers with the API key or the source's secret", async () => {
    for (const secret of [API_KEY, SOURCE_SECRET]) {
      maple.answers.set("POST /v1/metrics", answering({ partialSuccess: { rejectedDataPoints: 1, errorMessage: `rejected with ${secret}` } }));
      const answer = await ingest();
      expect(answer).toMatchObject({ status: "refused" });
      expect(JSON.stringify(answer)).not.toContain(secret);
    }
  });

  test("goes nowhere but to HTTPS or 127.0.0.1", async () => {
    for (const address of [maple.address.replace("127.0.0.1", "localhost"), "ftp://127.0.0.1", "maple"]) {
      process.env["MAPLE_API_URL"] = address;
      process.env["MAPLE_INGEST_URL"] = address;
      expect(await list()).toMatchObject({ status: "refused", reason: expect.stringContaining("Maple's address isn't HTTPS, so nothing was sent") });
      expect(await ingest()).toMatchObject({ status: "refused", reason: expect.stringContaining("Maple's address isn't HTTPS, so nothing was sent") });
    }
    expect(maple.seen).toEqual([]);
  });

  test("says that Maple can't be reached, and which call that was", async () => {
    process.env["MAPLE_API_URL"] = "http://127.0.0.1:9";
    expect(await list()).toMatchObject({ status: "refused", reason: expect.stringContaining("Maple didn't answer GET /v2/metrics") });
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test("goes to the address without its trailing slashes", async () => {
    process.env["MAPLE_API_URL"] = `${maple.address}//`;
    process.env["MAPLE_APP_URL"] = `${APP}//`;
    expect(
      await call("monitors:create", {
        spec: { namespace: "prod", name: "m", message: "", threshold: 1, operator: "gt", windowSeconds: 60, query: { kind: "raw", expression: "SELECT 1" } },
      }),
    ).toMatchObject({ status: "ready", resource: { url: `${APP}/alerts/rules/alrt_2` } });
  });
});

/** The next page's cursor, on a page that says whether there is one. */
const pages =
  (listOf: (cursor: string) => Json) =>
  ({ query: asked }: { readonly query: Readonly<Record<string, string>> }) =>
    Response.json(listOf(Option.getOrElse(Option.fromUndefinedOr(asked["cursor"]), () => "first")));

describe("metrics", () => {
  beforeEach(() => useConnection());
  const from = Date.parse("2026-07-15T12:00:00.000Z");
  const to = from + HOUR;
  const ask = (changes: Args = {}) => call("metrics:query", { id: "prod/http.requests", from, to, aggregation: "sum", ...changes });
  const list = () => call("metrics:list", { parent: { namespace: "prod" } });
  const CATALOG = [
    { name: "http.requests", type: "sum", service_name: "prod", unit: "1" },
    { name: "http.requests.slow", type: "histogram", service_name: "prod", unit: "ms" },
    { name: "http.sizes", type: "exponential_histogram", service_name: "prod", unit: "" },
    { name: "cpu", type: "gauge", service_name: "prod", unit: "" },
    { name: "odd", type: "summary", service_name: "prod", unit: "" },
    { name: "elsewhere", type: "gauge", service_name: "staging", unit: "" },
  ];
  const resource = (name: string, kind: string, unit: string) => ({ id: `prod/${name}`, namespace: "prod", name, kind, ...wire(`{"unit":${unit}}`) });

  test("are listed by namespace, with their kind and unit", async () => {
    maple.metrics = CATALOG;
    expect(await list()).toEqual({
      status: "listed",
      resources: [
        resource("http.requests", "counter", '"1"'),
        resource("http.requests.slow", "histogram", '"ms"'),
        resource("http.sizes", "histogram", "null"),
        resource("cpu", "gauge", "null"),
        resource("odd", "gauge", "null"),
      ],
    });
    expect(spanIn(first(maple.seen).query)).toEqual({ span: 30 * DAY, rest: { service_name: "prod", limit: "100" } });
  });

  test("are listed over every page, each once", async () => {
    const entry = (name: string) => ({ name, type: "gauge" });
    maple.answers.set(
      "GET /v2/metrics",
      pages((cursor) =>
        cursor === "first"
          ? { data: [{ ...entry("c"), service_name: "staging", type: "sum" }, entry("a"), entry("b")], has_more: true, next_cursor: "second" }
          : { data: [{ ...entry("b"), type: "sum" }, entry("c")], has_more: false, next_cursor: "third" },
      ),
    );
    expect(await list()).toEqual({
      status: "listed",
      resources: [resource("a", "gauge", "null"), resource("b", "gauge", "null"), resource("c", "gauge", "null")],
    });
    expect(maple.seen.map(({ query: asked }) => Option.fromUndefinedOr(asked["cursor"]))).toEqual([Option.none(), Option.some("second")]);
  });

  test.each([
    { name: "no cursor", next: "{}", reads: 1 },
    { name: "a cursor of null", next: '{"next_cursor":null}', reads: 1 },
    { name: "an empty cursor", next: '{"next_cursor":""}', reads: 1 },
    { name: "a blank cursor", next: '{"next_cursor":"   "}', reads: 1 },
    { name: "a repeated cursor", next: '{"next_cursor":"more"}', reads: 2 },
  ])("refuse partial lists when Maple indicates more results with $name", async ({ next, reads }) => {
    maple.answers.set("GET /v2/metrics", answering({ data: [{ name: "cpu", type: "gauge" }], has_more: true, ...wire(next) }));
    expect(await list()).toMatchObject({ status: "refused" });
    expect(maple.seen).toHaveLength(reads);
  });

  const get = () => call("metrics:get", { id: "prod/http.requests" });

  test("keep the same catalog window and service through a final twentieth page and refuse a partial list", async () => {
    for (const total of [20, 21]) {
      maple.seen = [];
      maple.answers.set(
        "GET /v2/metrics",
        pages((cursor) => {
          const page = cursor === "first" ? 1 : Number(cursor);
          const data = page === 20 ? [{ name: "cpu", type: "gauge", service_name: "prod" }] : [];
          return { data, has_more: page < total, next_cursor: String(page + 1) };
        }),
      );
      const result = await list();
      const initial = first(maple.seen).query;
      expect(spanIn(initial)).toEqual({ span: 30 * DAY, rest: { service_name: "prod", limit: "100" } });
      expect(maple.seen).toHaveLength(20);
      expect(last(maple.seen).query).toEqual({ ...initial, cursor: "20" });
      if (total === 20) {
        expect(result).toEqual({ status: "listed", resources: [resource("cpu", "gauge", "null")] });
      } else {
        expect(result).toEqual({ status: "refused", reason: expect.stringContaining("exceeds 20 pages") });
      }
    }
  });

  test("find an exact name on a later page and use its histogram type for both query paths", async () => {
    const next = "a+b/=";
    const match = { name: "http.requests", type: "histogram", service_name: "prod", unit: "ms" };
    const other = [
      { ...match, name: "http.requests.slow" },
      { ...match, service_name: "staging", type: "gauge" },
    ];
    maple.answers.set(
      "GET /v2/metrics",
      pages((cursor) => {
        if (cursor === "first") return { data: other, has_more: true, next_cursor: next };
        return { data: [match], has_more: true, next_cursor: "unused" };
      }),
    );
    expect(await get()).toEqual({ status: "found", resource: resource("http.requests", "histogram", '"ms"') });
    const initial = first(maple.seen).query;
    expect(spanIn(initial)).toEqual({ span: 30 * DAY, rest: { service_name: "prod", search: "http.requests", limit: "100" } });
    expect(maple.seen.map(({ query: asked }) => asked)).toEqual([initial, { ...initial, cursor: next }]);

    maple.seen = [];
    expect(await ask()).toEqual({ status: "queried", series: [] });
    expect(await ask({ filter: { job: "build" }, stepSeconds: 60 })).toEqual({ status: "queried", series: [] });
    const search = {
      start_time: new Date(from).toISOString(),
      end_time: new Date(to).toISOString(),
      service_name: "prod",
      search: "http.requests",
      limit: "100",
    };
    const second = { ...search, cursor: next };
    expect(maple.sent("GET", "/v2/metrics").map(({ query: asked }) => asked)).toEqual([search, second, search, second]);
    expect(maple.bodies("POST", "/v2/metrics/timeseries")).toMatchObject([{ filters: { metric_type: "histogram" } }]);
    expect(maple.bodies("POST", "/v2/metrics/prometheus/api/v1/query_range")).toMatchObject([
      { query: 'sum(sum_over_time(http_requests_sum{service_name="prod", job="build"}[60s]))' },
    ]);
  });

  test("report absence and use the gauge fallback only after the final search page", async () => {
    maple.answers.set(
      "GET /v2/metrics",
      pages((cursor) => ({ data: [{ name: "http.requests.slow", type: "histogram" }], has_more: cursor === "first", next_cursor: "last" })),
    );
    expect(await get()).toEqual({ status: "missing" });
    expect(await ask()).toEqual({ status: "queried", series: [] });
    expect(await ask({ filter: { job: "build" }, stepSeconds: 60 })).toEqual({ status: "queried", series: [] });
    expect(maple.sent("GET", "/v2/metrics")).toHaveLength(6);
    expect(maple.bodies("POST", "/v2/metrics/timeseries")).toMatchObject([{ filters: { metric_type: "gauge" } }]);
    expect(maple.bodies("POST", "/v2/metrics/prometheus/api/v1/query_range")).toMatchObject([
      { query: 'sum(sum_over_time(http_requests{service_name="prod", job="build"}[60s]))' },
    ]);
  });

  test.each([
    { name: "an omitted end signal", answer: answering({ data: [] }), reads: 1 },
    { name: "no continuation", answer: answering({ data: [], has_more: true }), reads: 1 },
    { name: "a missing catalog endpoint", answer: answering({}, 404), reads: 1 },
    { name: "a cycle", answer: pages((cursor) => ({ data: [], has_more: true, next_cursor: cursor === "a" ? "b" : "a" })), reads: 3 },
    { name: "a page beyond the limit", answer: () => Response.json({ data: [], has_more: true, next_cursor: String(maple.seen.length) }), reads: 20 },
  ])("refuse lookup and issue no downstream queries after $name", async ({ answer, reads }) => {
    maple.answers.set("GET /v2/metrics", answer);
    for (const invoke of [get, () => ask(), () => ask({ filter: { job: "build" } })]) {
      maple.seen = [];
      expect(await invoke()).toMatchObject({ status: "refused" });
      expect(maple.seen).toHaveLength(reads);
      expect(maple.sent("GET", "/v2/metrics")).toHaveLength(reads);
    }
  });

  test("are found by their whole name", async () => {
    maple.metrics = CATALOG;
    expect(await call("metrics:get", { id: "prod/http.requests" })).toEqual({ status: "found", resource: resource("http.requests", "counter", '"1"') });
    expect(first(maple.seen).query).toMatchObject({ service_name: "prod", search: "http.requests", limit: "100" });
    expect(await call("metrics:get", { id: "prod/http" })).toEqual({ status: "missing" });
    maple.answers.set("GET /v2/metrics", answering({}, 500));
    expect(await call("metrics:get", { id: "prod/http" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('looking up Maple metric "http": Maple answered HTTP 500'),
    });
  });

  test("are made by ingest alone", async () => {
    const reason = "Metrics are created implicitly on ingest and cannot be created, updated, or deleted directly.";
    for (const [name, args] of Object.entries({ update: { id: "prod/m", changes: {} }, remove: { id: "prod/m" } })) {
      expect(await call(`metrics:${name}`, args)).toEqual({ status: "refused", reason });
    }
    expect(await call("metrics:create", { spec: {} })).toMatchObject({ status: "refused" });
    expect(maple.seen).toEqual([]);
  });

  test("take samples, one metric or many", async () => {
    expect(
      await call("metrics:ingest", {
        id: "prod/http.requests",
        samples: [{ timestamp: 1_700_000_000_000, value: 5, kind: "counter", attributes: { env: "prod" } }],
      }),
    ).toEqual({ status: "accepted", count: 1 });
    expect(
      await call("metrics:ingestBatch", {
        id: "prod",
        metrics: [
          { name: "a", samples: [{ timestamp: 1_700_000_000_000, value: 1, kind: "gauge" }] },
          { name: "none", samples: [] },
          {
            name: "b",
            unit: "ms",
            samples: [
              { timestamp: 1_700_000_001_000, value: 2, kind: "histogram" },
              { timestamp: 1_700_000_002_000, value: 3, kind: "histogram" },
            ],
          },
        ],
      }),
    ).toEqual({ status: "accepted", count: 3 });
    const sentMetrics = maple.bodies("POST", "/v1/metrics").map((body) => JSON.stringify(body));
    expect(first(sentMetrics)).toContain(
      '"metrics":[{"name":"http.requests","sum":{"aggregationTemporality":1,"isMonotonic":true,"dataPoints":[{"timeUnixNano":"1700000000000000000","asDouble":5,"attributes":[{"key":"env","value":{"stringValue":"prod"}}]}]}}]',
    );
    expect(last(sentMetrics)).toContain('"metrics":[{"name":"a","gauge":');
    expect(last(sentMetrics)).toContain('{"name":"b","unit":"ms","histogram":');
    expect(last(sentMetrics)).toContain('"explicitBounds":[5,10,25,50,75,100,250,500,750,1000,2500,5000,7500,10000,30000,60000,120000,300000,600000,1800000]');
    expect(last(sentMetrics)).not.toContain('"none"');
  });

  test("take nothing for a namespace outside the connection's reach", async () => {
    connection = connectedAs(await connectWithReach(["prod"]));
    maple.seen = [];
    expect(await call("metrics:ingestBatch", { id: "staging", metrics: [{ name: "a", samples: [{ timestamp: 1, value: 1, kind: "gauge" }] }] })).toMatchObject({
      status: "refused",
    });
    expect(maple.seen).toEqual([]);
  });

  test("resolve to their canonical namespace/name id within reach", async () => {
    connection = connectedAs(await connectWithReach(["prod"]));
    maple.seen = [];
    expect(await call("metrics:resolve", { name: "prod/http.requests" })).toEqual({ status: "resolved", immutableId: "prod/http.requests" });
    expect(await call("metrics:resolve", { name: "staging/http.requests" })).toMatchObject({ status: "refused" });
    expect(maple.seen).toEqual([]);
  });

  test("send nothing when there are no samples", async () => {
    expect(await call("metrics:ingest", { id: "prod/a", samples: [] })).toEqual({ status: "accepted", count: 0 });
    expect(await call("metrics:ingestBatch", { id: "prod", metrics: [{ name: "a", samples: [] }] })).toEqual({ status: "accepted", count: 0 });
    expect(maple.seen).toEqual([]);
  });

  test("say when Maple refuses samples, all or some", async () => {
    const samples = [{ timestamp: 1, value: 1, kind: "gauge" }];
    const both = async () => [
      await call("metrics:ingest", { id: "prod/a", samples }),
      await call("metrics:ingestBatch", { id: "prod", metrics: [{ name: "a", samples }] }),
    ];
    maple.answers.set("POST /v1/metrics", answering({}, 500));
    expect(await both()).toEqual([
      { status: "refused", reason: expect.stringContaining('ingesting Maple metric "a": Maple answered HTTP 500') },
      { status: "refused", reason: expect.stringContaining("ingesting Maple metric batch: Maple answered HTTP 500") },
    ]);
    maple.answers.set("POST /v1/metrics", answering({ partialSuccess: { rejectedDataPoints: "1", errorMessage: "too old" } }));
    for (const answer of await both())
      expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("Maple rejected 1 metric data point(s): too old") });
  });

  test("are queried as a time series, by one attribute at most", async () => {
    maple.metrics = CATALOG;
    maple.answers.set(
      "POST /v2/metrics/timeseries",
      text(
        JSON.stringify({
          series: [
            {
              group: "/checkout",
              points: [
                { timestamp: "2026-07-15T12:00:00.000Z", value: 15 },
                { timestamp: "never", value: 1 },
              ],
            },
            { ...wire('{"group":null}'), points: [] },
          ],
        }),
      ),
    );
    expect(await ask({ stepSeconds: 59.6, groupBy: ["http.route"], filter: {} })).toEqual({
      status: "queried",
      series: [
        { attributes: { "http.route": "/checkout" }, points: [{ timestamp: from, value: 15 }] },
        { attributes: {}, points: [] },
      ],
    });
    expect(await ask({ stepSeconds: 0.9, groupBy: [] })).toMatchObject({ series: [{ attributes: { group: "/checkout" } }, { attributes: {} }] });
    const common = {
      start_time: new Date(from).toISOString(),
      end_time: new Date(to).toISOString(),
      aggregation: "sum",
      filters: { metric_name: "http.requests", metric_type: "sum", service_name: "prod" },
    };
    expect(maple.bodies("POST", "/v2/metrics/timeseries")).toEqual([
      { ...common, bucket_seconds: 60, group_by: "attribute", group_by_attribute_key: "http.route" },
      common,
    ]);
  });

  test.each([
    { name: "one it doesn't list", catalog: [], type: "gauge" },
    { name: "one of a type Jive doesn't know", catalog: [{ name: "http.requests", type: "summary", service_name: "prod", unit: "" }], type: "gauge" },
    { name: "a histogram", catalog: [{ name: "http.requests", type: "histogram", service_name: "prod", unit: "" }], type: "histogram" },
    {
      name: "an exponential histogram",
      catalog: [{ name: "http.requests", type: "exponential_histogram", service_name: "prod", unit: "" }],
      type: "exponential_histogram",
    },
  ])("are queried as the type Maple's catalog says: $type for $name", async ({ catalog, type }) => {
    maple.metrics = catalog;
    expect(await ask()).toEqual({ status: "queried", series: [] });
    expect(maple.bodies("POST", "/v2/metrics/timeseries")).toMatchObject([{ filters: { metric_type: type } }]);
  });

  test("are queried through PromQL with a filter or several attributes", async () => {
    maple.metrics = CATALOG;
    maple.answers.set(
      "POST /v2/metrics/prometheus/api/v1/query_range",
      answering({
        status: "success",
        data: {
          resultType: "matrix",
          result: [
            {
              metric: { http_method: "POST" },
              values: [
                [1752580800, "42.5"],
                [1752580860, "NaN"],
              ],
            },
          ],
        },
      }),
    );
    const series = [{ attributes: { http_method: "POST" }, points: [{ timestamp: 1752580800000, value: 42.5 }] }];
    expect(await ask({ stepSeconds: 60.4, filter: { "http.route": '/pay"x' } })).toEqual({ status: "queried", series });
    expect(await ask({ groupBy: ["http.method", "status.code"] })).toEqual({ status: "queried", series });
    expect(await ask({ to: from + 1000, filter: { a: "b" } })).toMatchObject({ status: "queried" });
    expect(maple.bodies("POST", "/v2/metrics/prometheus/api/v1/query_range")).toEqual([
      {
        query: 'sum(sum_over_time(http_requests{service_name="prod", http_route="/pay\\"x"}[60s]))',
        start: String(from / 1000),
        end: String(to / 1000),
        step: "60",
      },
      {
        query: 'sum by (http_method, status_code)(sum_over_time(http_requests{service_name="prod"}[60s]))',
        start: String(from / 1000),
        end: String(to / 1000),
        step: "60",
      },
      {
        query: 'sum(sum_over_time(http_requests{service_name="prod", a="b"}[15s]))',
        start: String(from / 1000),
        end: String(from / 1000 + 1),
        step: "15",
      },
    ]);
    expect(maple.sent("POST", "/v2/metrics/timeseries")).toEqual([]);
  });

  test("query histogram metrics through PromQL using _sum, _count, _bucket and service_name scoping", async () => {
    maple.metrics = CATALOG;
    maple.answers.set(
      "POST /v2/metrics/prometheus/api/v1/query_range",
      answering({
        status: "success",
        data: {
          resultType: "matrix",
          result: [{ metric: { repository: "jive", job: "build" }, values: [[1752580800, "12.5"]] }],
        },
      }),
    );
    const histogramAsk = (changes: Args) =>
      ask({ id: "prod/http.requests.slow", filter: { job: "build" }, groupBy: ["repository", "job"], stepSeconds: 1440, ...changes });
    expect(await histogramAsk({ aggregation: "avg" })).toEqual({
      status: "queried",
      series: [{ attributes: { repository: "jive", job: "build" }, points: [{ timestamp: 1752580800000, value: 12.5 }] }],
    });
    expect(await histogramAsk({ aggregation: "sum" })).toMatchObject({ status: "queried" });
    expect(await histogramAsk({ aggregation: "count" })).toMatchObject({ status: "queried" });
    expect(await histogramAsk({ aggregation: "p95" })).toMatchObject({ status: "queried" });
    expect(maple.bodies("POST", "/v2/metrics/prometheus/api/v1/query_range")).toEqual([
      {
        query:
          'sum by (repository, job)(sum_over_time(http_requests_slow_sum{service_name="prod", job="build"}[1440s])) / sum by (repository, job)(sum_over_time(http_requests_slow_count{service_name="prod", job="build"}[1440s]))',
        start: String(from / 1000),
        end: String(to / 1000),
        step: "1440",
      },
      {
        query: 'sum by (repository, job)(sum_over_time(http_requests_slow_sum{service_name="prod", job="build"}[1440s]))',
        start: String(from / 1000),
        end: String(to / 1000),
        step: "1440",
      },
      {
        query: 'sum by (repository, job)(sum_over_time(http_requests_slow_count{service_name="prod", job="build"}[1440s]))',
        start: String(from / 1000),
        end: String(to / 1000),
        step: "1440",
      },
      {
        query: 'histogram_quantile(0.95, sum by (repository, job, le) (rate(http_requests_slow_bucket{service_name="prod", job="build"}[1440s])))',
        start: String(from / 1000),
        end: String(to / 1000),
        step: "1440",
      },
    ]);
  });

  test("are not queried by a label PromQL can't hold, a reserved service_name filter, or min/max on histograms", async () => {
    maple.metrics = CATALOG;
    expect(await ask({ filter: { 'env"} or 1==1 #': "x" } })).toMatchObject({ status: "refused", reason: expect.stringContaining("Invalid metric label key") });
    expect(await ask({ filter: { service_name: "staging" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('Filter key "service_name" is reserved for namespace scoping.'),
    });
    expect(await ask({ filter: { "service.name": "staging" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('Filter key "service.name" is reserved for namespace scoping.'),
    });
    expect(await ask({ id: "prod/http.requests.slow", aggregation: "min", filter: { job: "build" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('Aggregation "min" is not supported for histogram metric "http.requests.slow"'),
    });
    expect(await ask({ id: "prod/http.sizes", aggregation: "max", groupBy: ["repository", "job"] })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('Aggregation "max" is not supported for histogram metric "http.sizes"'),
    });
    expect(maple.sent("POST", "/v2/metrics/prometheus/api/v1/query_range")).toEqual([]);
  });

  test.each([
    {
      name: "PromQL's error",
      answer: answering({ status: "error", errorType: "bad_data", error: "too many" }),
      filter: { a: "b" },
      said: "Maple PromQL query failed: too many",
    },
    {
      name: "PromQL's error by its type",
      answer: answering({ status: "error", errorType: "bad_data" }),
      filter: { a: "b" },
      said: "Maple PromQL query failed: bad_data",
    },
    { name: "PromQL's error without a word", answer: answering({ status: "error" }), filter: { a: "b" }, said: "Maple PromQL query failed: unknown error" },
    {
      name: "a PromQL answer that can't be read",
      answer: answering({ status: "success" }),
      filter: { a: "b" },
      said: "querying Maple metrics via PromQL: unexpected response shape",
    },
    {
      name: "a refusal of PromQL",
      answer: answering({}, 500),
      filter: { a: "b" },
      said: 'querying Maple metric "http.requests" via PromQL: Maple answered HTTP 500',
    },
    { name: "a refusal of the time series", answer: answering({}, 500), filter: {}, said: 'querying Maple metric "http.requests": Maple answered HTTP 500' },
  ])("say $name", async ({ answer, filter, said }) => {
    maple.answers.set("POST /v2/metrics/timeseries", answer);
    maple.answers.set("POST /v2/metrics/prometheus/api/v1/query_range", answer);
    expect(await ask({ filter })).toMatchObject({ status: "refused", reason: expect.stringContaining(said) });
  });

  test("are queried only from an earlier time to a later one", async () => {
    for (const times of [{ to: from }, { to: from - 1 }, { from: Number.NEGATIVE_INFINITY }, { to: Number.POSITIVE_INFINITY }]) {
      expect(await ask(times)).toMatchObject({ status: "refused", reason: expect.stringContaining("Metric query requires finite timestamps") });
    }
    expect(maple.seen).toEqual([]);
  });
});

describe("monitors", () => {
  beforeEach(() => useConnection());
  const SPEC = {
    namespace: "prod",
    name: "High error count",
    message: "Errors spiked on /api",
    threshold: 10,
    operator: "gt",
    windowSeconds: 300,
    query: { kind: "metric", metric: "http.errors", aggregation: "sum", filter: { route: "/api" } },
  };
  const create = (changes: Args = {}) => call("monitors:create", { spec: { ...SPEC, ...changes } });
  const RULES = "/v2/alerts/rules";
  const until = Date.parse("2126-07-15T12:00:00.000Z");
  const soon = () => Math.floor(Date.now() / 1000) * 1000 + HOUR;
  const NONE = wire('{"lastTriggeredAt":null,"mutedUntil":null}');
  let id: string;
  let rule: string;
  /** The one monitor there is, as Maple keeps it. */
  const useMonitor = async (changes: Json = {}) => {
    ({ id, immutableId: rule } = monitorIn(await create()));
    maple.rules.set(rule, { ...Option.getOrThrow(Option.fromUndefinedOr(maple.rules.get(rule))), ...changes });
    maple.seen = [];
  };

  test("are created under their namespace's tag", async () => {
    const created = await create();
    const made = monitorIn(created);
    expect(created).toEqual({
      status: "ready",
      resource: {
        ...SPEC,
        ...wire('{"mutedUntil":null}'),
        id: `prod/${made.immutableId}`,
        immutableId: made.immutableId,
        severity: "warning",
        enabled: true,
        state: "noData",
        url: `${APP}/alerts/rules/${made.immutableId}`,
      },
    });
    expect(maple.bodies("POST", RULES)).toEqual([
      {
        name: "High error count",
        notes: "Errors spiked on /api",
        enabled: true,
        severity: "warning",
        comparator: "gt",
        threshold: 10,
        window_minutes: 5,
        tags: ["ns:prod"],
        destination_ids: ["dest_1"],
        signal_type: "builder_query",
        environments: [],
        query_builder_draft: {
          id: "q",
          name: "A",
          dataSource: "metrics",
          metricName: "http.errors",
          aggregation: "sum",
          whereClause: 'service.name = "prod" AND attr.route = "/api"',
        },
        ...wire('{"raw_query_sql":null,"raw_query_reducer":null}'),
      },
    ]);
    expect(await create({ name: "  Trimmed monitor  ", enabled: false, severity: "critical" })).toMatchObject({
      resource: { name: "Trimmed monitor", enabled: false, severity: "critical" },
    });
    expect(last(maple.bodies("POST", RULES))).toMatchObject({ name: "Trimmed monitor", enabled: false, severity: "critical", destination_ids: ["dest_1"] });
  });

  test("route new monitors to enabled destinations, escalation chains, disabled destinations, or an auto-provisioned email destination", async () => {
    // 1. Multiple enabled destinations are attached; disabled ones are skipped while enabled ones exist.
    maple.destinations = [
      { id: "dest_enabled_1", object: "alert_destination", name: "Slack", type: "chat", enabled: true },
      { id: "dest_disabled", object: "alert_destination", name: "Old", type: "webhook", enabled: false },
      { id: "dest_enabled_2", object: "alert_destination", name: "PagerDuty", type: "pagerduty", enabled: true },
    ];
    expect(await create()).toMatchObject({ status: "ready" });
    expect(last(maple.bodies("POST", RULES))).toMatchObject({ destination_ids: ["dest_enabled_1", "dest_enabled_2"] });

    // 2. No enabled destinations -> falls back to the first escalation chain via `thresholds`.
    maple.destinations = [{ id: "dest_disabled", object: "alert_destination", name: "Old", type: "webhook", enabled: false }];
    maple.escalationChains = [{ id: "esc_primary", object: "escalation_chain", name: "Primary on-call" }];
    expect(await create({ severity: "critical", threshold: 0 })).toMatchObject({
      status: "ready",
      resource: { severity: "critical", threshold: 0 },
    });
    expect(last(maple.bodies("POST", RULES))).toMatchObject({
      thresholds: [{ severity: "critical", value: 0, destination_ids: [], escalation_chain_id: "esc_primary" }],
    });

    // 3. No enabled destinations and no escalation chains -> reuses an existing disabled destination.
    maple.escalationChains = [];
    expect(await create()).toMatchObject({ status: "ready" });
    expect(last(maple.bodies("POST", RULES))).toMatchObject({ destination_ids: ["dest_disabled"] });

    // 4. Zero destinations and zero escalation chains -> auto-provisions one reusable email destination for the signed-in user.
    maple.destinations = [];
    maple.seen = [];
    expect(await create()).toMatchObject({ status: "ready" });
    expect(maple.bodies("POST", "/v2/alerts/destinations")).toEqual([
      { type: "email", name: "Jive monitors", member_user_ids: ["user_maple_1"], enabled: true },
    ]);
    const provisionedId = String(first(maple.destinations)["id"]);
    expect(last(maple.bodies("POST", RULES))).toMatchObject({ destination_ids: [provisionedId] });

    // Creating a second monitor reuses the provisioned destination without creating another.
    expect(await create()).toMatchObject({ status: "ready" });
    expect(maple.sent("POST", "/v2/alerts/destinations")).toHaveLength(1);
    expect(last(maple.bodies("POST", RULES))).toMatchObject({ destination_ids: [provisionedId] });
  });

  test("refuse monitor creation cleanly when no routing exists and creating a default destination fails", async () => {
    maple.destinations = [];
    maple.escalationChains = [];
    maple.answers.set(
      "POST /v2/alerts/destinations",
      answering({ error: { code: "alert_member_directory_not_configured", message: "Workspace member lookup requires Clerk authentication" } }, 500),
    );
    expect(await create()).toEqual({
      status: "refused",
      reason: expect.stringContaining("creating a default email destination returned HTTP 500: Workspace member lookup requires Clerk authentication"),
    });
    expect(maple.sent("POST", RULES)).toEqual([]);
  });

  test("surface Maple's structured HTTP 400 validation message when creating a monitor fails", async () => {
    maple.answers.set(
      `POST ${RULES}`,
      answering({ error: { code: "alert_invalid", message: "Invalid alert rule: raw_query SQL must reference $__orgFilter", param: "raw_query_sql" } }, 400),
    );
    expect(await create()).toEqual({
      status: "refused",
      reason: expect.stringContaining("Maple answered HTTP 400: Invalid alert rule: raw_query SQL must reference $__orgFilter (raw_query_sql)"),
    });
  });

  test.each([
    { name: "metric", asked: { kind: "metric", metric: "cpu", aggregation: "p95" } },
    { name: "log", asked: { kind: "log", search: "timeout", severity: "error", filter: { service: "checkout", "order.id": "it's 5" } } },
    { name: "log, with neither text nor severity,", asked: { kind: "log", search: "" } },
    { name: "raw", asked: { kind: "raw", expression: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)" } },
  ])("of a $name query read back as they were written", async ({ asked }) => {
    const created = await create({ query: asked });
    expect(created).toMatchObject({ status: "ready" });
    expect(reader(Schema.Struct({ resource: Schema.Struct({ query: Schema.Unknown }) }))(created).resource.query).toEqual(asked);
  });

  test.each([
    { name: "a blank monitor name", changes: { name: "   " }, reason: "name must be non-empty" },
    { name: "a non-finite threshold", changes: { threshold: Number.NaN }, reason: "finite number" },
    { name: "an empty metric name", changes: { query: { kind: "metric", metric: "  ", aggregation: "max" } }, reason: "non-empty metric name" },
    { name: "a window of part of a minute", changes: { windowSeconds: 90 }, reason: "whole multiple of 60 seconds" },
    { name: "a namespace too long for a tag", changes: { namespace: "a".repeat(30) }, reason: "limited to 32 characters" },
    {
      name: "more than five attributes",
      changes: { query: { kind: "log", search: "", filter: { a: "1", b: "1", c: "1", d: "1", e: "1", f: "1" } } },
      reason: "at most 5 attribute filters",
    },
    {
      name: "an attribute Maple can't name",
      changes: { query: { ...SPEC.query, filter: { "a b": "1" } } },
      reason: 'Invalid monitor filter attribute key "a b"',
    },
    { name: "an attribute's value of two lines", changes: { query: { ...SPEC.query, filter: { a: "1\n2" } } }, reason: "cannot contain newlines" },
    { name: "a search with both quotes", changes: { query: { kind: "log", search: `"'` } }, reason: "both single and double quotes" },
    { name: "an empty expression", changes: { query: { kind: "raw", expression: "  " } }, reason: "must be non-empty" },
  ])("are refused for $name, with nothing sent", async ({ changes, reason }) => {
    expect(await create(changes)).toMatchObject({ status: "refused", reason: expect.stringContaining(reason) });
    expect(maple.seen).toEqual([]);
  });

  test("resolve <namespace>/<name-or-id> to bare Maple rule IDs and accept bare IDs across all operations within reach", async () => {
    ({ id, immutableId: rule } = monitorIn(await create({ name: "high-errors" })));
    maple.seen = [];

    // Resolve by rule ID (direct GET) and by rule name (paginated list fallback) both return bare rule ID (no "/").
    expect(await call("monitors:resolve", { name: id })).toEqual({ status: "resolved", immutableId: rule });
    expect(rule.includes("/")).toBe(false);
    expect(await call("monitors:resolve", { name: "prod/high-errors" })).toEqual({ status: "resolved", immutableId: rule });
    expect(await call("monitors:resolve", { name: `staging/${rule}` })).toEqual({ status: "not_found" });
    expect(await call("monitors:resolve", { name: "prod/missing-rule" })).toEqual({ status: "not_found" });

    // Bare rule ID works directly on get, update, status, mute, unmute, and remove.
    expect(await call("monitors:get", { id: rule })).toMatchObject({ status: "found", resource: { id, immutableId: rule, namespace: "prod" } });
    expect(await call("monitors:update", { id: rule, changes: { threshold: 42 } })).toMatchObject({
      status: "ready",
      resource: { id, immutableId: rule, threshold: 42 },
    });
    expect(await call("monitors:status", { id: rule })).toMatchObject({ status: "found", enabled: true });
    const at = soon();
    const muted = reader(Schema.Struct({ status: Schema.Literal("muted"), silenceId: Schema.String }))(
      await call("monitors:mute", { id: rule, until: at, reason: "maintenance" }),
    );
    expect(await call("monitors:unmute", { id: rule, silenceId: muted.silenceId })).toEqual({ status: "unmuted" });
    expect(await call("monitors:remove", { id: rule })).toEqual({ status: "removed" });
    expect(await call("monitors:get", { id: rule })).toEqual({ status: "missing" });
  });

  test("refuse bare rule IDs whose ns:<namespace> tag is outside the connection's reach or missing", async () => {
    ({ immutableId: rule } = monitorIn(await create({ namespace: "staging", name: "staging-errors" })));
    const prodOnly = connectedAs(await connectWithReach(["prod"]));
    const callProdOnly = (name: string, args: Args) => run(name, { connection: prodOnly, organization: ORG, ...args });
    maple.seen = [];

    // Out-of-reach resolve is rejected before calling Maple.
    expect(await callProdOnly("monitors:resolve", { name: `staging/${rule}` })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(maple.seen).toEqual([]);

    // Out-of-reach bare rule ID is refused on every read, write, and operation without issuing any mutation to Maple.
    for (const [name, args] of Object.entries({
      get: {},
      update: { changes: { threshold: 1 } },
      remove: {},
      status: {},
      mute: { until: soon(), reason: "r" },
      unmute: {},
    })) {
      expect(await callProdOnly(`monitors:${name}`, { id: rule, ...args })).toMatchObject({
        status: "refused",
        reason: expect.stringContaining('doesn\'t reach "staging"'),
      });
    }
    expect(maple.seen.every(({ method, path }) => method === "GET" && path === `${RULES}/${rule}`)).toBe(true);

    // Untagged rule is also refused when addressed by bare ID.
    const untagged = { ...Option.getOrThrow(Option.fromUndefinedOr(maple.rules.get(rule))), id: "alrt_untagged", tags: ["team-ops"] };
    maple.rules.set("alrt_untagged", untagged);
    expect(await call("monitors:get", { id: "alrt_untagged" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("no namespace tag"),
    });
  });

  test("of another namespace are never read, changed, muted or removed", async () => {
    await useMonitor();
    const elsewhere = `staging/${rule}`;
    expect(await call("monitors:get", { id: elsewhere })).toEqual({ status: "missing" });
    expect(await call("monitors:update", { id: elsewhere, changes: { threshold: 1 } })).toEqual({ status: "missing" });
    expect(await call("monitors:remove", { id: elsewhere })).toEqual({ status: "missing" });
    for (const [name, args] of Object.entries({ status: {}, mute: { until: soon(), reason: "r" }, unmute: { silenceId: "sil_1" } })) {
      expect(await call(`monitors:${name}`, { id: elsewhere, ...args })).toMatchObject({ status: "refused", reason: expect.stringContaining("was not found") });
    }
    expect(maple.seen.every(({ method, path }) => method === "GET" && path === `${RULES}/${rule}`)).toBe(true);
    expect(await call("monitors:list", { parent: { namespace: "staging" } })).toEqual({ status: "listed", resources: [] });
  });

  test("are listed over every page, those of the namespace alone", async () => {
    await useMonitor();
    const kept = Option.getOrThrow(Option.fromUndefinedOr(maple.rules.get(rule)));
    maple.answers.set(
      `GET ${RULES}`,
      pages((cursor) =>
        cursor === "first"
          ? { data: [kept, { ...kept, id: "alrt_other", tags: ["ns:staging"] }], has_more: true, next_cursor: "second" }
          : { data: [{ ...kept, id: "alrt_last" }], has_more: false, next_cursor: "third" },
      ),
    );
    const { resources } = reader(Schema.Struct({ resources: Schema.Array(Schema.Struct({ id: Schema.String })) }))(
      await call("monitors:list", { parent: { namespace: "prod" } }),
    );
    expect(resources.map((one) => one.id)).toEqual([id, "prod/alrt_last"]);
    expect(maple.seen.map(({ query: asked }) => asked)).toEqual([{ limit: "100" }, { limit: "100", cursor: "second" }]);
  });

  test("refuse a repeated cursor before fetching the same page again", async () => {
    maple.answers.set(`GET ${RULES}`, answering({ data: [], has_more: true, next_cursor: "more" }));
    expect(await call("monitors:list", { parent: { namespace: "prod" } })).toEqual({ status: "refused", reason: expect.stringContaining("repeated a cursor") });
    expect(maple.seen).toHaveLength(2);
  });

  test.each([
    { name: "no destinations yet", data: [] },
    { name: "an enabled destination", data: [{ id: "dest_first", enabled: true }] },
    { name: "a disabled destination", data: [{ id: "dest_disabled", enabled: false }] },
  ])("stop before choosing a route or writing when an incomplete page has $name", async ({ data }) => {
    maple.answers.set("GET /v2/alerts/destinations", answering({ data, has_more: true }));
    expect(await create()).toEqual({ status: "refused", reason: expect.stringContaining("without a usable cursor") });
    expect(maple.seen.map(({ method, path }) => ({ method, path }))).toEqual([{ method: "GET", path: "/v2/alerts/destinations" }]);
  });

  test("never create a default destination or rule after the destination page limit", async () => {
    const path = "/v2/alerts/destinations";
    maple.answers.set(`GET ${path}`, () => Response.json({ data: [], has_more: true, next_cursor: String(maple.seen.length) }));
    expect(await create()).toEqual({ status: "refused", reason: expect.stringContaining("exceeds 20 pages") });
    expect(maple.seen).toHaveLength(20);
    expect(maple.sent("GET", path)).toHaveLength(20);
  });

  test("never provision a destination on an incomplete search for the first escalation chain", async () => {
    maple.destinations = [];
    maple.answers.set("GET /v2/alerts/escalation_chains", answering({ data: [], has_more: true, next_cursor: "same" }));
    expect(await create()).toEqual({ status: "refused", reason: expect.stringContaining("repeated a cursor") });
    expect(maple.seen.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /v2/alerts/destinations",
      "GET /v2/alerts/escalation_chains",
      "GET /v2/alerts/escalation_chains",
    ]);
  });

  test("follow empty pages only until the first escalation chain", async () => {
    maple.destinations = [];
    const path = "/v2/alerts/escalation_chains";
    maple.answers.set(
      `GET ${path}`,
      pages((cursor) =>
        cursor === "first" ? { data: [], has_more: true, next_cursor: "second" } : { data: [{ id: "esc_first" }], has_more: true, next_cursor: "third" },
      ),
    );
    expect(await create()).toMatchObject({ status: "ready" });
    expect(maple.sent("GET", path).map(({ query }) => query)).toEqual([{ limit: "1" }, { limit: "1", cursor: "second" }]);
    expect(maple.bodies("POST", RULES)).toMatchObject([{ thresholds: [{ escalation_chain_id: "esc_first" }] }]);
  });

  test("treat a missing escalation chain endpoint as unavailable only on the first request", async () => {
    const path = "/v2/alerts/escalation_chains";
    maple.destinations = [{ id: "disabled", enabled: false }];
    maple.answers.set(`GET ${path}`, answering({}, 404));
    expect(await create()).toMatchObject({ status: "ready" });
    expect(maple.bodies("POST", RULES)).toMatchObject([{ destination_ids: ["disabled"] }]);

    maple.seen = [];
    maple.answers.set(`GET ${path}`, () => {
      if (maple.sent("GET", path).length === 1) return Response.json({ data: [], has_more: true, next_cursor: "second" });
      return Response.json({}, { status: 404 });
    });
    expect(await create()).toEqual({ status: "refused", reason: expect.stringContaining("HTTP 404") });
    expect(maple.seen.every(({ method }) => method === "GET")).toBe(true);
  });

  test.each([
    { name: "one Maple evaluated", kept: '{"last_evaluated_at":"2026-07-15T12:00:00.000Z","notes":null}', read: { state: "ok", message: "" } },
    {
      name: "one with a comparison and severity Jive doesn't know",
      kept: '{"comparator":"eq","severity":"info"}',
      read: { operator: "gt", severity: "warning" },
    },
    {
      name: "one with an aggregation Jive doesn't know",
      kept: '{"query_builder_draft":{"dataSource":"metrics","aggregation":"rate"}}',
      read: { query: { kind: "metric", metric: "", aggregation: "avg" } },
    },
    {
      name: "a search in single quotes",
      kept: `{"query_builder_draft":{"dataSource":"logs","whereClause":"body contains 'say \\"hi\\"' and Severity = WARN AND attr.a = b"}}`,
      read: { query: { kind: "log", search: 'say "hi"', severity: "warn", filter: { a: "b" } } },
    },
    {
      name: "a severity Jive doesn't know",
      kept: `{"query_builder_draft":{"dataSource":"logs","whereClause":"severity = 'ERROR' AND severity = notice AND other = 1"}}`,
      read: { query: { kind: "log", search: "", severity: "error" } },
    },
    {
      name: "a query on something else",
      kept: '{"query_builder_draft":{"dataSource":"traces"}}',
      read: { query: { kind: "raw", expression: "builder_query" } },
    },
    {
      name: "a query without its draft",
      kept: '{"query_builder_draft":null,"raw_query_sql":"SELECT 1"}',
      read: { query: { kind: "raw", expression: "SELECT 1" } },
    },
    { name: "a kind of query Jive doesn't know", kept: '{"signal_type":"error_rate"}', read: { query: { kind: "raw", expression: "error_rate" } } },
  ])("are read as Maple keeps them: $name", async ({ kept, read }) => {
    await useMonitor(wire(kept));
    const found = reader(Schema.Struct({ status: Schema.Literal("found"), resource: Schema.Record(Schema.String, Schema.Unknown) }))(
      await call("monitors:get", { id }),
    ).resource;
    expect(Object.fromEntries(Object.keys(read).map((field) => [field, found[field]]))).toEqual(read);
  });

  test("change only in what is asked", async () => {
    await useMonitor();
    expect(await call("monitors:update", { id, changes: { threshold: 25, enabled: false, windowSeconds: 600 } })).toMatchObject({
      status: "ready",
      resource: { threshold: 25, enabled: false, windowSeconds: 600, name: "High error count" },
    });
    expect(
      await call("monitors:update", {
        id,
        changes: { name: "N", message: "M", severity: "critical", operator: "lte", query: { kind: "raw", expression: "SELECT 1" } },
      }),
    ).toMatchObject({
      status: "ready",
      resource: { name: "N", message: "M", severity: "critical", operator: "lte", query: { kind: "raw", expression: "SELECT 1" } },
    });
    expect(await call("monitors:update", { id, changes: {} })).toMatchObject({ status: "ready" });
    expect(maple.bodies("PATCH", `${RULES}/${rule}`)).toEqual([
      { threshold: 25, enabled: false, window_minutes: 10 },
      {
        name: "N",
        notes: "M",
        severity: "critical",
        comparator: "lte",
        signal_type: "raw_query",
        environments: [],
        raw_query_sql: "SELECT 1",
        raw_query_reducer: "identity",
        ...wire('{"query_builder_draft":null}'),
      },
      {},
    ]);
  });

  test("don't change to what Maple can't hold", async () => {
    await useMonitor();
    expect(await call("monitors:update", { id, changes: { name: "   " } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("name must be non-empty"),
    });
    expect(await call("monitors:update", { id, changes: { threshold: Number.POSITIVE_INFINITY } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("finite number"),
    });
    expect(await call("monitors:update", { id, changes: { windowSeconds: 90 } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("multiple of 60"),
    });
    expect(await call("monitors:update", { id, changes: { query: { kind: "raw", expression: "" } } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("non-empty"),
    });
    expect(maple.sent("PATCH", `${RULES}/${rule}`)).toEqual([]);
  });

  test("gone by the time they are changed or removed are missing", async () => {
    await useMonitor();
    maple.answers.set(`PATCH ${RULES}/${rule}`, answering({}, 404));
    maple.answers.set(`DELETE ${RULES}/${rule}`, answering({}, 404));
    expect(await call("monitors:update", { id, changes: { threshold: 1 } })).toEqual({ status: "missing" });
    expect(await call("monitors:remove", { id })).toEqual({ status: "missing" });
  });

  test("are removed once", async () => {
    await useMonitor();
    expect(await call("monitors:remove", { id })).toEqual({ status: "removed" });
    expect(maple.rules.size).toBe(0);
    expect(await call("monitors:remove", { id })).toEqual({ status: "missing" });
  });

  test("decode v2 alert rule public IDs to raw UUIDs in web URLs while keeping v2 public IDs for API calls", async () => {
    const publicId = "alrt_bphpGvP9aiE7yrMsqSiEta";
    const expectedUrl = `${APP}/alerts/rules/19ffd327-0fc3-43ae-9505-aac621c016fb`;
    const baseRule = {
      id: publicId,
      object: "alert_rule",
      name: "Encoded alert rule",
      notes: "",
      enabled: true,
      severity: "warning",
      tags: ["ns:prod"],
      signal_type: "raw_query",
      comparator: "gt",
      threshold: 10,
      window_minutes: 5,
      raw_query_sql: "SELECT 1",
      ...wire('{"query_builder_draft":null,"last_evaluated_at":null}'),
    };
    maple.answers.set("POST /v2/alerts/rules", () => {
      maple.rules.set(publicId, baseRule);
      return Response.json(baseRule);
    });

    expect(await create()).toMatchObject({ status: "ready", resource: { id: `prod/${publicId}`, immutableId: publicId, url: expectedUrl } });
    expect(await call("monitors:get", { id: `prod/${publicId}` })).toMatchObject({
      status: "found",
      resource: { id: `prod/${publicId}`, immutableId: publicId, url: expectedUrl },
    });
    expect(await call("monitors:list", { parent: { namespace: "prod" } })).toMatchObject({
      status: "listed",
      resources: [{ id: `prod/${publicId}`, immutableId: publicId, url: expectedUrl }],
    });
    expect(await call("monitors:update", { id: `prod/${publicId}`, changes: { threshold: 20 } })).toMatchObject({
      status: "ready",
      resource: { id: `prod/${publicId}`, immutableId: publicId, threshold: 20, url: expectedUrl },
    });
    expect(maple.sent("PATCH", `${RULES}/${publicId}`)).toHaveLength(1);
  });

  describe("say how they are", () => {
    const stateOf = () => call("monitors:status", { id });
    const incident = (changes: Json) => ({ id: "inc_1", rule_id: rule, status: "open", severity: "critical", ...changes });
    beforeEach(() => useMonitor());

    test.each(
      [
        { name: "an open critical incident", incidents: '{"status":"open","severity":"critical"}', state: "alert" },
        { name: "an open warning", incidents: '{"status":"open","severity":"warning"}', state: "warn" },
        {
          name: "a resolved incident and a skipped check",
          incidents: '{"status":"resolved"}',
          check: '{"status":"skipped","level":null,"skip_reason":"no_data"}',
          state: "noData",
        },
        { name: "a resolved incident and a healthy check", incidents: '{"status":"resolved"}', check: '{"status":"healthy","level":null}', state: "ok" },
        { name: "a check that broke critically", check: '{"status":"breached","level":"critical"}', state: "alert" },
        { name: "a check that broke", check: '{"status":"breached","level":"warning"}', state: "warn" },
        {
          name: "a check that broke without a level, on a critical monitor",
          check: '{"status":"breached","level":null}',
          kept: '{"severity":"critical"}',
          state: "alert",
        },
        { name: "no check yet", state: "noData" },
        { name: "an evaluation alone", kept: '{"last_evaluated_at":"2026-07-15T12:00:00.000Z"}', state: "ok" },
      ].map((row) => ({ incidents: "", check: "", kept: "{}", ...row })),
    )("after $name: $state", async ({ incidents, check, kept, state }) => {
      maple.incidents = incidents === "" ? [] : [incident(wire(incidents))];
      maple.checks = check === "" ? [] : [wire(check)];
      maple.rules.set(rule, { ...Option.getOrThrow(Option.fromUndefinedOr(maple.rules.get(rule))), ...wire(kept) });
      expect(await stateOf()).toEqual({ status: "found", state, enabled: true, ...NONE });
      expect(maple.seen.map(({ path, query: asked }) => ({ path, asked }))).toEqual([
        { path: `${RULES}/${rule}`, asked: {} },
        { path: "/v2/alerts/incidents", asked: { rule_id: rule, limit: "1" } },
        { path: "/v2/alerts/silences", asked: { status: "active", limit: "100" } },
        { path: `${RULES}/${rule}/checks`, asked: { limit: "1" } },
      ]);
    });

    test("without their latest check when Maple won't say it", async () => {
      for (const answer of [answering({}, 500), text("{}")]) {
        maple.answers.set(`GET ${RULES}/${rule}/checks`, answer);
        expect(await stateOf()).toMatchObject({ status: "found", state: "noData" });
      }
    });

    test.each([
      {
        name: "the latest trigger",
        at: '{"first_triggered_at":"2026-07-15T10:00:00.000Z","last_triggered_at":"2026-07-15T10:15:00.000Z"}',
        triggered: Option.some("2026-07-15T10:15:00.000Z"),
      },
      {
        name: "the first one when that is all there is",
        at: '{"first_triggered_at":"2026-07-15T10:00:00.000Z","last_triggered_at":null}',
        triggered: Option.some("2026-07-15T10:00:00.000Z"),
      },
      {
        name: "none for a time that isn't one",
        at: '{"first_triggered_at":"2026-07-15T10:00:00.000Z","last_triggered_at":"lately"}',
        triggered: Option.none<string>(),
      },
    ])("with $name", async ({ at, triggered }) => {
      maple.incidents = [incident(wire(at))];
      expect(await stateOf()).toMatchObject(
        Option.match(triggered, { onNone: () => wire('{"lastTriggeredAt":null}'), onSome: (time) => ({ lastTriggeredAt: Date.parse(time) }) }),
      );
    });

    test("with the end of the longest silence on them or their namespace", async () => {
      const silence = (name: string, matchers: Json, hours: number) => ({
        id: name,
        status: "active",
        matchers,
        ends_at: new Date(until + hours * HOUR).toISOString(),
      });
      const silences = [
        silence("a", { rule_ids: [rule] }, 1),
        silence("b", { tags: ["ns:prod"] }, 3),
        silence("c", { rule_ids: ["alrt_other"], tags: ["ns:staging"] }, 9),
        silence("d", { rule_ids: [rule, "alrt_other"] }, 2),
        silence("e", {}, 9),
        { ...silence("f", { rule_ids: [rule] }, 0), ends_at: "never" },
      ];
      for (const one of silences) maple.silences.set(one.id, one);
      expect(await stateOf()).toMatchObject({ mutedUntil: until + 3 * HOUR });
      maple.silences.delete("b");
      expect(await stateOf()).toMatchObject({ mutedUntil: until + 2 * HOUR });
    });

    test.each([
      { name: "incidents", path: "/v2/alerts/incidents", said: "reading incidents for" },
      { name: "silences", path: "/v2/alerts/silences", said: "reading active silences for" },
    ])("only when Maple says its $name", async ({ path, said }) => {
      maple.answers.set(`GET ${path}`, answering({}, 500));
      expect(await stateOf()).toMatchObject({ status: "refused", reason: expect.stringContaining(`${said} Maple monitor "${rule}": Maple answered HTTP 500`) });
    });
  });

  describe("scan active silences before reporting status or ending them in bulk", () => {
    beforeEach(() => useMonitor());
    const path = "/v2/alerts/silences";
    const readStatus = () => call("monitors:status", { id });
    const unmuteAll = () => call("monitors:unmute", { id });
    const keepSilence = (name: string, target: string, hours: number) => {
      const row = {
        ...wire('{"maintenance_window_id":null}'),
        id: name,
        status: "active",
        matchers: { rule_ids: [target] },
        ends_at: new Date(until + hours * HOUR).toISOString(),
      };
      maple.silences.set(name, row);
      return row;
    };
    const expectIncomplete = async (reads: number) => {
      for (const invoke of [readStatus, unmuteAll]) {
        maple.seen = [];
        expect(await invoke()).toMatchObject({ status: "refused" });
        expect(maple.sent("GET", path)).toHaveLength(reads);
        expect(maple.seen.every(({ method }) => method === "GET")).toBe(true);
      }
    };

    test("keep the active filter and opaque cursors through the last page before ending only this rule's silences", async () => {
      const other = keepSilence("sil_other", "alrt_other", 4);
      const longest = keepSilence("sil_long", rule, 3);
      const last = keepSilence("sil_last", rule, 2);
      const opaque = "a+b/= &%";
      maple.answers.set(
        `GET ${path}`,
        pages((cursor) => {
          if (cursor === "first") return { data: [other], has_more: true, next_cursor: opaque };
          if (cursor === opaque) return { data: [longest], has_more: true, next_cursor: "last" };
          return { data: [longest, last], has_more: false, next_cursor: "unused" };
        }),
      );
      const active = { status: "active", limit: "100" };
      const queries = () => maple.sent("GET", path).map(({ query: asked }) => asked);
      const expected = [active, { ...active, cursor: opaque }, { ...active, cursor: "last" }];
      expect(await readStatus()).toMatchObject({ status: "found", mutedUntil: until + 3 * HOUR });
      expect(queries()).toEqual(expected);
      expect(maple.seen.every(({ method }) => method === "GET")).toBe(true);

      maple.seen = [];
      expect(await unmuteAll()).toEqual({ status: "unmuted" });
      expect(queries()).toEqual(expected);
      const requests = maple.seen.filter((request) => request.path.startsWith(path));
      expect(requests.map(({ method }) => method)).toEqual(["GET", "GET", "GET", "POST", "POST"]);
      const ended = requests.slice(3).map((request) => request.path);
      expect(ended.sort()).toEqual([`${path}/sil_last/end`, `${path}/sil_long/end`]);
    });

    test("combine rule and tag selectors and require full coverage of both scopes", async () => {
      const original = Option.getOrThrow(Option.fromUndefinedOr(maple.rules.get(rule)));
      maple.rules.set(rule, { ...original, tags: ["ns:prod", "api"], service_names: ["a", "b"], environments: ["live"] });
      const base = keepSilence("sil_scope", rule, 1);
      const scope = { tags: ["api"], services: ["a", "b"], environments: ["live"] };
      const whole = { ...base, matchers: scope };
      const longer = { ...base, ends_at: new Date(until + 2 * HOUR).toISOString() };
      const partial = [
        { rule_ids: [rule], tags: ["ns:other"] },
        { rule_ids: ["alrt_other"], tags: ["ns:prod"] },
        { ...scope, services: ["a"] },
        { ...scope, environments: ["staging"] },
      ].map((matchers, index) => ({ ...longer, id: `sil_partial_${index}`, matchers }));
      maple.answers.set(`GET ${path}`, answering({ data: [whole, ...partial], has_more: false }));
      expect(await readStatus()).toMatchObject({ status: "found", mutedUntil: until + HOUR });
      maple.answers.set(`GET ${path}`, answering({ data: partial, has_more: false }));
      expect(await readStatus()).toMatchObject({ status: "found", ...NONE });
    });

    test("reject shared, conditional, inconsistent and maintenance targets before ending a direct match", async () => {
      const direct = keepSilence("sil_first", rule, 1);
      const later = keepSilence("sil_later", rule, 2);
      for (const unsafe of [
        { ...later, matchers: { rule_ids: [rule, "alrt_other"] } },
        { ...later, matchers: { rule_ids: [rule], tags: ["ns:prod"] } },
        { ...later, matchers: { rule_ids: [rule], services: ["api"] } },
        { ...later, matchers: { rule_ids: [rule], environments: ["live"] } },
        { ...later, maintenance_window_id: "mw_deploy" },
        { ...direct, matchers: { rule_ids: ["alrt_other"] } },
      ]) {
        maple.seen = [];
        maple.answers.set(
          `GET ${path}`,
          pages((cursor) => (cursor === "first" ? { data: [direct], has_more: true, next_cursor: "later" } : { data: [unsafe], has_more: false })),
        );
        expect(await unmuteAll()).toMatchObject({ status: "refused" });
        expect(maple.sent("GET", path)).toHaveLength(2);
        expect(maple.seen.every(({ method }) => method === "GET")).toBe(true);
      }
    });

    test("refuse a list entry with missing maintenance information", async () => {
      const row = { id: "sil_missing", status: "active", matchers: { rule_ids: [rule] }, ends_at: new Date(until).toISOString() };
      maple.answers.set(`GET ${path}`, answering({ data: [row], has_more: false }));
      await expectIncomplete(1);
    });

    test.each([
      { name: "missing completion flag", fields: "{}" },
      { name: "missing cursor", fields: '{"has_more":true}' },
      { name: "null cursor", fields: '{"has_more":true,"next_cursor":null}' },
      { name: "blank cursor", fields: '{"has_more":true,"next_cursor":"  "}' },
      { name: "invalid cursor type", fields: '{"has_more":true,"next_cursor":7}' },
      { name: "repeated cursor", fields: '{"has_more":true,"next_cursor":"again"}' },
    ])("refuse a partial result after a matching page with a $name on the next page", async ({ fields }) => {
      const match = keepSilence("sil_match", rule, 1);
      maple.answers.set(
        `GET ${path}`,
        pages((cursor) => (cursor === "first" ? { data: [match], has_more: true, next_cursor: "again" } : { data: [], ...wire(fields) })),
      );
      await expectIncomplete(2);
    });

    test("refuse a cursor cycle even with a different cursor in between", async () => {
      const match = keepSilence("sil_match", rule, 1);
      maple.answers.set(
        `GET ${path}`,
        pages((cursor) => ({
          data: cursor === "first" ? [match] : [],
          has_more: true,
          next_cursor: cursor === "a" ? "b" : "a",
        })),
      );
      await expectIncomplete(3);
    });

    test("refuse a later read failure without ending a match from the first page", async () => {
      const match = keepSilence("sil_match", rule, 1);
      maple.answers.set(`GET ${path}`, ({ query: asked }) =>
        "cursor" in asked ? Response.json({}, { status: 500 }) : Response.json({ data: [match], has_more: true, next_cursor: "later" }),
      );
      await expectIncomplete(2);
    });

    test.each([{ total: 20 }, { total: 21 }])("respect the twenty-page boundary for a list of $total pages", async ({ total }) => {
      const match = keepSilence("sil_match", rule, 1);
      maple.answers.set(
        `GET ${path}`,
        pages((cursor) => {
          const page = cursor === "first" ? 1 : Number(cursor);
          return { data: page === 20 ? [match] : [], has_more: page < total, next_cursor: String(page + 1) };
        }),
      );
      if (total > 20) {
        await expectIncomplete(20);
        return;
      }
      expect(await readStatus()).toMatchObject({ status: "found", mutedUntil: until + HOUR });
      expect(maple.sent("GET", path)).toHaveLength(20);
      maple.seen = [];
      expect(await unmuteAll()).toEqual({ status: "unmuted" });
      expect(maple.sent("GET", path)).toHaveLength(20);
      expect(maple.sent("POST", `${path}/sil_match/end`)).toHaveLength(1);
    });
  });

  describe("are muted", () => {
    beforeEach(() => useMonitor());
    const mute = (changes: Args = {}) => call("monitors:mute", { id, until: soon(), reason: " Deploying v2 ", ...changes });
    const ended = () => maple.seen.filter(({ path }) => path.endsWith("/end")).map(({ method, path, rawBody }) => ({ method, path, rawBody }));

    test("until the time asked for, for a reason", async () => {
      const at = soon();
      expect(await mute({ until: at })).toEqual({ status: "muted", silenceId: "sil_3", mutedUntil: at });
      expect(maple.bodies("POST", "/v2/alerts/silences")).toEqual([
        { reason: "Deploying v2", matchers: { rule_ids: [rule] }, ends_at: new Date(at).toISOString() },
      ]);
    });

    test("until the time Maple says, or the one asked for where it says none", async () => {
      const at = soon();
      const silence = { id: "sil_9", status: "active", matchers: {} };
      maple.answers.set("POST /v2/alerts/silences", answering({ ...silence, ends_at: "2126-07-15T12:00:00.000Z" }));
      expect(await mute({ until: at })).toEqual({ status: "muted", silenceId: "sil_9", mutedUntil: until });
      maple.answers.set("POST /v2/alerts/silences", answering({ ...silence, ends_at: "later" }));
      expect(await mute({ until: at })).toEqual({ status: "muted", silenceId: "sil_9", mutedUntil: at });
    });

    test.each([
      { name: "a blank reason", args: () => ({ reason: "   " }), said: "non-empty reason" },
      { name: "a time that passed", args: () => ({ until: Date.now() - 1000 }), said: "in the future" },
      { name: "a time that isn't one", args: () => ({ until: Number.POSITIVE_INFINITY }), said: "in the future" },
      { name: "more than 30 days", args: () => ({ until: Date.now() + 31 * DAY }), said: "30 days" },
    ])("but not for $name", async ({ args, said }) => {
      expect(await mute(args())).toMatchObject({ status: "refused", reason: expect.stringContaining(said) });
      expect(maple.seen).toEqual([]);
    });

    test("until the one silence asked for is ended", async () => {
      expect(await call("monitors:unmute", { id, silenceId: "sil/../9" })).toMatchObject({
        status: "refused",
        reason: expect.stringContaining('ending Maple silence "sil/../9": Maple answered HTTP 404'),
      });
      expect(ended()).toEqual([{ method: "POST", path: "/v2/alerts/silences/sil%2F..%2F9/end", rawBody: "" }]);
      await mute();
      expect(await call("monitors:unmute", { id, silenceId: "sil_3" })).toEqual({ status: "unmuted" });
      expect(Option.fromUndefinedOr(maple.silences.get("sil_3"))).toMatchObject(Option.some({ status: "ended" }));
    });

    test("until every silence on them is ended, and none on others or the namespace", async () => {
      await mute();
      await mute();
      maple.silences.set("sil_tag", { id: "sil_tag", status: "active", ends_at: "x", matchers: { tags: ["ns:prod"] } });
      maple.silences.set("sil_other", { id: "sil_other", status: "active", ends_at: "x", matchers: { rule_ids: ["alrt_other"] } });
      expect(await call("monitors:unmute", { id })).toEqual({ status: "unmuted" });
      expect(ended().map(({ path }) => path)).toEqual(["/v2/alerts/silences/sil_3/end", "/v2/alerts/silences/sil_4/end"]);
    });

    test("still, when Maple won't say or end their silences", async () => {
      await mute();
      maple.answers.set("POST /v2/alerts/silences/sil_3/end", answering({}, 500));
      expect(await call("monitors:unmute", { id })).toMatchObject({
        status: "refused",
        reason: expect.stringContaining('ending Maple silence "sil_3": Maple answered HTTP 500'),
      });
      maple.answers.set("GET /v2/alerts/silences", answering({}, 500));
      expect(await call("monitors:unmute", { id })).toMatchObject({ status: "refused", reason: expect.stringContaining("listing active silences") });
    });
  });

  test("say what failed at Maple, never as a missing one", async () => {
    await useMonitor();
    maple.maybeEveryCall = Option.some(answering({}, 500));
    for (const { name, args, said } of [
      { name: "get", args: { id }, said: "reading" },
      { name: "list", args: { parent: { namespace: "prod" } }, said: "listing" },
      { name: "create", args: { spec: SPEC }, said: "creating" },
    ])
      expect(await call(`monitors:${name}`, args)).toMatchObject({ status: "refused", reason: expect.stringContaining(`${said} Maple monitor`) });
    maple.maybeEveryCall = Option.none();
    maple.answers.set(`PATCH ${RULES}/${rule}`, answering({}, 500));
    maple.answers.set(`DELETE ${RULES}/${rule}`, answering({}, 500));
    expect(await call("monitors:update", { id, changes: { threshold: 1 } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("updating Maple monitor"),
    });
    expect(await call("monitors:remove", { id })).toMatchObject({ status: "refused", reason: expect.stringContaining("deleting Maple monitor") });
  });
});

describe("logs", () => {
  beforeEach(() => useConnection());
  const SEARCH = "/v2/logs/search";
  const from = Date.parse("2026-07-15T11:00:00.000Z");
  const to = from + 2 * HOUR;
  const ask = (changes: Args = {}) => call("logs:query", { id: "prod/api-gateway", from, to, ...changes });
  const ROW = { timestamp: "2026-07-15T12:00:00.000Z", severity_text: "ERROR", severity_number: 17, service_name: "api-gateway", body: "checkout failed" };

  test("have a stream for each service that wrote some", async () => {
    maple.answers.set(
      "POST /v2/logs/breakdown",
      answering({
        data: [
          { name: "api-gateway", value: 120 },
          { name: " ", value: 3 },
          { name: "worker", value: 45 },
        ],
      }),
    );
    expect(await call("logs:list", { parent: { namespace: "prod" } })).toEqual({
      status: "listed",
      resources: [
        { id: "prod/api-gateway", namespace: "prod", stream: "api-gateway" },
        { id: "prod/worker", namespace: "prod", stream: "worker" },
      ],
    });
    expect(spanIn(first(maple.bodies("POST", "/v2/logs/breakdown")))).toEqual({
      span: 30 * DAY,
      rest: { aggregation: "count", group_by: "service", filters: { service_namespace: "prod" }, limit: 100 },
    });
  });

  test("have a stream once it has an entry", async () => {
    expect(await call("logs:get", { id: "prod/api-gateway" })).toEqual({ status: "missing" });
    maple.answers.set(`POST ${SEARCH}`, answering({ data: [ROW] }));
    expect(await call("logs:get", { id: "prod/api-gateway" })).toEqual({
      status: "found",
      resource: { id: "prod/api-gateway", namespace: "prod", stream: "api-gateway" },
    });
    expect(last(maple.bodies("POST", SEARCH))).toMatchObject({ limit: 1, filters: { service_namespace: "prod", service_name: "api-gateway" } });
  });

  test("are made by ingest alone", async () => {
    const reason = "Log streams are created implicitly on ingest and cannot be created, updated, or deleted directly.";
    for (const [name, args] of Object.entries({ update: { id: "prod/s", changes: {} }, remove: { id: "prod/s" } })) {
      expect(await call(`logs:${name}`, args)).toEqual({ status: "refused", reason });
    }
    expect(await call("logs:create", { spec: {} })).toMatchObject({ status: "refused" });
    expect(maple.seen).toEqual([]);
  });

  test("take entries", async () => {
    const entries = [
      { timestamp: 1_700_000_000_000, severity: "error", body: "boom", attributes: { route: "/checkout" } },
      { timestamp: 1_700_000_000_000, severity: "debug", body: "b" },
    ];
    expect(await call("logs:ingest", { id: "prod/api-gateway", entries })).toEqual({ status: "accepted", count: 2 });
    expect(header(first(maple.seen), "authorization")).toBe(`Bearer ${SOURCE_SECRET}`);
    expect(first(maple.seen).rawBody).toBe(
      '{"resourceLogs":[{"resource":{"attributes":[{"key":"service.namespace","value":{"stringValue":"prod"}},{"key":"service.name","value":{"stringValue":"api-gateway"}}]},"scopeLogs":[{"scope":{"name":"jive-connector-maple"},"logRecords":[{"timeUnixNano":"1700000000000000000","observedTimeUnixNano":"1700000000000000000","severityNumber":17,"severityText":"ERROR","body":{"stringValue":"boom"},"attributes":[{"key":"route","value":{"stringValue":"/checkout"}}]},{"timeUnixNano":"1700000000000000000","observedTimeUnixNano":"1700000000000000000","severityNumber":5,"severityText":"DEBUG","body":{"stringValue":"b"}}]}]}]}',
    );
    maple.seen = [];
    expect(await call("logs:ingest", { id: "prod/api-gateway", entries: [] })).toEqual({ status: "accepted", count: 0 });
    expect(maple.seen).toEqual([]);
  });

  test("say when Maple refuses entries, all or some", async () => {
    const ingest = () => call("logs:ingest", { id: "prod/s", entries: [{ timestamp: 1, severity: "info", body: "b" }] });
    maple.answers.set("POST /v1/logs", answering({}, 500));
    expect(await ingest()).toMatchObject({ status: "refused", reason: expect.stringContaining('ingesting Maple logs for "s": Maple answered HTTP 500') });
    maple.answers.set("POST /v1/logs", answering({ partialSuccess: { rejectedLogRecords: 1, errorMessage: " " } }));
    expect(await ingest()).toMatchObject({ status: "refused", reason: expect.stringMatching(/Maple rejected 1 log record\(s\)$/) });
  });

  test("are queried a page at a time", async () => {
    maple.answers.set(
      `POST ${SEARCH}`,
      answering({
        data: [
          { ...ROW, log_attributes: { order_id: "ord_1", both: "log" }, resource_attributes: { "service.namespace": "prod", both: "resource" } },
          { ...ROW, timestamp: "some time", severity_number: 0, severity_text: "warning" },
        ],
        next_cursor: "cur_page_2",
      }),
    );
    expect(await ask({ search: " checkout ", severity: "error", limit: 1.4 })).toEqual({
      status: "listed",
      cursor: "cur_page_2",
      entries: [
        { timestamp: from + HOUR, severity: "error", body: "checkout failed", attributes: { "service.namespace": "prod", both: "log", order_id: "ord_1" } },
        { timestamp: from, severity: "warn", body: "checkout failed", attributes: {} },
      ],
    });
    maple.answers.set(`POST ${SEARCH}`, answering({ data: [], ...wire('{"next_cursor":null}') }));
    expect(await ask({ cursor: "cur_page_2" })).toEqual({ status: "listed", entries: [], ...wire('{"cursor":null}') });
    const common = { start_time: new Date(from).toISOString(), end_time: new Date(to).toISOString() };
    const filters = { service_namespace: "prod", service_name: "api-gateway" };
    expect(maple.bodies("POST", SEARCH)).toEqual([
      { ...common, filters: { ...filters, body_search: "checkout", minimum_severity: 17 }, limit: 1 },
      { ...common, filters, cursor: "cur_page_2" },
    ]);
  });

  test.each([
    { name: "nothing for what is blank", asked: { search: "  ", cursor: "" }, sent: {} },
    { name: "at least one", asked: { limit: 0 }, sent: { limit: 1 } },
    { name: "at most a hundred", asked: { limit: 5000 }, sent: { limit: 100 } },
    { name: "no limit for one that isn't a number", asked: { limit: Number.NaN }, sent: {} },
  ])("are queried for $name", async ({ asked, sent }) => {
    maple.answers.set(`POST ${SEARCH}`, answering({ data: [] }));
    expect(await ask(asked)).toMatchObject(wire('{"status":"listed","cursor":null}'));
    expect(spanIn(first(maple.bodies("POST", SEARCH))).rest).toEqual({ filters: { service_namespace: "prod", service_name: "api-gateway" }, ...sent });
  });

  test("are queried only from an earlier time to a later one", async () => {
    for (const times of [{ to: from }, { from: Number.NEGATIVE_INFINITY }, { to: Number.POSITIVE_INFINITY }]) {
      expect(await ask(times)).toMatchObject({ status: "refused", reason: expect.stringContaining("Log query requires finite timestamps") });
    }
    expect(maple.seen).toEqual([]);
  });

  test("resolve to their canonical namespace/stream id within reach", async () => {
    connection = connectedAs(await connectWithReach(["prod"]));
    maple.seen = [];
    expect(await call("logs:resolve", { name: "prod/api-gateway" })).toEqual({ status: "resolved", immutableId: "prod/api-gateway" });
    expect(await call("logs:resolve", { name: "staging/api-gateway" })).toMatchObject({ status: "refused" });
    expect(maple.seen).toEqual([]);
  });

  test("say what failed at Maple", async () => {
    maple.maybeEveryCall = Option.some(answering({}, 500));
    expect(await call("logs:list", { parent: { namespace: "prod" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("listing Maple log streams: Maple answered HTTP 500"),
    });
    expect(await call("logs:get", { id: "prod/s" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('checking Maple log stream "s": Maple answered HTTP 500'),
    });
    expect(await ask()).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('searching Maple logs for "api-gateway": Maple answered HTTP 500'),
    });
  });
});

describe("dashboards", () => {
  beforeEach(() => useConnection());
  const dashboardIn = (answer: unknown) =>
    reader(
      Schema.Struct({
        status: Schema.Literal("ready"),
        resource: Schema.Struct({ id: Schema.String, immutableId: Schema.String, version: Schema.Number, url: Schema.String }),
      }),
    )(answer).resource;

  const SPEC = {
    namespace: "prod",
    name: "Jive Observability",
    description: "Convex deployments, CI steps, and workflow timings",
    tags: ["jive-observability"],
    timeRange: { type: "relative", value: "24h" },
    refreshIntervalSeconds: 60,
    sections: [{ id: "sec-convex", title: "Convex Deployments", tabs: [{ id: "tab-io", title: "Database I/O" }] }],
    variables: [
      {
        type: "metric",
        name: "deployment",
        label: "Deployment",
        includeAll: true,
        metricType: "gauge",
        metricNames: ["jive.convex.database_io_gb.monthly_total"],
        attributeKey: "deployment",
      },
    ],
    widgets: [
      {
        id: "w-db-io",
        title: "Database I/O Rate",
        panelType: "line",
        unit: "GB/h",
        sectionId: "sec-convex",
        tabId: "tab-io",
        layout: { x: 0, y: 0, w: 6, h: 6 },
        query: {
          kind: "metric",
          metric: "jive.convex.database_io_gb.rate_per_hour",
          aggregation: "max",
          metricType: "gauge",
          groupBy: ["deployment"],
        },
      },
    ],
  };

  test("are created, listed, read, updated with CAS version, and removed within their namespace", async () => {
    const created = dashboardIn(await call("dashboards:create", { spec: SPEC }));
    expect(created).toEqual({
      id: "prod/dash_2",
      immutableId: "dash_2",
      version: 1,
      url: `${APP}/dashboards/dash_2`,
    });
    expect(maple.bodies("POST", "/v2/dashboards")).toMatchObject([
      {
        name: "Jive Observability",
        tags: ["ns:prod", "jive-observability"],
        refresh_interval_seconds: 60,
      },
    ]);

    expect(await call("dashboards:get", { id: created.id })).toMatchObject({
      status: "found",
      resource: { id: created.id, name: "Jive Observability", version: 1, url: `${APP}/dashboards/dash_2` },
    });
    expect(await call("dashboards:get", { id: "staging/dash_2" })).toEqual({ status: "missing" });
    expect(await call("dashboards:list", { parent: { namespace: "prod" } })).toMatchObject({
      status: "listed",
      resources: [{ id: created.id, name: "Jive Observability" }],
    });
    expect(await call("dashboards:list", { parent: { namespace: "staging" } })).toEqual({ status: "listed", resources: [] });

    const updated = dashboardIn(await call("dashboards:update", { id: created.id, changes: { name: "Jive Observability v2", expectedVersion: 1 } }));
    expect(updated.version).toBe(2);
    expect(await call("dashboards:update", { id: created.id, changes: { name: "Stale write", expectedVersion: 1 } })).toEqual({
      status: "refused",
      reason: "The Maple dashboard version changed concurrently; reload and retry.",
    });

    expect(await call("dashboards:remove", { id: created.id })).toEqual({ status: "removed" });
    expect(await call("dashboards:get", { id: created.id })).toEqual({ status: "missing" });
  });

  test("encode and decode display_type on PromQL widgets across create and get", async () => {
    const p95Query = 'histogram_quantile(0.95, sum by (le, step) (sum_over_time(ci_step_duration_bucket{service_name="prod"}[$__range])))';
    const avgQuery = [
      'sum by (step) (sum_over_time(ci_step_duration_sum{service_name="prod"}[$__range]))',
      'sum by (step) (sum_over_time(ci_step_duration_count{service_name="prod"}[$__range]))',
    ].join(" / ");
    const created = dashboardIn(
      await call("dashboards:create", {
        spec: {
          ...SPEC,
          widgets: [
            {
              id: "w-prom-hbar-explicit",
              title: "Hook p95 Duration",
              panelType: "hbar",
              unit: "duration_ms",
              layout: { x: 0, y: 0, w: 6, h: 6 },
              query: {
                kind: "promql",
                query: p95Query,
                legendFormat: "{{step}}",
                displayType: "hbar",
              },
            },
            {
              id: "w-prom-hbar-default",
              title: "Hook Avg Duration",
              panelType: "hbar",
              unit: "duration_ms",
              layout: { x: 6, y: 0, w: 6, h: 6 },
              query: {
                kind: "promql",
                query: avgQuery,
                legendFormat: "{{step}}",
              },
            },
          ],
        },
      }),
    );
    expect(maple.bodies("POST", "/v2/dashboards")).toMatchObject([
      {
        widgets: [
          {
            id: "w-prom-hbar-explicit",
            visualization: "hbar",
            data_source: { kind: "promql", display_type: "hbar" },
          },
          {
            id: "w-prom-hbar-default",
            visualization: "hbar",
            data_source: { kind: "promql", display_type: "hbar" },
          },
        ],
      },
    ]);
    expect(await call("dashboards:get", { id: created.id })).toMatchObject({
      status: "found",
      resource: {
        widgets: [
          { id: "w-prom-hbar-explicit", panelType: "hbar", query: { kind: "promql", displayType: "hbar" } },
          { id: "w-prom-hbar-default", panelType: "hbar", query: { kind: "promql", displayType: "hbar" } },
        ],
      },
    });
  });

  test("refuse empty names or invalid widget queries before calling Maple", async () => {
    expect(await call("dashboards:create", { spec: { ...SPEC, name: "   " } })).toEqual({
      status: "refused",
      reason: "Maple dashboard name must be non-empty.",
    });
    expect(
      await call("dashboards:create", {
        spec: {
          ...SPEC,
          widgets: [{ id: "w-bad", title: "Bad", panelType: "line", layout: { x: 0, y: 0, w: 6, h: 6 }, query: { kind: "promql", query: "  " } }],
        },
      }),
    ).toEqual({
      status: "refused",
      reason: 'PromQL widget "w-bad" requires a non-empty query.',
    });
    expect(maple.seen).toEqual([]);
  });

  test("resolve <namespace>/<name-or-id> to bare Maple dashboard IDs and accept bare IDs within reach", async () => {
    const created = dashboardIn(await call("dashboards:create", { spec: { ...SPEC, name: "ops-overview" } }));
    maple.seen = [];

    expect(await call("dashboards:resolve", { name: created.id })).toEqual({ status: "resolved", immutableId: created.immutableId });
    expect(created.immutableId.includes("/")).toBe(false);
    expect(await call("dashboards:resolve", { name: "prod/ops-overview" })).toEqual({ status: "resolved", immutableId: created.immutableId });
    expect(await call("dashboards:resolve", { name: `staging/${created.immutableId}` })).toEqual({ status: "not_found" });
    expect(await call("dashboards:resolve", { name: "prod/missing-dashboard" })).toEqual({ status: "not_found" });

    // Bare dashboard ID works directly on get, update, and remove.
    expect(await call("dashboards:get", { id: created.immutableId })).toMatchObject({
      status: "found",
      resource: { id: created.id, immutableId: created.immutableId, namespace: "prod" },
    });
    expect(await call("dashboards:update", { id: created.immutableId, changes: { name: "ops-overview-v2", expectedVersion: 1 } })).toMatchObject({
      status: "ready",
      resource: { id: created.id, immutableId: created.immutableId, name: "ops-overview-v2", version: 2 },
    });
    expect(await call("dashboards:remove", { id: created.immutableId })).toEqual({ status: "removed" });
    expect(await call("dashboards:get", { id: created.immutableId })).toEqual({ status: "missing" });
  });

  test("refuse bare dashboard IDs whose ns:<namespace> tag is outside the connection's reach or missing", async () => {
    const staging = dashboardIn(await call("dashboards:create", { spec: { ...SPEC, namespace: "staging", name: "staging-board" } }));
    const prodOnly = connectedAs(await connectWithReach(["prod"]));
    const callProdOnly = (name: string, args: Args) => run(name, { connection: prodOnly, organization: ORG, ...args });
    maple.seen = [];

    expect(await callProdOnly("dashboards:resolve", { name: `staging/${staging.immutableId}` })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(maple.seen).toEqual([]);

    expect(await callProdOnly("dashboards:get", { id: staging.immutableId })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(await callProdOnly("dashboards:update", { id: staging.immutableId, changes: { name: "Hijack" } })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(await callProdOnly("dashboards:remove", { id: staging.immutableId })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining('doesn\'t reach "staging"'),
    });
    expect(maple.seen.every(({ method, path }) => method === "GET" && path === `/v2/dashboards/${staging.immutableId}`)).toBe(true);

    const untagged = { ...Option.getOrThrow(Option.fromUndefinedOr(maple.dashboards.get(staging.immutableId))), id: "dash_untagged", tags: ["ops"] };
    maple.dashboards.set("dash_untagged", untagged);
    expect(await call("dashboards:get", { id: "dash_untagged" })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("no namespace tag"),
    });
  });

  test("decode v2 dashboard public IDs to raw UUIDs in web URLs while keeping v2 public IDs for API calls", async () => {
    const publicId = "dash_miazoavsuR2u3ZQ2WYTADC";
    const expectedUrl = `${APP}/dashboards/6a208bf8-a5d0-46bd-b6c8-55f8e786ece7`;
    const baseDashboard = {
      id: publicId,
      object: "dashboard",
      name: "Encoded Dashboard",
      ...wire('{"description":null,"refresh_interval_seconds":null}'),
      tags: ["ns:prod"],
      time_range: { type: "relative", value: "24h" },
      sections: [],
      variables: [],
      widgets: [],
      version: 1,
    };
    maple.answers.set("POST /v2/dashboards", () => {
      maple.dashboards.set(publicId, baseDashboard);
      return Response.json(baseDashboard);
    });

    expect(await call("dashboards:create", { spec: SPEC })).toMatchObject({
      status: "ready",
      resource: { id: `prod/${publicId}`, immutableId: publicId, url: expectedUrl },
    });
    expect(await call("dashboards:get", { id: `prod/${publicId}` })).toMatchObject({
      status: "found",
      resource: { id: `prod/${publicId}`, immutableId: publicId, url: expectedUrl },
    });
    expect(await call("dashboards:list", { parent: { namespace: "prod" } })).toMatchObject({
      status: "listed",
      resources: [{ id: `prod/${publicId}`, immutableId: publicId, url: expectedUrl }],
    });
    expect(await call("dashboards:update", { id: `prod/${publicId}`, changes: { name: "Renamed Dashboard", expectedVersion: 1 } })).toMatchObject({
      status: "ready",
      resource: { id: `prod/${publicId}`, immutableId: publicId, name: "Renamed Dashboard", version: 2, url: expectedUrl },
    });
    expect(maple.sent("PATCH", `/v2/dashboards/${publicId}`)).toHaveLength(1);
  });
});
