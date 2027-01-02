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

const MAX_ERROR_DETAIL_LENGTH = 300;

const V2ErrorBody = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      message: Schema.OptionFromOptionalNullOr(Schema.String),
      param: Schema.OptionFromOptionalNullOr(Schema.String),
    }),
  }),
);

const compact = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * Extracts the safe public `error.message` (and optional `error.param`) from Maple's structured v2
 * error envelope without ever surfacing raw response bodies, HTML, or headers.
 */
export function errorDetailOf(answer: { readonly text: string }, secrets: ReadonlyArray<string>): Option.Option<string> {
  const maybeEnvelope = Schema.decodeUnknownOption(V2ErrorBody)(answer.text);
  if (Option.isNone(maybeEnvelope)) return Option.none();
  const { message: maybeRawMessage, param: maybeRawParam } = maybeEnvelope.value.error;
  const maybeMessage = Option.filter(Option.map(maybeRawMessage, compact), (text) => text !== "");
  if (Option.isNone(maybeMessage)) return Option.none();
  const maybeParam = Option.filter(Option.map(maybeRawParam, compact), (text) => text !== "");
  const detail = Option.match(maybeParam, {
    onNone: () => maybeMessage.value,
    onSome: (param) => `${maybeMessage.value} (${param})`,
  });
  // Check before clipping. A prefix of an echoed credential would escape exact-secret scrubbing.
  if (secrets.some((secret) => secret !== "" && detail.includes(secret))) return Option.none();
  if (detail.length <= MAX_ERROR_DETAIL_LENGTH) return Option.some(detail);
  const prefix = detail.slice(0, MAX_ERROR_DETAIL_LENGTH - 3).replace(/[\uD800-\uDBFF]$/, "");
  return Option.some(`${prefix}...`);
}

/** Formats an unexpected HTTP status from Maple without leaking raw headers or credentials. */
export function unexpected({ answer, doing }: { readonly answer: MapleAnswer; readonly doing: string }, maybeCode = Option.none<RefusalCode>()): MapleFailure {
  const retry = Option.match(
    Option.filter(answer.maybeRetryAfterMs, () => answer.status === 429),
    {
      onNone: () => "",
      onSome: (delay) => ` (retry after ${Math.ceil(delay / 1000)}s)`,
    },
  );
  const detail = Option.match(answer.maybeErrorDetail, {
    onNone: () => "",
    onSome: (text) => `: ${text}`,
  });
  return new MapleFailure({
    message: `${doing}: Maple answered HTTP ${answer.status}${retry}${detail}`,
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
