import { Clock, Effect, Result, Schema } from "effect";
import type {
  MetricAggregation,
  MetricBatchItem,
  MetricKind,
  MetricResource,
  MetricSample,
  MetricSeries,
} from "jive-resource-provider-observability";
import { decoded, succeeded, unexpected } from "./answers";
import { MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";
import { buildOtlpMetricsPayload, checkOtlpPartialSuccess } from "./otlp";
import { buildPromqlQuery, parsePrometheusMatrix } from "./promql";

const CATALOG_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CATALOG_LIMIT = 100;
const MAX_CATALOG_PAGES = 20;

const V2MetricEntry = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  service_name: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const V2MetricListResponse = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(V2MetricEntry),
  has_more: Schema.optionalKey(Schema.Boolean),
  next_cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));

const V2MetricTimeseriesResponse = Schema.fromJsonString(Schema.Struct({
  series: Schema.Array(Schema.Struct({
    group: Schema.NullOr(Schema.String),
    points: Schema.Array(Schema.Struct({
      timestamp: Schema.String,
      value: Schema.Number,
    })),
  })),
}));

export type MapleMetricType = "sum" | "gauge" | "histogram" | "exponential_histogram";

export function mapleTypeToMetricKind(type: string): MetricKind {
  switch (type) {
    case "sum":
      return "counter";
    case "histogram":
    case "exponential_histogram":
      return "histogram";
    case "gauge":
    default:
      return "gauge";
  }
}

function normalizeMapleMetricType(type: string): MapleMetricType {
  if (type === "sum" || type === "gauge" || type === "histogram" || type === "exponential_histogram") {
    return type;
  }
  return "gauge";
}

function toMetricResource(namespace: string, entry: typeof V2MetricEntry.Type): MetricResource {
  return {
    id: `${namespace}/${entry.name}`,
    namespace,
    name: entry.name,
    kind: mapleTypeToMetricKind(entry.type),
    unit: entry.unit !== undefined && entry.unit !== null && entry.unit !== "" ? entry.unit : null,
  };
}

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

/** Lists metrics observed under `namespace` over the last 30 days. */
export function* list({
  token,
  parent: { namespace },
}: {
  readonly token: MapleToken;
  readonly parent: { readonly namespace: string };
}): Effect.fn.Return<Array<MetricResource>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const now = yield* Clock.currentTimeMillis;
  const startTime = new Date(now - CATALOG_WINDOW_MS).toISOString();
  const endTime = new Date(now).toISOString();

  const seen = new Map<string, MetricResource>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const query: Record<string, string> = {
      start_time: startTime,
      end_time: endTime,
      service_name: namespace,
      limit: String(CATALOG_LIMIT),
      ...(cursor !== null ? { cursor } : {}),
    };
    const answer = yield* http.api({ apiKey: token.apiKey, method: "GET", path: ["metrics"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: "listing Maple metrics" });
    const body = yield* decoded({ schema: V2MetricListResponse, answer, doing: "listing Maple metrics" });
    for (const entry of body.data) {
      if (!seen.has(entry.name)) seen.set(entry.name, toMetricResource(namespace, entry));
    }
    if (!body.has_more || body.next_cursor === undefined || body.next_cursor === null || body.next_cursor === "") {
      break;
    }
    cursor = body.next_cursor;
  }
  return [...seen.values()];
}

function* findCatalogEntry({
  token,
  namespace,
  name,
  startTime,
  endTime,
}: {
  readonly token: MapleToken;
  readonly namespace: string;
  readonly name: string;
  readonly startTime: string;
  readonly endTime: string;
}): Effect.fn.Return<typeof V2MetricEntry.Type | null, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const answer = yield* http.api({
    apiKey: token.apiKey,
    method: "GET",
    path: ["metrics"],
    query: {
      start_time: startTime,
      end_time: endTime,
      service_name: namespace,
      search: name,
      limit: String(CATALOG_LIMIT),
    },
  });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `looking up Maple metric "${name}"` });
  const body = yield* decoded({
    schema: V2MetricListResponse,
    answer,
    doing: `looking up Maple metric "${name}"`,
  });
  return body.data.find((entry) => entry.name === name) ?? null;
}

/** Reads one metric's catalog entry in `namespace`, or returns `missing`. */
export function* get({
  token,
  parts,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: MetricResource } | { readonly status: "missing" }, MapleFailure, MapleHttp> {
  const namespace = parts["namespace"] ?? "";
  const name = parts["name"] ?? "";
  const now = yield* Clock.currentTimeMillis;
  const entry = yield* findCatalogEntry({
    token,
    namespace,
    name,
    startTime: new Date(now - CATALOG_WINDOW_MS).toISOString(),
    endTime: new Date(now).toISOString(),
  });
  if (entry === null) return { status: "missing" };
  return { status: "found", resource: toMetricResource(namespace, entry) };
}

/** Ingests samples for a single metric into Maple via OTLP/HTTP JSON. */
export function* ingest({
  token,
  parts,
  samples,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly samples: ReadonlyArray<MetricSample>;
}): Effect.fn.Return<{ readonly status: "accepted"; readonly count: number }, MapleFailure, MapleHttp> {
  const sourceSecret = yield* requireSourceSecret(token);
  if (samples.length === 0) return { status: "accepted", count: 0 };
  const namespace = parts["namespace"] ?? "";
  const name = parts["name"] ?? "";
  const http = yield* MapleHttp;
  const payload = buildOtlpMetricsPayload({ namespace, items: [{ name, samples: [...samples] }] });
  const answer = yield* http.ingest({ sourceSecret, path: ["metrics"], body: payload });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `ingesting Maple metric "${name}"` });
  yield* checkOtlpPartialSuccess(answer.text, "metrics");
  return { status: "accepted", count: samples.length };
}

/** Ingests a batch of metrics under `namespace` into Maple via OTLP/HTTP JSON. */
export function* ingestBatch({
  token,
  parts,
  metrics,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly metrics: ReadonlyArray<MetricBatchItem>;
}): Effect.fn.Return<{ readonly status: "accepted"; readonly count: number }, MapleFailure, MapleHttp> {
  const sourceSecret = yield* requireSourceSecret(token);
  const totalCount = metrics.reduce((sum, item) => sum + item.samples.length, 0);
  if (totalCount === 0) return { status: "accepted", count: 0 };
  const namespace = parts["namespace"] ?? "";
  const http = yield* MapleHttp;
  const payload = buildOtlpMetricsPayload({ namespace, items: metrics });
  const answer = yield* http.ingest({ sourceSecret, path: ["metrics"], body: payload });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "ingesting Maple metric batch" });
  yield* checkOtlpPartialSuccess(answer.text, "metrics");
  return { status: "accepted", count: totalCount };
}

/** Queries a metric time series using Maple's typed timeseries API or PromQL for multi-label filters/grouping. */
export function* query({
  token,
  parts,
  from,
  to,
  aggregation,
  stepSeconds,
  filter,
  groupBy,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly from: number;
  readonly to: number;
  readonly aggregation: MetricAggregation;
  readonly stepSeconds?: number;
  readonly filter?: Readonly<Record<string, string>>;
  readonly groupBy?: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly status: "queried"; readonly series: Array<MetricSeries> }, MapleFailure, MapleHttp> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return yield* new MapleFailure({ message: "Metric query requires finite timestamps with `to` greater than `from`." });
  }
  const namespace = parts["namespace"] ?? "";
  const name = parts["name"] ?? "";
  const startTime = new Date(from).toISOString();
  const endTime = new Date(to).toISOString();
  const http = yield* MapleHttp;

  const catalogEntry = yield* findCatalogEntry({ token, namespace, name, startTime, endTime });
  const metricType: MapleMetricType = catalogEntry === null ? "gauge" : normalizeMapleMetricType(catalogEntry.type);

  const hasFilter = filter !== undefined && Object.keys(filter).length > 0;
  const hasMultiGroupBy = groupBy !== undefined && groupBy.length > 1;

  if (hasFilter || hasMultiGroupBy) {
    const defaultStep = Math.max(15, Math.round((to - from) / 1000 / 60));
    const resolvedStep = stepSeconds !== undefined && Number.isFinite(stepSeconds) && stepSeconds >= 1
      ? Math.round(stepSeconds)
      : defaultStep;
    const built = buildPromqlQuery({
      namespace,
      name,
      metricType,
      aggregation,
      ...(filter === undefined ? {} : { filter }),
      ...(groupBy === undefined ? {} : { groupBy }),
      stepSeconds: resolvedStep,
    });
    if (Result.isFailure(built)) {
      return yield* new MapleFailure({ message: built.failure });
    }
    const answer = yield* http.apiForm({
      apiKey: token.apiKey,
      path: ["metrics", "prometheus", "api", "v1", "query_range"],
      form: {
        query: built.success,
        start: String(from / 1000),
        end: String(to / 1000),
        step: String(resolvedStep),
      },
    });
    if (!succeeded(answer)) {
      return yield* unexpected({ answer, doing: `querying Maple metric "${name}" via PromQL` });
    }
    const series = yield* parsePrometheusMatrix(answer.text);
    return { status: "queried", series };
  }

  const singleGroupBy = groupBy !== undefined && groupBy.length === 1 ? groupBy[0] : undefined;
  const body = {
    start_time: startTime,
    end_time: endTime,
    aggregation,
    filters: {
      metric_name: name,
      metric_type: metricType,
      service_name: namespace,
    },
    ...(stepSeconds !== undefined && Number.isFinite(stepSeconds) && stepSeconds >= 1
      ? { bucket_seconds: Math.round(stepSeconds) }
      : {}),
    ...(singleGroupBy !== undefined
      ? { group_by: "attribute", group_by_attribute_key: singleGroupBy }
      : {}),
  };

  const answer = yield* http.api({
    apiKey: token.apiKey,
    method: "POST",
    path: ["metrics", "timeseries"],
    body,
  });
  if (!succeeded(answer)) {
    return yield* unexpected({ answer, doing: `querying Maple metric "${name}"` });
  }
  const parsed = yield* decoded({
    schema: V2MetricTimeseriesResponse,
    answer,
    doing: `querying Maple metric "${name}"`,
  });
  const series: Array<MetricSeries> = parsed.series.map((entry) => ({
    attributes:
      entry.group !== null
        ? singleGroupBy !== undefined
          ? { [singleGroupBy]: entry.group }
          : { group: entry.group }
        : {},
    points: entry.points
      .map((point) => ({ timestamp: Date.parse(point.timestamp), value: point.value }))
      .filter((point) => Number.isFinite(point.timestamp) && Number.isFinite(point.value)),
  }));
  return { status: "queried", series };
}
