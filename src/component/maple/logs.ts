import { Clock, Effect, Option, Schema } from "effect";
import type { LogIngestEntry, LogStreamResource } from "jive-resource-provider-observability";
import { decoded, succeeded, unexpected } from "./answers";
import { partOf, sourceSecretOf, type AnswerOf, type CallOf } from "./call";
import { mapleFailed, type MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";
import { LOG_SEVERITY_TO_OTLP, buildOtlpLogsPayload, checkOtlpPartialSuccess, otlpSeverityToLogSeverity } from "./otlp";

const STREAM_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LIMIT = 100;

const V2LogBreakdownResponse = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        value: Schema.Number,
      }),
    ),
  }),
);

const LogRows = Schema.Array(
  Schema.Struct({
    timestamp: Schema.String,
    severity_text: Schema.String,
    severity_number: Schema.Number,
    service_name: Schema.String,
    body: Schema.String,
    log_attributes: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
    resource_attributes: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
);
const V2LogLookupResponse = Schema.fromJsonString(Schema.Struct({ data: LogRows }));
const V2LogSearchResponse = Schema.fromJsonString(
  Schema.Struct({
    data: LogRows,
    has_more: Schema.Boolean,
    next_cursor: Schema.OptionFromOptionalNullOr(Schema.String),
  }),
);

const encodeCursor = Schema.encodeSync(Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) }));

/** Lists up to 100 services observed under `namespace` over the last 30 days. */
export function* list({
  token,
  parent: { namespace },
}: {
  readonly token: MapleToken;
  readonly parent: { readonly namespace: string };
}): Effect.fn.Return<Array<LogStreamResource>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const now = yield* Clock.currentTimeMillis;
  const answer = yield* http.send({
    apiKey: token.apiKey,
    method: "POST",
    path: ["logs", "breakdown"],
    maybeBody: Option.some({
      start_time: new Date(now - STREAM_WINDOW_MS).toISOString(),
      end_time: new Date(now).toISOString(),
      aggregation: "count",
      group_by: "service",
      filters: { service_namespace: namespace },
      limit: MAX_LIMIT,
    }),
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "listing Maple log streams" });
  const body = yield* decoded({ schema: V2LogBreakdownResponse, answer, doing: "listing Maple log streams" });
  return body.data
    .filter((entry) => entry.name.trim() !== "")
    .map((entry) => ({
      id: `${namespace}/${entry.name}`,
      namespace,
      stream: entry.name,
    }));
}

/** Verifies whether `stream` has observed logs under `namespace` over the last 30 days. */
export function* get({
  token,
  parts,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: LogStreamResource } | { readonly status: "missing" }, MapleFailure, MapleHttp> {
  const namespace = yield* partOf(parts, "namespace");
  const stream = yield* partOf(parts, "stream");
  const http = yield* MapleHttp;
  const now = yield* Clock.currentTimeMillis;
  const answer = yield* http.send({
    apiKey: token.apiKey,
    method: "POST",
    path: ["logs", "search"],
    maybeBody: Option.some({
      start_time: new Date(now - STREAM_WINDOW_MS).toISOString(),
      end_time: new Date(now).toISOString(),
      limit: 1,
      filters: {
        service_namespace: namespace,
        service_name: stream,
      },
    }),
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `checking Maple log stream "${stream}"` });
  const body = yield* decoded({ schema: V2LogLookupResponse, answer, doing: `checking Maple log stream "${stream}"` });
  if (body.data.length === 0) return { status: "missing" };
  return {
    status: "found",
    resource: {
      id: `${namespace}/${stream}`,
      namespace,
      stream,
    },
  };
}

/** Ingests structured log entries for `namespace/stream` into Maple via OTLP/HTTP JSON. */
export function* ingest({
  token,
  parts,
  entries,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly entries: ReadonlyArray<LogIngestEntry>;
}): Effect.fn.Return<{ readonly status: "accepted"; readonly count: number }, MapleFailure, MapleHttp> {
  const sourceSecret = yield* sourceSecretOf(token);
  if (entries.length === 0) return { status: "accepted", count: 0 };
  const namespace = yield* partOf(parts, "namespace");
  const stream = yield* partOf(parts, "stream");
  const http = yield* MapleHttp;
  const payload = buildOtlpLogsPayload({ namespace, stream, entries });
  const answer = yield* http.ingest({ sourceSecret, path: ["logs"], body: payload });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `ingesting Maple logs for "${stream}"` });
  yield* checkOtlpPartialSuccess(answer.text, "logs");
  return { status: "accepted", count: entries.length };
}

/** Searches log entries for `namespace/stream` with optional text search, minimum severity, limit, and cursor. */
export function* query(asked: CallOf<"log", "query">): Effect.fn.Return<AnswerOf<"log", "query">, MapleFailure, MapleHttp> {
  const { token, parts, from, to } = asked;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return yield* mapleFailed("Log query requires finite timestamps with `to` greater than `from`.");
  }
  const namespace = yield* partOf(parts, "namespace");
  const stream = yield* partOf(parts, "stream");
  const http = yield* MapleHttp;

  const maybeSearch = Option.filter(Option.fromUndefinedOr(asked.search), (search) => search.trim() !== "");
  const maybeSeverity = Option.fromUndefinedOr(asked.severity);
  const maybeLimit = Option.filter(Option.fromUndefinedOr(asked.limit), Number.isFinite);
  const maybeCursor = Option.filter(Option.fromUndefinedOr(asked.cursor), (cursor) => cursor !== "");
  const body = {
    start_time: new Date(from).toISOString(),
    end_time: new Date(to).toISOString(),
    filters: {
      service_namespace: namespace,
      service_name: stream,
      ...Option.match(maybeSearch, { onNone: () => ({}), onSome: (search) => ({ body_search: search.trim() }) }),
      ...Option.match(maybeSeverity, { onNone: () => ({}), onSome: (severity) => ({ minimum_severity: LOG_SEVERITY_TO_OTLP[severity].number }) }),
    },
    ...Option.match(maybeLimit, { onNone: () => ({}), onSome: (limit) => ({ limit: Math.min(MAX_LIMIT, Math.max(1, Math.round(limit))) }) }),
    ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
  };

  const answer = yield* http.send({ apiKey: token.apiKey, method: "POST", path: ["logs", "search"], maybeBody: Option.some(body) });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `searching Maple logs for "${stream}"` });
  const parsed = yield* decoded({ schema: V2LogSearchResponse, answer, doing: `searching Maple logs for "${stream}"` });
  const maybeNext = parsed.has_more
    ? Option.filter(parsed.next_cursor, (cursor) => cursor.trim() !== "" && !Option.contains(maybeCursor, cursor))
    : Option.none<string>();
  if (parsed.has_more && Option.isNone(maybeNext)) {
    return yield* mapleFailed("Maple reported more logs without a usable continuation cursor.");
  }

  const entries = parsed.data.map((row) => {
    const parsedTs = Date.parse(row.timestamp);
    return {
      timestamp: Number.isFinite(parsedTs) ? parsedTs : from,
      severity: otlpSeverityToLogSeverity(row.severity_number, row.severity_text),
      body: row.body,
      attributes: {
        ...Option.getOrElse(row.resource_attributes, () => ({})),
        ...Option.getOrElse(row.log_attributes, () => ({})),
      },
    };
  });

  return {
    status: "listed",
    entries,
    ...encodeCursor({ cursor: maybeNext }),
  };
}
