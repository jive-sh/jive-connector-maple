import { Data } from "effect";
import type { SystemFailure } from "jive-abstract-connector";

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
} as const satisfies Readonly<Record<string, string>>;

export type RefusalCode = keyof typeof REFUSALS;

export class MapleFailure extends Data.TaggedError("MapleFailure")<{
  readonly message: string;
  readonly code?: RefusalCode;
}> {}

export const toSystemFailure = (error: MapleFailure): SystemFailure =>
  error.code === undefined
    ? { _tag: "SystemFailure", message: error.message }
    : { _tag: "SystemFailure", message: error.message, code: error.code };
