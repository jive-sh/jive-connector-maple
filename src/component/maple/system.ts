import { Effect, Layer, Option, pipe } from "effect";
import type { ConnectorSystem, DeviceCodeGrant, SystemError, SystemFailure } from "jive-abstract-connector";
import type { observability } from "jive-resource-provider-observability";
import { LEGACY_RESOURCES, credentialFor, type RequestedResource } from "../../credential";
import { mapleIdentity } from "../../identity";
import type { MapleAddresses, MapleRegion } from "../../regions";
import { MapleFailure, REFUSALS, toSystemError, toSystemFailure } from "./failure";
import { mapleHttpLayer } from "./http/impl";
import type { MapleHttp, MapleToken } from "./http/interface";
import * as logs from "./logs";
import * as metrics from "./metrics";
import * as monitors from "./monitors";
import * as signIn from "./signIn";

const IMPLICIT_METRICS = "Metrics are created implicitly on ingest and cannot be created, updated, or deleted directly.";
const IMPLICIT_LOGS = "Log streams are created implicitly on ingest and cannot be created, updated, or deleted directly.";
const CREDENTIALS_STAY_SEALED =
  "Maple credentials stay sealed on the organization server; call observability resource operations directly.";

const refused = (reason: string) => Effect.succeed({ status: "refused" as const, reason });

/** The Maple system plus `startDevice`, which `deviceSignIn.ts` calls before `connection.connect`. */
export type MapleSystem = ConnectorSystem<readonly [typeof observability], MapleToken> & {
  readonly startDevice: (region?: MapleRegion) => Effect.Effect<DeviceCodeGrant, SystemFailure>;
};

/**
 * Maple behind `defineConnector`'s grant and reach gate: one browser device sign-in per Maple
 * organization, serving `observability.metric`, `observability.monitor`, and `observability.log`.
 * Credentials stay sealed inside the component and are never vended to CI runners.
 */
export function mapleSystem(input: {
  readonly defaultRegion: () => MapleRegion;
  readonly addressesFor: (region: MapleRegion) => MapleAddresses;
}): MapleSystem {
  const provided = <A>(
    region: MapleRegion,
    step: () => Effect.fn.Return<A, MapleFailure, MapleHttp>,
  ): Effect.Effect<A, MapleFailure> =>
    pipe(Effect.gen(step), Effect.provide(Layer.suspend(() => mapleHttpLayer(input.addressesFor(region)))));

  /** Signing in, and ending a sign-in. */
  const runInRegion = <A>(
    region: MapleRegion,
    step: () => Effect.fn.Return<A, MapleFailure, MapleHttp>,
  ): Effect.Effect<A, SystemFailure> => Effect.mapError(provided(region, step), toSystemFailure);

  const call = <CallInput extends { readonly token: MapleToken }, A>(
    step: (callInput: CallInput) => Effect.fn.Return<A, MapleFailure, MapleHttp>,
  ) => (callInput: CallInput): Effect.Effect<A, SystemError> =>
    Effect.mapError(provided(callInput.token.region, () => step(callInput)), toSystemError);

  return {
    system: mapleIdentity.system,
    refusals: REFUSALS,
    credentialFor,
    legacyResources: LEGACY_RESOURCES,
    setupSteps: [],
    startDevice: (region?: MapleRegion) =>
      Effect.suspend(() => {
        const resolved = region ?? input.defaultRegion();
        return runInRegion(resolved, function* () {
          const started = yield* signIn.startDevice();
          const { verificationUrl, verificationUrlComplete, ...grant } = started;
          return {
            ...grant,
            maybeVerificationUrl: Option.some(verificationUrl),
            maybeVerificationUrlComplete: Option.fromNullOr(verificationUrlComplete),
          };
        });
      }),
    exchange: ({ blob, requested }: { readonly blob: string; readonly requested: ReadonlyArray<RequestedResource> }) =>
      Effect.suspend(() => {
        const defaultRegion = input.defaultRegion();
        const region = signIn.regionOfBlob(blob, defaultRegion);
        return runInRegion(region, () => signIn.exchange({ blob, requested, defaultRegion }));
      }),
    refresh: () => pipe(signIn.refresh(), Effect.mapError(toSystemFailure)),
    end: ({ token }: { readonly token: MapleToken }) => runInRegion(token.region, () => signIn.endToken(token)),
    secretsOf: signIn.secretsOf,
    tokenOf: signIn.tokenOf,
    issue: () => Effect.succeed({ status: "unavailable" as const, reason: CREDENTIALS_STAY_SEALED }),
    resources: {
      metric: {
        create: () => refused(IMPLICIT_METRICS),
        update: () => refused(IMPLICIT_METRICS),
        remove: () => refused(IMPLICIT_METRICS),
        list: call(metrics.list),
        get: call(metrics.get),
        ingest: call(metrics.ingest),
        ingestBatch: call(metrics.ingestBatch),
        query: call(metrics.query),
      },
      monitor: {
        create: call(monitors.create),
        get: call(monitors.get),
        list: call(monitors.list),
        update: call(monitors.update),
        remove: call(monitors.remove),
        status: call(monitors.status),
        mute: call(monitors.mute),
        unmute: call(monitors.unmute),
      },
      log: {
        create: () => refused(IMPLICIT_LOGS),
        update: () => refused(IMPLICIT_LOGS),
        remove: () => refused(IMPLICIT_LOGS),
        list: call(logs.list),
        get: call(logs.get),
        ingest: call(logs.ingest),
        query: call(logs.query),
      },
    },
  };
}
