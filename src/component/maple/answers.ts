import { Effect, Result, Schema } from "effect";
import { MapleFailure, type RefusalCode } from "./failure";
import type { MapleAnswer } from "./http/interface";

export const succeeded = (answer: MapleAnswer): boolean => answer.status >= 200 && answer.status < 300;

/** Decodes a Maple HTTP JSON answer with `schema`, turning any mismatch into a `MapleFailure`. */
export function decoded<S extends Schema.Top & { readonly DecodingServices: never }>({
  schema,
  answer,
  doing,
  code,
}: {
  readonly schema: S;
  readonly answer: MapleAnswer;
  readonly doing: string;
  readonly code?: RefusalCode;
}): Effect.Effect<S["Type"], MapleFailure> {
  const parsed = Schema.decodeUnknownResult(schema)(answer.text);
  if (Result.isSuccess(parsed)) return Effect.succeed(parsed.success);
  return Effect.fail(
    new MapleFailure({
      message: `${doing}: Maple answered something its API doesn't describe (HTTP ${answer.status})`,
      ...(code === undefined ? {} : { code }),
    }),
  );
}

/** Formats an unexpected HTTP status from Maple without leaking raw headers or credentials. */
export function unexpected({
  answer,
  doing,
  code,
}: {
  readonly answer: MapleAnswer;
  readonly doing: string;
  readonly code?: RefusalCode;
}): MapleFailure {
  const retry = answer.status === 429 && answer.retryAfter !== null ? ` (retry after ${answer.retryAfter}s)` : "";
  return new MapleFailure({
    message: `${doing}: Maple answered HTTP ${answer.status}${retry}`,
    ...(answer.refusesSignIn ? { signInExpired: true as const } : {}),
    ...(code === undefined ? {} : { code }),
  });
}
