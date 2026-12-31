import { Clock, Effect, Option, Schema, pipe } from "effect";
import type { DeviceCodeGrant } from "jive-abstract-connector";
import { needsIngestSource, resourcesCoveredBy, type RequestedResource } from "../../credential";
import { DEFAULT_MAPLE_REGION, type MapleRegion } from "../../regions";
import { decoded, succeeded, unexpected } from "./answers";
import { MANAGED_SOURCE_NAME, mapleFailed, refusal, type MapleFailure } from "./failure";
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
  maybeSourceId: Option.none(),
  maybeSourceSecret: Option.none(),
};

const ConnectBlob = Schema.fromJsonString(
  Schema.Struct({
    deviceCode: Schema.NonEmptyString,
    region: Schema.OptionFromOptionalKey(Schema.Literals(["us", "eu"])),
  }),
);

const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    region: Schema.Literals(["us", "eu"]),
    apiKey: Schema.String,
    maybeSourceId: Schema.OptionFromNullOr(Schema.String),
    maybeSourceSecret: Schema.OptionFromNullOr(Schema.String),
  }).pipe(Schema.encodeKeys({ maybeSourceId: "sourceId", maybeSourceSecret: "sourceSecret" })),
);

/** CamelCase response of `POST /api/auth/cli/device`. */
const DeviceStartResponse = Schema.fromJsonString(
  Schema.Struct({
    deviceCode: Schema.String,
    userCode: Schema.String,
    verificationUri: Schema.String,
    verificationUriComplete: Schema.OptionFromOptionalNullOr(Schema.String),
    expiresIn: Schema.Number,
    interval: Schema.OptionFromOptionalKey(Schema.Number),
  }),
);

/** CamelCase HTTP 200 response of `POST /api/auth/cli/device/token`. */
const DevicePollResponse = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      status: Schema.Literal("pending"),
      interval: Schema.OptionFromOptionalKey(Schema.Number),
    }),
    Schema.Struct({
      status: Schema.Literal("complete"),
      token: Schema.NonEmptyString,
      orgId: Schema.String,
      userId: Schema.String,
    }),
    Schema.Struct({ status: Schema.Literal("denied") }),
    Schema.Struct({ status: Schema.Literal("expired") }),
  ]),
);

/** CamelCase response of `GET /api/auth/session`. */
const SessionResponse = Schema.fromJsonString(
  Schema.Struct({
    orgId: Schema.String,
    userId: Schema.String,
    roles: Schema.Array(Schema.String),
    permissions: Schema.Array(Schema.String),
    namespaces: Schema.OptionFromOptionalNullOr(Schema.Array(Schema.String)),
    authMode: Schema.OptionFromOptionalKey(Schema.String),
    scopes: Schema.OptionFromOptionalNullOr(Schema.Array(Schema.String)),
  }),
);

/** Snake_case response of `GET /v2/organization`. */
const OrganizationResponse = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.OptionFromOptionalNullOr(Schema.String),
    slug: Schema.OptionFromOptionalNullOr(Schema.String),
  }),
);

/** Snake_case response of `POST /v2/sources`, decoded id-first so a missing secret still cleans up the created source. */
const CreatedSourceIdResponse = Schema.fromJsonString(Schema.Struct({ id: Schema.NonEmptyString }));
const CreatedSourceSecretResponse = Schema.fromJsonString(Schema.Struct({ secret: Schema.NonEmptyString }));

export const blobOfDeviceSignIn = (input: { readonly deviceCode: string; readonly region: MapleRegion }): string => JSON.stringify(input);

export const regionOfBlob = (blob: string, fallback: MapleRegion): MapleRegion => {
  const maybeAsked = Option.flatMap(Schema.decodeUnknownOption(ConnectBlob)(blob), ({ region }) => region);
  return pipe(
    maybeAsked,
    Option.orElse(() => Option.map(Schema.decodeUnknownOption(StoredToken)(blob), ({ region }) => region)),
    Option.getOrElse(() => fallback),
  );
};

export const tokenOf = (blob: string): MapleToken =>
  pipe(
    Schema.decodeUnknownOption(StoredToken)(blob),
    Option.getOrElse(() => EMPTY_TOKEN),
  );

/** Returns every secret held in the token so `jive-abstract-connector` scrubs both from any failure message. */
export const secretsOf = ({ apiKey, maybeSourceSecret }: MapleToken): ReadonlyArray<string> =>
  [apiKey, ...Option.toArray(maybeSourceSecret)].filter((secret) => secret !== "");

/** Starts Maple's CLI device authorization flow (`POST /api/auth/cli/device`). */
export function* startDevice(): Effect.fn.Return<DeviceCodeGrant, MapleFailure, MapleHttp> {
  const doing = "starting the Maple sign-in";
  const http = yield* MapleHttp;
  const startedAt = yield* Clock.currentTimeMillis;
  const answer = yield* http.device({ path: ["cli", "device"], body: { deviceName: "Jive" } });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing }, Option.some("signInRefused"));
  const grant = yield* decoded({ schema: DeviceStartResponse, answer, doing }, Option.some("mapleUnusable"));
  const interval = Option.getOrElse(grant.interval, () => DEVICE_INTERVAL_SECONDS);
  if (
    !DEVICE_CODE_PATTERN.test(grant.deviceCode) ||
    !USER_CODE_PATTERN.test(grant.userCode) ||
    !Number.isSafeInteger(interval) ||
    interval < 1 ||
    interval > 900 ||
    !Number.isSafeInteger(grant.expiresIn) ||
    grant.expiresIn < 1 ||
    grant.expiresIn > LONGEST_DEVICE_SECONDS
  ) {
    return yield* mapleFailed("Maple returned an invalid device sign-in", Option.some("mapleUnusable"));
  }
  return {
    deviceCode: grant.deviceCode,
    userCode: grant.userCode,
    maybeVerificationUrl: Option.some(grant.verificationUri),
    maybeVerificationUrlComplete: grant.verificationUriComplete,
    expiresAt: startedAt + grant.expiresIn * 1000,
    intervalMs: interval * 1000,
  };
}

/** Deletes a managed OTLP token source if one was created, ignoring 404 (already deleted). */
function* deleteManagedSource(apiKey: string, sourceId: string): Effect.fn.Return<void, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const answer = yield* http.send({ apiKey, method: "DELETE", path: ["sources", sourceId], maybeBody: Option.none() });
  if (succeeded(answer) || answer.status === 404) return;
  return yield* unexpected({ answer, doing: "deleting the managed Maple OTLP source" });
}

/** Revokes the CLI API key session (`DELETE /api/auth/cli/session`), ignoring 401/404 if already ended. */
function* revokeCliSession(apiKey: string): Effect.fn.Return<void, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const answer = yield* http.session({ method: "DELETE", path: ["cli", "session"], apiKey });
  if (succeeded(answer) || answer.status === 404 || answer.status === 401) return;
  return yield* unexpected({ answer, doing: "ending the Maple CLI session" });
}

/**
 * Ends a connected Maple session: best-effort deletes the managed OTLP source (ignoring 404), then
 * revokes the CLI session key.
 */
export function* endToken(token: MapleToken): Effect.fn.Return<void, MapleFailure, MapleHttp> {
  const maybeSourceId = Option.filter(token.maybeSourceId, (id) => id !== "");
  if (Option.isSome(maybeSourceId)) {
    yield* Effect.ignore(Effect.gen(() => deleteManagedSource(token.apiKey, maybeSourceId.value)));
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
}): Effect.fn.Return<
  {
    readonly credential: { readonly blob: string; readonly maybeExpiresAt: Option.Option<number>; readonly refreshable: false };
    readonly account: { readonly id: string; readonly name: string };
    readonly covers: ReadonlyArray<RequestedResource>;
  },
  MapleFailure,
  MapleHttp
> {
  const maybeBrought = Schema.decodeUnknownOption(ConnectBlob)(blob);
  if (Option.isNone(maybeBrought)) {
    return yield* refusal("notASignIn");
  }
  const region = Option.getOrElse(maybeBrought.value.region, () => defaultRegion);
  const http = yield* MapleHttp;
  const polledAt = yield* Clock.currentTimeMillis;

  const pollAnswer = yield* http.device({
    path: ["cli", "device", "token"],
    body: { deviceCode: maybeBrought.value.deviceCode },
  });
  if (pollAnswer.status === 429) {
    return yield* refusal("slowDown");
  }
  if (!succeeded(pollAnswer)) {
    return yield* unexpected({ answer: pollAnswer, doing: "polling Maple sign-in" }, Option.some("signInRefused"));
  }
  const poll = yield* decoded(
    {
      schema: DevicePollResponse,
      answer: pollAnswer,
      doing: "polling Maple sign-in",
    },
    Option.some("mapleUnusable"),
  );
  if (poll.status === "pending") return yield* refusal("pending");
  if (poll.status === "denied") return yield* refusal("denied");
  if (poll.status === "expired") return yield* refusal("expired");

  const apiKey = poll.token;
  let maybeCreatedSourceId = Option.none<string>();

  const cleanup = Effect.gen(function* () {
    const maybeSourceId = maybeCreatedSourceId;
    if (Option.isSome(maybeSourceId)) {
      yield* Effect.ignore(Effect.gen(() => deleteManagedSource(apiKey, maybeSourceId.value)));
    }
    yield* Effect.ignore(Effect.gen(() => revokeCliSession(apiKey)));
  });

  const setup = Effect.gen(function* () {
    // 1. Validate session permissions and reject namespace-limited custom roles.
    const sessionAnswer = yield* http.session({ method: "GET", path: ["session"], apiKey });
    if (!succeeded(sessionAnswer)) {
      return yield* unexpected({ answer: sessionAnswer, doing: "checking the Maple session" }, Option.some("signInRefused"));
    }
    const session = yield* decoded(
      {
        schema: SessionResponse,
        answer: sessionAnswer,
        doing: "checking the Maple session",
      },
      Option.some("mapleUnusable"),
    );
    if (Option.isSome(session.namespaces)) {
      return yield* refusal("namespaceLimited");
    }

    const requiresSource = needsIngestSource(requested);
    const provisionalCovers = resourcesCoveredBy({
      permissions: session.permissions,
      maybeNamespaces: session.namespaces,
      hasIngestSource: true,
    });
    const coversAllRequested = requested.every((req) =>
      provisionalCovers.some((cov) => cov.provider === req.provider && cov.resourceType === req.resourceType),
    );
    if (!coversAllRequested) {
      return yield* refusal("insufficientPermissions");
    }

    // 2. Provision one reusable private token source when metric or log ingestion is requested.
    let maybeSourceSecret = Option.none<string>();
    if (requiresSource) {
      const sourceAnswer = yield* http.send({
        apiKey,
        method: "POST",
        path: ["sources"],
        maybeBody: Option.some({
          name: MANAGED_SOURCE_NAME,
          description: "Managed by jive-connector-maple",
          platform: "opentelemetry",
          allowed_signals: ["metrics", "logs"],
        }),
      });
      if (!succeeded(sourceAnswer)) {
        return yield* unexpected({ answer: sourceAnswer, doing: "creating the Maple OTLP source" }, Option.some("sourceCreationFailed"));
      }
      const createdId = yield* decoded(
        {
          schema: CreatedSourceIdResponse,
          answer: sourceAnswer,
          doing: "creating the Maple OTLP source",
        },
        Option.some("sourceUnreadable"),
      );
      maybeCreatedSourceId = Option.some(createdId.id);
      const createdSecret = yield* decoded(
        {
          schema: CreatedSourceSecretResponse,
          answer: sourceAnswer,
          doing: "creating the Maple OTLP source",
        },
        Option.some("sourceCreationFailed"),
      );
      maybeSourceSecret = Option.some(createdSecret.secret);
    }

    // 3. Fetch organization metadata for the connection's account identity.
    // On failure here, rollback deletes any created managed source and revokes the CLI session.
    const orgAnswer = yield* http.read({ apiKey, path: ["organization"], query: {} });
    if (!succeeded(orgAnswer)) {
      return yield* unexpected({ answer: orgAnswer, doing: "reading the Maple organization" }, Option.some("organizationFailed"));
    }
    const org = yield* decoded(
      {
        schema: OrganizationResponse,
        answer: orgAnswer,
        doing: "reading the Maple organization",
      },
      Option.some("organizationFailed"),
    );
    const isWritten = (text: string): boolean => text.trim() !== "";
    const accountName = pipe(
      Option.filter(org.name, isWritten),
      Option.orElse(() => Option.filter(org.slug, isWritten)),
      Option.getOrElse(() => org.id),
    );

    const covers = resourcesCoveredBy({
      permissions: session.permissions,
      maybeNamespaces: session.namespaces,
      hasIngestSource: Option.isSome(maybeSourceSecret),
    });
    const stored: MapleToken = {
      region,
      apiKey,
      maybeSourceId: maybeCreatedSourceId,
      maybeSourceSecret,
    };
    return {
      credential: {
        blob: Schema.encodeSync(StoredToken)(stored),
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
  Effect.fail(mapleFailed("Maple API keys expire after 90 days and cannot be refreshed; sign in again."));
