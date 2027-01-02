import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { Effect, Option, Result, Schema, pipe } from "effect";
import type { SystemCtx } from "jive-abstract-connector";
import { credentialFor } from "../src/credential";
import { mapleSystem } from "../src/component/maple/system";
import { MAPLE_REGIONS, type MapleRegion } from "../src/regions";
import { API_KEY, APP, FakeMaple, SOURCE_SECRET, wire } from "./fake-maple";

/** Maple's code without the ownership checks in front of it, for what they don't show: the sealed text, and the region a call goes to. */

let maple = new FakeMaple();
let regions: Array<MapleRegion> = [];
beforeEach(() => {
  maple = new FakeMaple();
  regions = [];
});
afterEach(() => maple.stop());

const system = (defaultRegion: MapleRegion = "us") =>
  mapleSystem({
    defaultRegion: () => defaultRegion,
    addressesFor: (region) => {
      regions.push(region);
      return { api: maple.address, app: APP, ingest: maple.address };
    },
  });
const run = async <A, E>(effect: Effect.Effect<A, E>): Promise<unknown> => {
  const result = await Effect.runPromise(pipe(effect, Effect.result));
  return Result.isFailure(result) ? { failed: result.failure } : result.success;
};
const METRIC = { provider: "observability", resourceType: "metric" };
const MONITOR = { provider: "observability", resourceType: "monitor" };
const LOG = { provider: "observability", resourceType: "log" };
const DASHBOARD = { provider: "observability", resourceType: "dashboard" };
const signIn = (blob: string, requested = [METRIC, MONITOR, LOG, DASHBOARD], defaultRegion: MapleRegion = "us") =>
  run(system(defaultRegion).exchange({ blob, requested, organization: "org", maybeMethod: Option.none() }));

const notCalled = async () => {
  throw new Error("this connector's code calls no function of its component");
};
const ctx: SystemCtx = { runQuery: notCalled, runMutation: notCalled, runAction: notCalled };
/** What the component passes with every call, for a connection that sealed that text. */
const callWith = (blob = '{"region":"us","apiKey":"key","sourceId":null,"sourceSecret":null}', reach: ReadonlyArray<string> = ["*"]) => ({
  token: system().tokenOf(blob),
  ctx,
  connection: "conn-1",
  organization: "org",
  reach,
});

describe("what the checks in front would refuse too", () => {
  test("a bare monitor or dashboard ID outside connection reach is refused", async () => {
    maple.rules.set("alrt_9", {
      id: "alrt_9",
      object: "alert_rule",
      name: "staging-rule",
      notes: "",
      enabled: true,
      severity: "warning",
      tags: ["ns:staging"],
      signal_type: "raw_query",
      comparator: "gt",
      threshold: 1,
      window_minutes: 5,
      raw_query_sql: "SELECT 1",
      ...wire('{"query_builder_draft":null,"last_evaluated_at":null}'),
    });
    maple.dashboards.set("dash_9", {
      id: "dash_9",
      object: "dashboard",
      name: "staging-dash",
      ...wire('{"description":null,"refresh_interval_seconds":null}'),
      tags: ["ns:staging"],
      time_range: { type: "relative", value: "24h" },
      sections: [],
      variables: [],
      widgets: [],
      version: 1,
    });
    const narrow = callWith('{"region":"us","apiKey":"key","sourceId":null,"sourceSecret":null}', ["prod"]);
    expect(await run(system().resources.monitor.get({ ...narrow, id: "alrt_9", parts: {} }))).toMatchObject({
      failed: { message: 'the connection doesn\'t reach "staging"' },
    });
    expect(await run(system().resources.dashboard.get({ ...narrow, id: "dash_9", parts: {} }))).toMatchObject({
      failed: { message: 'the connection doesn\'t reach "staging"' },
    });
  });

  test("a service without a name is no log stream", async () => {
    maple.answers.set("POST /v2/logs/breakdown", () =>
      Response.json({
        data: [
          { name: " ", value: 3 },
          { name: "worker", value: 45 },
        ],
      }),
    );
    expect(await run(system().resources.log.list({ ...callWith(), parent: { namespace: "prod" } }))).toEqual([
      { id: "prod/worker", namespace: "prod", stream: "worker" },
    ]);
  });
});

describe("the text a connection seals", () => {
  test("holds the region, the API key, and the source with its secret, in that order", async () => {
    expect(await signIn('{"deviceCode":"dev","region":"eu"}')).toEqual({
      credential: {
        blob: `{"region":"eu","apiKey":"${API_KEY}","sourceId":"src_1","sourceSecret":"${SOURCE_SECRET}"}`,
        maybeExpiresAt: Option.some(expect.any(Number)),
        refreshable: false,
      },
      account: { id: "org_maple_1", name: "Acme Observability" },
      covers: [METRIC, MONITOR, LOG, DASHBOARD],
    });
    expect(regions).toEqual(["eu"]);
  });

  test("says that there is no source, where there is none", async () => {
    expect(await signIn('{"deviceCode":"dev"}', [MONITOR], "eu")).toMatchObject({
      credential: { blob: `{"region":"eu","apiKey":"${API_KEY}","sourceId":null,"sourceSecret":null}` },
      covers: [MONITOR, DASHBOARD],
    });
    expect(regions).toEqual(["eu"]);
  });

  interface Stored {
    readonly name: string;
    readonly blob: string;
    readonly secrets: Array<string>;
    readonly ended: Array<string>;
    readonly region: MapleRegion;
  }
  const stored: ReadonlyArray<Stored> = [
    {
      name: "with a source",
      blob: '{"region":"eu","apiKey":"key","sourceId":"src_7","sourceSecret":"secret"}',
      secrets: ["key", "secret"],
      ended: ["/v2/sources/src_7", "/api/auth/cli/session"],
      region: "eu",
    },
    {
      name: "without a source",
      blob: '{"region":"us","apiKey":"key","sourceId":null,"sourceSecret":null}',
      secrets: ["key"],
      ended: ["/api/auth/cli/session"],
      region: "us",
    },
    {
      name: "with an empty source",
      blob: '{"region":"us","apiKey":"key","sourceId":"","sourceSecret":""}',
      secrets: ["key"],
      ended: ["/api/auth/cli/session"],
      region: "us",
    },
    { name: "that isn't one", blob: '{"apiKey":"key"}', secrets: [], ended: [], region: "us" },
  ];
  test.each(stored)("is read $name", async ({ blob, secrets, ended, region }) => {
    const connector = system();
    const token = connector.tokenOf(blob);
    expect(connector.secretsOf(token)).toEqual(secrets);
    await run(connector.end({ token }));
    expect(maple.seen.map(({ path }) => path)).toEqual(ended);
    expect(regions).toEqual([region]);
  });

  test("ingests nothing without the source's secret", async () => {
    const connector = system();
    for (const sourceSecret of ["null", '""']) {
      const input = callWith(`{"region":"us","apiKey":"key","sourceId":"src_7","sourceSecret":${sourceSecret}}`);
      const failed = expect.objectContaining({
        message: "This Maple connection has no managed OTLP source secret; reconnect with metric or log ingest enabled.",
      });
      const metric = { ...input, id: "prod/a", parts: { namespace: "prod", name: "a" } };
      expect(await run(connector.resources.metric.ingest({ ...metric, samples: [] }))).toEqual({ failed });
      expect(await run(connector.resources.metric.ingestBatch({ ...metric, metrics: [] }))).toEqual({ failed });
      expect(await run(connector.resources.log.ingest({ ...input, id: "prod/s", parts: { namespace: "prod", stream: "s" }, entries: [] }))).toEqual({ failed });
    }
    expect(maple.seen).toEqual([]);
  });

  test("is never renewed", async () => {
    expect(await run(system().refresh({ blob: "" }))).toMatchObject({
      failed: { message: "Maple API keys expire after 90 days and cannot be refreshed; sign in again." },
    });
  });
});

describe("starting a device sign-in", () => {
  const GRANT = { deviceCode: "dev", userCode: "MAPLE-1", verificationUri: `${APP}/cli/device`, expiresIn: 600 };
  const start = async (changes: Readonly<Record<string, unknown>>) => {
    maple.answers.set("POST /api/auth/cli/device", () => Response.json({ ...GRANT, ...changes }));
    return await run(system().startDevice("us"));
  };

  test("polls every five seconds when Maple names no interval", async () => {
    const before = Date.now();
    const started = await start({});
    expect(started).toEqual({
      deviceCode: "dev",
      userCode: "MAPLE-1",
      intervalMs: 5000,
      expiresAt: expect.any(Number),
      maybeVerificationUrl: Option.some(`${APP}/cli/device`),
      maybeVerificationUrlComplete: Option.none(),
    });
    const { expiresAt } = Schema.decodeUnknownSync(Schema.Struct({ expiresAt: Schema.Number }))(started);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 600_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
  });

  test.each([
    { interval: 1, expiresIn: 1 },
    { interval: 900, expiresIn: 1800 },
  ])("takes every $interval seconds for $expiresIn", async ({ interval, expiresIn }) => {
    expect(await start({ interval, expiresIn })).toMatchObject({ intervalMs: interval * 1000 });
  });

  test.each([
    { name: "a device code with a space", changes: { deviceCode: "a b" } },
    { name: "an empty device code", changes: { deviceCode: "" } },
    { name: "a code nobody can type", changes: { userCode: "MAPLE 1" } },
    { name: "an empty code", changes: { userCode: "" } },
    { name: "an interval of nothing", changes: { interval: 0 } },
    { name: "an interval over fifteen minutes", changes: { interval: 901 } },
    { name: "an interval of part of a second", changes: { interval: 1.5 } },
    { name: "no time to approve", changes: { expiresIn: 0 } },
    { name: "over half an hour to approve", changes: { expiresIn: 1801 } },
    { name: "part of a second to approve", changes: { expiresIn: 1.5 } },
  ])("refuses $name", async ({ changes }) => {
    expect(await start(changes)).toMatchObject({ failed: { message: "Maple returned an invalid device sign-in", maybeCode: Option.some("mapleUnusable") } });
  });

  test("says why Maple didn't start one", async () => {
    expect(await start(wire('{"userCode":null}'))).toMatchObject({ failed: { maybeCode: Option.some("mapleUnusable") } });
    maple.answers.set("POST /api/auth/cli/device", () => Response.json({}, { status: 403 }));
    expect(await run(system().startDevice("us"))).toMatchObject({ failed: { maybeCode: Option.some("signInRefused") } });
  });
});

describe("the hosts of a region", () => {
  test.each([
    { name: "the US by default", region: "", host: MAPLE_REGIONS.us.api },
    { name: "the EU when the component is set to it", region: " EU ", host: MAPLE_REGIONS.eu.api },
  ])("are those of $name", async ({ region, host }) => {
    const { startMapleDevice, configuredMapleRegion } = await import("../src/component/connector");
    process.env["MAPLE_REGION"] = region;
    const asked: Array<string> = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...call: Parameters<typeof fetch>) => {
          asked.push(new Request(...call).url);
          throw new Error("the tests reach nothing outside this machine");
        },
        { preconnect: () => {} },
      ),
    );
    try {
      expect(await run(startMapleDevice(configuredMapleRegion()))).toMatchObject({
        failed: { message: "Maple didn't answer POST /api/auth/cli/device", maybeCode: Option.some("mapleUnusable") },
      });
    } finally {
      fetchSpy.mockRestore();
      delete process.env["MAPLE_REGION"];
    }
    expect(asked).toEqual([`${host}/api/auth/cli/device`]);
  });

  test("are none for a region Maple hasn't", async () => {
    const { configuredMapleRegion } = await import("../src/component/connector");
    process.env["MAPLE_REGION"] = "mars";
    try {
      expect(configuredMapleRegion).toThrow('MAPLE_REGION must be "us" or "eu", got "mars"');
    } finally {
      delete process.env["MAPLE_REGION"];
    }
    expect(configuredMapleRegion()).toBe("us");
  });
});

test("Maple silent for 20 seconds didn't answer", async () => {
  const { promise: asked, resolve: ask } = Promise.withResolvers<void>();
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => {
        ask();
        return new Promise<Response>(() => {});
      },
      { preconnect: () => {} },
    ),
  );
  jest.useFakeTimers();
  try {
    const answer = run(system().startDevice("us"));
    await asked;
    jest.advanceTimersByTime(20_000);
    expect(await answer).toMatchObject({ failed: { message: "Maple didn't answer POST /api/auth/cli/device" } });
  } finally {
    jest.useRealTimers();
    fetchSpy.mockRestore();
  }
});

test.each([
  { status: 401, failed: { _tag: "SignInExpired" } },
  { status: 429, failed: { _tag: "SystemFailure", message: "listing Maple log streams: Maple answered HTTP 429 (retry after 17s)" } },
])("preserve HTTP $status when the error body stalls after the headers", async ({ status, failed }) => {
  const { promise: reading, resolve: read } = Promise.withResolvers<void>();
  const response = new Response("", { status, headers: { "retry-after": "17" } });
  const body = spyOn(response, "arrayBuffer").mockImplementation(() => {
    read();
    return new Promise<ArrayBuffer>(() => {});
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => response, { preconnect: () => {} }));
  jest.useFakeTimers();
  try {
    const answer = run(system().resources.log.list({ ...callWith(), parent: { namespace: "prod" } }));
    await reading;
    jest.advanceTimersByTime(20_000);
    expect(await answer).toMatchObject({ failed });
  } finally {
    jest.useRealTimers();
    fetchSpy.mockRestore();
    body.mockRestore();
  }
});

test("what is asked of a person names what the resources checked can do", () => {
  const { system: name, credentialFor: asked } = system();
  expect(name).toBe("maple");
  expect(asked({ requested: [LOG], maybeMethod: Option.none() })).toEqual(credentialFor({ requested: [LOG] }));
});
