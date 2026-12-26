import { Clock, Effect, Option, Schema, pipe } from "effect";
import { needsIngestSource, resourcesCoveredBy, type RequestedResource } from "../../credential";
import { DEFAULT_MAPLE_REGION, parseMapleRegion, type MapleRegion } from "../../regions";
import { decoded, succeeded, unexpected } from "./answers";
import { MapleFailure, REFUSALS } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";

/** Maple CLI API keys expire after 90 days and cannot be refreshed. */
export const MAPLE_TOKEN_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

const DEVICE_INTERVAL_SECONDS = 5;
const LONGEST_DEVICE_SECONDS = 1800;
const DEVICE_CODE_PATTERN = /^[\x21-\x7e]{1,1024}$/;
const USER_CODE_PATTERN = /^[A-Za-z0-9-]{1,32}$/;

const EMPTY_TOKEN: MapleToken = {
  region: DEFAULT_MAPLE_REGION,
  apiKey: "",
  sourceId: null,
  sourceSecret: null,
};

const ConnectBlob = Schema.fromJsonString(Schema.Struct({
  deviceCode: Schema.NonEmptyString,
  region: Schema.optionalKey(Schema.Literals(["us", "eu"])),
}));

const StoredToken = Schema.fromJsonString(Schema.Struct({
  region: Schema.Literals(["us", "eu"]),
  apiKey: Schema.String,
  sourceId: Schema.NullOr(Schema.String),
  sourceSecret: Schema.NullOr(Schema.String),
}));

/** CamelCase response of `POST /api/auth/cli/device`. */
const DeviceStartResponse = Schema.fromJsonString(Schema.Struct({
  deviceCode: Schema.String,
  userCode: Schema.String,
  verificationUri: Schema.String,
  verificationUriComplete: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expiresIn: Schema.Number,
  interval: Schema.optionalKey(Schema.Number),
}));

/** CamelCase HTTP 200 response of `POST /api/auth/cli/device/token`. */
const DevicePollResponse = Schema.fromJsonString(Schema.Union([
  Schema.Struct({
    status: Schema.Literal("pending"),
    interval: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    status: Schema.Literal("complete"),
    token: Schema.NonEmptyString,
    orgId: Schema.String,
    userId: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal("denied") }),
  Schema.Struct({ status: Schema.Literal("expired") }),
]));

/** CamelCase response of `GET /api/auth/session`. */
const SessionResponse = Schema.fromJsonString(Schema.Struct({
  orgId: Schema.String,
  userId: Schema.String,
  roles: Schema.Array(Schema.String),
  permissions: Schema.Array(Schema.String),
  namespaces: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  authMode: Schema.optionalKey(Schema.String),
  scopes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
}));

/** Snake_case response of `GET /v2/organization`. */
const OrganizationResponse = Schema.fromJsonString(Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  slug: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));

/** Snake_case response of `POST /v2/sources`. */
const CreatedSourceResponse = Schema.fromJsonString(Schema.Struct({
  id: Schema.NonEmptyString,
  secret: Schema.NonEmptyString,
}));

export const blobOfDeviceSignIn = (input: { readonly deviceCode: string; readonly region: MapleRegion }): string =>
  JSON.stringify(input);

export const regionOfBlob = (blob: string, fallback: MapleRegion): MapleRegion => {
  const maybeConnect = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isSome(maybeConnect) && maybeConnect.value.region !== undefined) return maybeConnect.value.region;
  const maybeStored = Schema.decodeUnknownOption(StoredToken)(blob);
  if (Option.isSome(maybeStored)) return maybeStored.value.region;
  return Option.getOrElse(parseMapleRegion(fallback), () => DEFAULT_MAPLE_REGION);
};

export const tokenOf = (blob: string): MapleToken =>
  pipe(
    Schema.decodeUnknownOption(StoredToken)(blob),
    Option.getOrElse(() => EMPTY_TOKEN),
  );

/** Returns every secret held in the token so `jive-abstract-connector` scrubs both from any failure message. */
export const secretsOf = ({ apiKey, sourceSecret }: MapleToken): ReadonlyArray<string> =>
  [apiKey, sourceSecret].filter((value): value is string => value !== null && value !== "");

/** Starts Maple's CLI device authorization flow (`POST /api/auth/cli/device`). */
export function* startDevice(): Effect.fn.Return<{
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly verificationUrlComplete: string | null;
  readonly expiresAt: number;
  readonly intervalMs: number;
}, MapleFailure, MapleHttp> {
  const doing = "starting the Maple sign-in";
  const http = yield* MapleHttp;
  const startedAt = yield* Clock.currentTimeMillis;
  const answer = yield* http.auth({ method: "POST", path: ["cli", "device"], body: { deviceName: "Jive" } });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing, code: "signInRefused" });
  const grant = yield* decoded({ schema: DeviceStartResponse, answer, doing, code: "mapleUnusable" });
  const interval = grant.interval ?? DEVICE_INTERVAL_SECONDS;
  if (
    !DEVICE_CODE_PATTERN.test(grant.deviceCode)
    || !USER_CODE_PATTERN.test(grant.userCode)
    || !Number.isSafeInteger(interval) || interval < 1 || interval > 900
    || !Number.isSafeInteger(grant.expiresIn) || grant.expiresIn < 1 || grant.expiresIn > LONGEST_DEVICE_SECONDS
  ) {
    return yield* new MapleFailure({ message: "Maple returned an invalid device sign-in", code: "mapleUnusable" });
  }
  return {
    deviceCode: grant.deviceCode,
    userCode: grant.userCode,
    verificationUrl: grant.verificationUri,
    verificationUrlComplete: grant.verificationUriComplete ?? null,
    expiresAt: startedAt + grant.expiresIn * 1000,
    intervalMs: interval * 1000,
  };
}

/** Deletes a managed OTLP token source if one was created, ignoring 404 (already deleted). */
function* deleteManagedSource(apiKey: string, sourceId: string): Effect.fn.Return<void, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const answer = yield* http.api({ apiKey, method: "DELETE", path: ["sources", sourceId] });
  if (succeeded(answer) || answer.status === 404) return;
  return yield* unexpected({ answer, doing: "deleting the managed Maple OTLP source" });
}

/** Revokes the CLI API key session (`DELETE /api/auth/cli/session`), ignoring 401/404 if already ended. */
function* revokeCliSession(apiKey: string): Effect.fn.Return<void, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const answer = yield* http.auth({ method: "DELETE", path: ["cli", "session"], apiKey });
  if (succeeded(answer) || answer.status === 404 || answer.status === 401) return;
  return yield* unexpected({ answer, doing: "ending the Maple CLI session" });
}

/**
 * Ends a connected Maple session: best-effort deletes the managed OTLP source (ignoring 404), then
 * revokes the CLI session key.
 */
export function* endToken(token: MapleToken): Effect.fn.Return<void, MapleFailure, MapleHttp> {
  if (token.sourceId !== null && token.sourceId !== "") {
    yield* Effect.ignore(Effect.gen(() => deleteManagedSource(token.apiKey, token.sourceId!)));
  }
  if (token.apiKey !== "") {
    yield* revokeCliSession(token.apiKey);
  }
}

/**
 * Polls Maple's device token endpoint, validates session permissions and organization identity,
 * optionally provisions one reusable private OTLP token source for metric/log ingestion, and rolls
 * back any created source + CLI session on every failure path.
 */
export function* exchange({
  blob,
  requested,
  defaultRegion,
}: {
  readonly blob: string;
  readonly requested: ReadonlyArray<RequestedResource>;
  readonly defaultRegion: MapleRegion;
}): Effect.fn.Return<{
  readonly credential: { readonly blob: string; readonly maybeExpiresAt: Option.Option<number>; readonly refreshable: false };
  readonly account: { readonly id: string; readonly name: string };
  readonly covers: ReadonlyArray<RequestedResource>;
}, MapleFailure, MapleHttp> {
  const maybeBrought = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isNone(maybeBrought)) {
    return yield* new MapleFailure({ message: REFUSALS.notASignIn, code: "notASignIn" });
  }
  const region = maybeBrought.value.region ?? defaultRegion;
  const http = yield* MapleHttp;
  const polledAt = yield* Clock.currentTimeMillis;

  const pollAnswer = yield* http.auth({
    method: "POST",
    path: ["cli", "device", "token"],
    body: { deviceCode: maybeBrought.value.deviceCode },
  });
  if (pollAnswer.status === 429) {
    return yield* new MapleFailure({ message: REFUSALS.slowDown, code: "slowDown" });
  }
  if (!succeeded(pollAnswer)) {
    return yield* unexpected({ answer: pollAnswer, doing: "polling Maple sign-in", code: "signInRefused" });
  }
  const poll = yield* decoded({
    schema: DevicePollResponse,
    answer: pollAnswer,
    doing: "polling Maple sign-in",
    code: "mapleUnusable",
  });
  if (poll.status === "pending") return yield* new MapleFailure({ message: REFUSALS.pending, code: "pending" });
  if (poll.status === "denied") return yield* new MapleFailure({ message: REFUSALS.denied, code: "denied" });
  if (poll.status === "expired") return yield* new MapleFailure({ message: REFUSALS.expired, code: "expired" });

  const apiKey = poll.token;
  let createdSourceId: string | null = null;

  const cleanup = Effect.gen(function* () {
    if (createdSourceId !== null) {
      yield* Effect.ignore(Effect.gen(() => deleteManagedSource(apiKey, createdSourceId!)));
    }
    yield* Effect.ignore(Effect.gen(() => revokeCliSession(apiKey)));
  });

  const setup = Effect.gen(function* () {
    // 1. Validate session permissions and reject namespace-limited custom roles.
    const sessionAnswer = yield* http.auth({ method: "GET", path: ["session"], apiKey });
    if (!succeeded(sessionAnswer)) {
      return yield* unexpected({ answer: sessionAnswer, doing: "checking the Maple session", code: "signInRefused" });
    }
    const session = yield* decoded({
      schema: SessionResponse,
      answer: sessionAnswer,
      doing: "checking the Maple session",
      code: "mapleUnusable",
    });
    if (session.namespaces !== undefined && session.namespaces !== null) {
      return yield* new MapleFailure({ message: REFUSALS.namespaceLimited, code: "namespaceLimited" });
    }

    const requiresSource = needsIngestSource(requested);
    const provisionalCovers = resourcesCoveredBy({
      permissions: session.permissions,
      namespaces: session.namespaces,
      hasIngestSource: true,
    });
    const coversAllRequested = requested.every((req) =>
      provisionalCovers.some((cov) => cov.provider === req.provider && cov.resourceType === req.resourceType),
    );
    if (!coversAllRequested) {
      return yield* new MapleFailure({
        message: REFUSALS.insufficientPermissions,
        code: "insufficientPermissions",
      });
    }

    // 2. Provision one reusable private token source when metric or log ingestion is requested.
    let sourceSecret: string | null = null;
    if (requiresSource) {
      const sourceAnswer = yield* http.api({
        apiKey,
        method: "POST",
        path: ["sources"],
        body: {
          name: "Jive observability",
          description: "Managed by jive-connector-maple",
          platform: "opentelemetry",
          allowed_signals: ["metrics", "logs"],
        },
      });
      if (!succeeded(sourceAnswer)) {
        return yield* unexpected({
          answer: sourceAnswer,
          doing: "creating the Maple OTLP source",
          code: "sourceCreationFailed",
        });
      }
      const created = yield* decoded({
        schema: CreatedSourceResponse,
        answer: sourceAnswer,
        doing: "creating the Maple OTLP source",
        code: "sourceCreationFailed",
      });
      createdSourceId = created.id;
      sourceSecret = created.secret;
    }

    // 3. Fetch organization metadata for the connection's account identity.
    // On failure here, rollback deletes any created managed source and revokes the CLI session.
    const orgAnswer = yield* http.api({ apiKey, method: "GET", path: ["organization"] });
    if (!succeeded(orgAnswer)) {
      return yield* unexpected({ answer: orgAnswer, doing: "reading the Maple organization", code: "organizationFailed" });
    }
    const org = yield* decoded({
      schema: OrganizationResponse,
      answer: orgAnswer,
      doing: "reading the Maple organization",
      code: "organizationFailed",
    });
    const accountName = (org.name && org.name.trim() !== "" ? org.name : null)
      ?? (org.slug && org.slug.trim() !== "" ? org.slug : null)
      ?? org.id;

    const covers = resourcesCoveredBy({
      permissions: session.permissions,
      namespaces: session.namespaces,
      hasIngestSource: createdSourceId !== null && sourceSecret !== null,
    });
    const stored: MapleToken = {
      region,
      apiKey,
      sourceId: createdSourceId,
      sourceSecret,
    };
    return {
      credential: {
        blob: JSON.stringify(stored),
        maybeExpiresAt: Option.some(polledAt + MAPLE_TOKEN_LIFETIME_MS),
        refreshable: false as const,
      },
      account: { id: org.id, name: accountName },
      covers,
    };
  });

  return yield* pipe(
    setup,
    Effect.tapError(() => cleanup),
  );
}

/** Maple CLI API keys cannot be refreshed; the user signs in again when one expires. */
export const refresh = (): Effect.Effect<never, MapleFailure> =>
  Effect.fail(new MapleFailure({ message: "Maple API keys expire after 90 days and cannot be refreshed; sign in again." }));
