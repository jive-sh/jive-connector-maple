import { Effect, Option, Record as Rec, Result } from "effect";
import { defineDeviceSignIn, DeviceVerification, type DeviceSignInAttempt } from "jive-abstract-connector";
import { mapleIdentity } from "../identity";
import { MAPLE_ORIGINS, parseMapleRegion } from "../regions";
import { api } from "./_generated/api";
import { env } from "./_generated/server";
import { configuredMapleRegion, connector, startMapleDevice } from "./connector";
import { REFUSALS } from "./maple/failure";
import { blobOfDeviceSignIn } from "./maple/signIn";

/** Backoff increment on HTTP 429 from Maple's device token endpoint. */
const SLOW_DOWN_MS = 5_000;
/** Reach granted to a Maple device sign-in: all namespaces of the organization that started it. */
const REACH_EVERYTHING = "*";
const ONLY_THE_STARTING_ORGANIZATION = "A Maple sign-in serves only the organization that started it, with all namespaces";
const connectingFailed = (reason: string): string => `connecting failed: ${reason}`;

/**
 * Maple CLI device sign-in over US and EU dashboard origins (`https://app.maple.dev`,
 * `https://app.eu.maple.dev`). `begin` starts device authorization; `approve` exchanges the sealed
 * device code through `connection.connect`, sealing both the API key and managed OTLP source secret.
 */
export const { start, poll, present, reserve, cancelStart, activate, claim, finishPoll } = defineDeviceSignIn({
  system: mapleIdentity.system,
  name: mapleIdentity.name,
  verification: DeviceVerification.Origins({ origins: MAPLE_ORIGINS, maybeDefaultUrl: Option.none() }),
  maybeSealingKey: () => Option.fromUndefinedOr(env.CONNECTION_KEY),
  begin: async ({ inputs, requested }) => {
    const asked = connector.request(requested);
    if (asked.status === "refused") return asked;
    const maybeAsked = Option.orElse(Rec.get(inputs, "region"), () => Option.fromUndefinedOr(env.MAPLE_REGION));
    const maybeRegion = parseMapleRegion(maybeAsked);
    if (Option.isNone(maybeRegion)) {
      return { status: "refused", reason: `Unsupported Maple region "${Option.getOrElse(maybeAsked, () => "")}". Use "us" or "eu".` };
    }
    const started = await Effect.runPromise(Effect.result(startMapleDevice(maybeRegion.value)));
    if (Result.isFailure(started)) return { status: "failed" };
    // Carry the chosen region inside the sealed deviceCode payload so `approve` polls the same regional host.
    return {
      status: "granted",
      grant: {
        ...started.success,
        deviceCode: blobOfDeviceSignIn({ deviceCode: started.success.deviceCode, region: maybeRegion.value }),
      },
    };
  },
  approve: async (ctx, { organization, uses, deviceCode, requested, method }): Promise<DeviceSignInAttempt> => {
    const servesOnlyItself =
      uses.length === 1 &&
      uses.every((use) => use.organization === organization && use.reach.length === 1 && use.reach.every((namespace) => namespace === REACH_EVERYTHING));
    if (!servesOnlyItself) {
      return { status: "refused", reason: ONLY_THE_STARTING_ORGANIZATION };
    }
    const blob = deviceCode.startsWith("{") ? deviceCode : blobOfDeviceSignIn({ deviceCode, region: configuredMapleRegion() });
    const answer = await ctx.runAction(api.connection.connect, {
      organization,
      reach: [REACH_EVERYTHING],
      blob,
      requested,
      method,
    });
    if (answer.status === "connected") {
      return {
        status: "connected",
        account: answer.account.name,
        maybeConnectionId: Option.some(answer.connection),
        maybePreviousNotEnded:
          "previousNotEnded" in answer && typeof answer.previousNotEnded === "string" ? Option.some(answer.previousNotEnded) : Option.none(),
      };
    }
    switch (answer.reason) {
      case connectingFailed(REFUSALS.pending):
        return { status: "retry", extraMs: 0 };
      case connectingFailed(REFUSALS.slowDown):
        return { status: "retry", extraMs: SLOW_DOWN_MS };
      case connectingFailed(REFUSALS.denied):
        return { status: "denied", reason: REFUSALS.denied };
      case connectingFailed(REFUSALS.expired):
        return { status: "expired" };
      default:
        return { status: "refused", reason: answer.reason };
    }
  },
});
