import { Effect, Option, Record as Rec } from "effect";
import type { ConnectorSystem, SystemError } from "jive-abstract-connector";
import type { observability } from "jive-resource-provider-observability";
import { mapleFailed, type MapleFailure } from "./failure";
import type { MapleToken } from "./http/interface";

type Resources = ConnectorSystem<readonly [typeof observability], MapleToken>["resources"];
type FunctionOf<Type extends keyof Resources, Name extends keyof Resources[Type]> = Resources[Type][Name];

/** What a function of a resource type is called with, as the observability contract gives it. */
export type CallOf<Type extends keyof Resources, Name extends keyof Resources[Type]> =
  FunctionOf<Type, Name> extends (input: infer Input) => unknown ? Input : never;

/** What a function of a resource type answers, as the observability contract asks. */
export type AnswerOf<Type extends keyof Resources, Name extends keyof Resources[Type]> =
  FunctionOf<Type, Name> extends (input: never) => Effect.Effect<infer Answer, SystemError> ? Answer : never;

/** The part of a call's id with that name, which every id of the observability contract that has it always holds. */
export const partOf = (
  parts: Readonly<Record<string, string>>,
  name: "namespace" | "name" | "monitor" | "stream" | "dashboard",
): Effect.Effect<string, MapleFailure> =>
  Option.match(Rec.get(parts, name), {
    onNone: () => Effect.fail(mapleFailed(`The id names no ${name}.`)),
    onSome: (part) => Effect.succeed(part),
  });

/** The managed OTLP source's secret, which ingest is authenticated with. */
export const sourceSecretOf = ({ maybeSourceSecret }: MapleToken): Effect.Effect<string, MapleFailure> =>
  Option.match(
    Option.filter(maybeSourceSecret, (secret) => secret !== ""),
    {
      onNone: () => Effect.fail(mapleFailed("This Maple connection has no managed OTLP source secret; reconnect with metric or log ingest enabled.")),
      onSome: (secret) => Effect.succeed(secret),
    },
  );
