import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { DEFAULT_CONNECTION_OPTION_ID, runConnectorConformance, type ConformanceAccountKind } from "jive-abstract-connector";
import { blobOfDeviceSignIn } from "../src/component/maple/signIn";
import schema from "../src/component/schema";
import { API_KEY, FakeMaple, SOURCE_SECRET } from "./fake-maple";

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/logs.ts": () => import("../src/component/logs"),
};

const organization = "acme-org";
const requested = [{ provider: "observability", resourceType: "log" }];
const deviceCode = "dev_code_direct";
const replacementCode = "dev_code_reconnect";
const replacementKey = "maple_ak_replacement_123";
const breakdown = "/v2/logs/breakdown";
const streams = (name: string) => () => Response.json({ data: [{ name, value: 1 }] });
const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.NonEmptyString }));
const action = (name: string) => makeFunctionReference<"action", Record<string, unknown>, unknown>(name);

test.each([
  { name: "CLI API key", secret: API_KEY },
  { name: "managed source secret", secret: SOURCE_SECRET },
])("Maple organization lifecycle rejects a log stream containing the $name", async ({ secret }) => {
  const environment = ["CONNECTION_KEY", "MAPLE_REGION", "MAPLE_API_URL", "MAPLE_APP_URL", "MAPLE_INGEST_URL"];
  const before = environment.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
  const maple = new FakeMaple();
  try {
    process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(21)))}`;
    process.env["MAPLE_REGION"] = "us";
    process.env["MAPLE_API_URL"] = maple.address;
    process.env["MAPLE_APP_URL"] = maple.address;
    process.env["MAPLE_INGEST_URL"] = maple.address;
    maple.answers.set(`POST ${breakdown}`, streams("api-gateway"));

    const t = convexTest(schema, modules);
    const storedRows = () => t.run(({ db }) => db.query("connections").withIndex("by_creation_time").take(2));
    const listIn =
      (namespace: string): ConformanceAccountKind["callProtectedResource"] =>
      ({ connection, organization }) =>
        t.action(action("logs:list"), { connection, organization, parent: { namespace } });
    const list = listIn("prod");
    const listed = { status: "listed", resources: [{ id: "prod/api-gateway", namespace: "prod", stream: "api-gateway" }] };
    const connect = async (code: string) => {
      const reply = await t.action(action("connection:connect"), {
        organization,
        method: DEFAULT_CONNECTION_OPTION_ID,
        reach: ["prod"],
        requested,
        blob: blobOfDeviceSignIn({ deviceCode: code, region: "us" }),
      });
      return connected(reply).connection;
    };
    const restore = async () => {
      maple.answers.set(`POST ${breakdown}`, streams("api-gateway"));
    };
    const failures: Array<number> = [];
    const rejectRead = (status: number) => async () => {
      maple.answers.set(`POST ${breakdown}`, () => {
        failures.push(status);
        return Response.json({}, { status });
      });
    };
    const cleanup = () =>
      maple.seen
        .filter(({ method }) => method === "DELETE")
        .map(({ path, headers }) => ({ path, authorization: Option.fromUndefinedOr(headers["authorization"]) }));
    const revoked = (id: string, key: string) => [
      { path: `/v2/sources/${id}`, authorization: Option.some(`Bearer ${key}`) },
      { path: "/api/auth/cli/session", authorization: Option.some(`Bearer ${key}`) },
    ];

    const report = await Effect.runPromise(
      runConnectorConformance({
        backend: {
          action: t.action.bind(t),
          mutation: t.mutation.bind(t),
          query: t.query.bind(t),
          maybeStoredRows: Option.some(async () => {
            const rows = await storedRows();
            expect(rows).toHaveLength(1);
            return rows;
          }),
        },
        httpCallCount: () => maple.seen.length,
        secrets: () => [API_KEY, SOURCE_SECRET, deviceCode, replacementKey, "maple_src_secret_src_2", replacementCode],
        accountKinds: [
          {
            kind: "organization",
            method: DEFAULT_CONNECTION_OPTION_ID,
            organization,
            otherOrganization: "other-org",
            requested,
            connect: async () => {
              const connection = await connect(deviceCode);
              expect(maple.sources).toEqual(["src_1"]);
              return connection;
            },
            callProtectedResource: async (input) => {
              const reply = await list(input);
              expect(reply).toMatchObject({ status: "refused" });
              return reply;
            },
            maybeOutOfReachCall: Option.some(listIn("staging")),
            verifyAuthorizedCall: async (input) => {
              const reply = await list(input);
              expect(reply).toEqual(listed);
              expect(maple.bodies("POST", breakdown)).toMatchObject([{ filters: { service_namespace: "prod" } }]);
              return reply;
            },
            maybeSecretLeakCheck: Option.some({
              triggerLeak: async () => {
                maple.answers.set(`POST ${breakdown}`, streams(`api-${secret}`));
              },
              restore,
            }),
            maybeSetupStep: Option.none(),
            maybeExpiryFlow: Option.some({
              nonExpiryErrors: [403, 429, 503].map((status) => ({ name: `HTTP ${status}`, trigger: rejectRead(status), restore })),
              triggerExpiry: rejectRead(401),
              restoreAfterExpiry: restore,
              reconnect: async () => {
                expect(failures).toEqual([403, 429, 503, 401]);
                const reads = maple.sent("POST", breakdown);
                expect(reads).toHaveLength(2 + failures.length);
                for (const read of reads) expect(Option.fromUndefinedOr(read.headers["authorization"])).toEqual(Option.some(`Bearer ${API_KEY}`));
                const previous = Option.getOrThrow(Arr.head(await storedRows()));
                expect(Option.fromUndefinedOr(previous.signInExpired)).toEqual(Option.some(true));
                maple.polls = [{ kind: "complete", token: replacementKey }];
                const connection = await connect(replacementCode);
                expect(connection).toBe(previous._id);
                expect(await storedRows()).toHaveLength(1);
                expect(maple.sources).toEqual(["src_1", "src_2"]);
                expect(cleanup()).toEqual(revoked("src_1", API_KEY));
                expect(await list({ connection, organization })).toEqual(listed);
                const read = Option.getOrThrow(Arr.last(maple.sent("POST", breakdown)));
                expect(Option.fromUndefinedOr(read.headers["authorization"])).toEqual(Option.some(`Bearer ${replacementKey}`));
                return connection;
              },
            }),
            maybeVerifyDisconnected: Option.some(async () => {
              expect(await storedRows()).toEqual([]);
              expect(maple.sent("POST", breakdown)).toHaveLength(3 + failures.length);
              expect(cleanup()).toEqual([...revoked("src_1", API_KEY), ...revoked("src_2", replacementKey)]);
            }),
          },
        ],
      }),
    );
    expect(report).toEqual({ resourceTypesCount: 4, schemaProviders: ["observability"], verifiedAccountKinds: ["organization"] });
  } finally {
    for (const { name, maybeValue } of before) {
      if (Option.isNone(maybeValue)) delete process.env[name];
      else process.env[name] = maybeValue.value;
    }
    await maple.stop();
  }
});
