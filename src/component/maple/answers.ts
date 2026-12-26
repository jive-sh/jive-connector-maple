import { Effect, Option, Result, Schema } from "effect";
import { MapleFailure, mapleFailed, type RefusalCode } from "./failure";
import type { MapleAnswer } from "./http/interface";

export const succeeded = (answer: MapleAnswer): boolean => answer.status >= 200 && answer.status < 300;

/** Decodes a Maple HTTP JSON answer with `schema`, turning any mismatch into a `MapleFailure`. */
export function decoded<S extends Schema.Top & { readonly DecodingServices: never }>(
  {
    schema,
    answer,
    doing,
  }: {
    readonly schema: S;
    readonly answer: MapleAnswer;
    readonly doing: string;
  },
  maybeCode = Option.none<RefusalCode>(),
): Effect.Effect<S["Type"], MapleFailure> {
  const parsed = Schema.decodeUnknownResult(schema)(answer.text);
  if (Result.isSuccess(parsed)) return Effect.succeed(parsed.success);
  return Effect.fail(mapleFailed(`${doing}: Maple answered something its API doesn't describe (HTTP ${answer.status})`, maybeCode));
}

/** Formats an unexpected HTTP status from Maple without leaking raw headers or credentials. */
export function unexpected({ answer, doing }: { readonly answer: MapleAnswer; readonly doing: string }, maybeCode = Option.none<RefusalCode>()): MapleFailure {
  const retry = Option.match(
    Option.filter(answer.maybeRetryAfter, () => answer.status === 429),
    {
      onNone: () => "",
      onSome: (seconds) => ` (retry after ${seconds}s)`,
    },
  );
  return new MapleFailure({
    message: `${doing}: Maple answered HTTP ${answer.status}${retry}`,
    maybeCode,
    signInExpired: answer.refusesSignIn,
  });
}

/** Whether Maple's list goes on after a page, and from where. */
export const PAGE_FIELDS = {
  has_more: Schema.OptionFromOptionalKey(Schema.Boolean),
  next_cursor: Schema.OptionFromOptionalNullOr(Schema.String),
};

/** The cursor of the page after this one, or none for the last. */
export const nextCursorOf = (page: Schema.Struct.Type<typeof PAGE_FIELDS>): Option.Option<string> =>
  Option.filter(page.next_cursor, (cursor) => cursor !== "" && Option.contains(page.has_more, true));
