import { Data, Option } from "effect";
import { signInExpired, type SystemError, type SystemFailure } from "jive-abstract-connector";

/** Name given to the managed Maple OTLP token source created during sign-in. */
export const MANAGED_SOURCE_NAME = "Jive observability";

/**
 * Fixed safe refusal messages for sign-in and connection failures. `jive-abstract-connector` exposes
 * only these declared strings on connect/refresh errors so nothing from a provider response leaks.
 */
export const REFUSALS = {
  pending: "Maple is waiting for the person to approve the sign-in",
  slowDown: "Maple asked for a longer polling interval",
  denied: "the sign-in was declined on Maple's page",
  expired: "the Maple sign-in code expired",
  signInRefused: "Maple refused the sign-in",
  mapleUnusable: "Maple couldn't be reached, or answered something its API doesn't describe",
  notASignIn: "what was brought is not a Maple device sign-in",
  namespaceLimited: "this Maple account has a namespace-limited role that cannot access Maple telemetry REST APIs",
  insufficientPermissions: "this Maple account lacks the permissions required for the requested observability resources",
  organizationFailed: "Maple could not identify the organization for this sign-in",
  sourceCreationFailed: "Maple could not create the managed OTLP source for metric and log ingestion",
  sourceUnreadable: `Maple created the managed OTLP source, but its response could not be read; a source named "${MANAGED_SOURCE_NAME}" may remain`,
} as const satisfies Readonly<Record<string, string>>;

export type RefusalCode = keyof typeof REFUSALS;

/**
 * Maple couldn't be reached, or refused. `signInExpired` marks Maple's word that it no longer takes the sign-in's API key:
 * HTTP 401 `invalid_credentials` to a call with it. A missing scope is 403, and a 401 from ingest is about the source's own
 * secret, so neither is one
 * (https://github.com/MapleTechLabs/maple/blob/e6c38bb3266848eea48bf3e9ba321a0a92b34f84/packages/domain/src/http/v2/errors.ts).
 */
export class MapleFailure extends Data.TaggedError("MapleFailure")<{
  readonly message: string;
  readonly maybeCode: Option.Option<RefusalCode>;
  readonly signInExpired: boolean;
}> {}

/** A failure that says nothing of the sign-in's API key. */
export const mapleFailed = (message: string, maybeCode = Option.none<RefusalCode>()): MapleFailure =>
  new MapleFailure({ message, maybeCode, signInExpired: false });

/** The failure `REFUSALS` words. */
export const refusal = (code: RefusalCode): MapleFailure => mapleFailed(REFUSALS[code], Option.some(code));

export const toSystemFailure = ({ message, maybeCode }: MapleFailure): SystemFailure => ({ _tag: "SystemFailure", message, maybeCode });

/** The failure of a connection's own call: a refused API key is an expired sign-in. */
export const toSystemError = (error: MapleFailure): SystemError => (error.signInExpired ? signInExpired : toSystemFailure(error));
