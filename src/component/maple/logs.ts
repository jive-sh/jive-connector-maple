import { Clock, Effect, Schema } from "effect";
import type {
  LogEntry,
  LogIngestEntry,
  LogSeverity,
  LogStreamResource,
} from "jive-resource-provider-observability";
import { decoded, succeeded, unexpected } from "./answers";
import { MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";
import {
  LOG_SEVERITY_TO_OTLP,
  buildOtlpLogsPayload,
  checkOtlpPartialSuccess,
  otlpSeverityToLogSeverity,
} from "./otlp";

const STREAM_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LIMIT = 100;

const V2LogBreakdownResponse = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(Schema.Struct({
    name: Schema.String,
    value: Schema.Number,
  })),
}));

const V2LogSearchResponse = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(Schema.Struct({
    timestamp: Schema.String,
    severity_text: Schema.String,
    severity_number: Schema.Number,
    service_name: Schema.String,
    body: Schema.String,
    log_attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    resource_attributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  })),
  next_cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));

function requireSourceSecret(token: MapleToken): Effect.Effect<string, MapleFailure> {
  if (token.sourceSecret === null || token.sourceSecret === "") {
    return Effect.fail(
      new MapleFailure({
        message: "This Maple connection has no managed OTLP source secret; reconnect with metric or log ingest enabled.",
      }),
    );
  }
  return Effect.succeed(token.sourceSecret);
}

/** Lists log streams (services) observed under `namespace` over the last 30 days. */
export function* list({
  token,
  parent: { namespace },
}: {
  readonly token: MapleToken;
  readonly parent: { readonly namespace: string };
}): Effect.fn.Return<Array<LogStreamResource>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const now = yield* Clock.currentTimeMillis;
  const answer = yield* http.api({
    apiKey: token.apiKey,
    method: "POST",
    path: ["logs", "breakdown"],
    body: {
      start_time: new Date(now - STREAM_WINDOW_MS).toISOString(),
      end_time: new Date(now).toISOString(),
      aggregation: "count",
      group_by: "service",
      filters: { service_namespace: namespace },
      limit: MAX_LIMIT,
    },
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
  const namespace = parts["namespace"] ?? "";
  const stream = parts["stream"] ?? "";
  const http = yield* MapleHttp;
  const now = yield* Clock.currentTimeMillis;
  const answer = yield* http.api({
    apiKey: token.apiKey,
    method: "POST",
    path: ["logs", "search"],
    body: {
      start_time: new Date(now - STREAM_WINDOW_MS).toISOString(),
      end_time: new Date(now).toISOString(),
      limit: 1,
      filters: {
        service_namespace: namespace,
        service_name: stream,
      },
    },
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `checking Maple log stream "${stream}"` });
  const body = yield* decoded({ schema: V2LogSearchResponse, answer, doing: `checking Maple log stream "${stream}"` });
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
  const sourceSecret = yield* requireSourceSecret(token);
  if (entries.length === 0) return { status: "accepted", count: 0 };
  const namespace = parts["namespace"] ?? "";
  const stream = parts["stream"] ?? "";
  const http = yield* MapleHttp;
  const payload = buildOtlpLogsPayload({ namespace, stream, entries });
  const answer = yield* http.ingest({ sourceSecret, path: ["logs"], body: payload });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `ingesting Maple logs for "${stream}"` });
  yield* checkOtlpPartialSuccess(answer.text, "logs");
  return { status: "accepted", count: entries.length };
}

/** Searches log entries for `namespace/stream` with optional text search, minimum severity, limit, and cursor. */
export function* query({
  token,
  parts,
  from,
  to,
  search,
  severity,
  limit,
  cursor,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly from: number;
  readonly to: number;
  readonly search?: string;
  readonly severity?: LogSeverity;
  readonly limit?: number;
  readonly cursor?: string;
}): Effect.fn.Return<{
  readonly status: "listed";
  readonly entries: Array<LogEntry>;
  readonly cursor: string | null;
}, MapleFailure, MapleHttp> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return yield* new MapleFailure({ message: "Log query requires finite timestamps with `to` greater than `from`." });
  }
  const namespace = parts["namespace"] ?? "";
  const stream = parts["stream"] ?? "";
  const http = yield* MapleHttp;

  const filters: Record<string, unknown> = {
    service_namespace: namespace,
    service_name: stream,
  };
  if (search !== undefined && search.trim() !== "") {
    filters["body_search"] = search.trim();
  }
  if (severity !== undefined) {
    filters["minimum_severity"] = LOG_SEVERITY_TO_OTLP[severity].number;
  }

  const body: Record<string, unknown> = {
    start_time: new Date(from).toISOString(),
    end_time: new Date(to).toISOString(),
    filters,
  };
  if (limit !== undefined && Number.isFinite(limit)) {
    body["limit"] = Math.min(MAX_LIMIT, Math.max(1, Math.round(limit)));
  }
  if (cursor !== undefined && cursor !== "") {
    body["cursor"] = cursor;
  }

  const answer = yield* http.api({ apiKey: token.apiKey, method: "POST", path: ["logs", "search"], body });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `searching Maple logs for "${stream}"` });
  const parsed = yield* decoded({ schema: V2LogSearchResponse, answer, doing: `searching Maple logs for "${stream}"` });

  const entries: Array<LogEntry> = parsed.data.map((row) => {
    const parsedTs = Date.parse(row.timestamp);
    return {
      timestamp: Number.isFinite(parsedTs) ? parsedTs : from,
      severity: otlpSeverityToLogSeverity(row.severity_number, row.severity_text),
      body: row.body,
      attributes: {
        ...(row.resource_attributes ?? {}),
        ...(row.log_attributes ?? {}),
      },
    };
  });

  return {
    status: "listed",
    entries,
    cursor: parsed.next_cursor ?? null,
  };
}
