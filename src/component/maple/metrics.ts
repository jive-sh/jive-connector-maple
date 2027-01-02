import { Array as Arr, Clock, Effect, Option, Result, Schema } from "effect";
import { metricId, type MetricBatchItem, type MetricKind, type MetricResource, type MetricSample } from "jive-resource-provider-observability";
import { PAGE_FIELDS, decoded, nextCursorOf, succeeded, unexpected } from "./answers";
import { partOf, sourceSecretOf, type AnswerOf, type CallOf } from "./call";
import { mapleFailed, type MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";
import { buildOtlpMetricsPayload, checkOtlpPartialSuccess } from "./otlp";
import { buildPromqlQuery, parsePrometheusMatrix } from "./promql";

const CATALOG_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CATALOG_LIMIT = 100;
const MAX_CATALOG_PAGES = 20;

const V2MetricEntry = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  service_name: Schema.OptionFromOptionalKey(Schema.String),
  unit: Schema.OptionFromOptionalNullOr(Schema.String),
});
const encodeUnit = Schema.encodeSync(Schema.Struct({ unit: Schema.OptionFromNullOr(Schema.String) }));

const V2MetricListResponse = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(V2MetricEntry),
    ...PAGE_FIELDS,
  }),
);

const V2MetricTimeseriesResponse = Schema.fromJsonString(
  Schema.Struct({
    series: Schema.Array(
      Schema.Struct({
        group: Schema.OptionFromNullOr(Schema.String),
        points: Schema.Array(
          Schema.Struct({
            timestamp: Schema.String,
            value: Schema.Number,
          }),
        ),
      }),
    ),
  }),
);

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
    ...encodeUnit({ unit: Option.filter(entry.unit, (unit) => unit !== "") }),
  };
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
  let maybeCursor = Option.none<string>();
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const query = {
      start_time: startTime,
      end_time: endTime,
      service_name: namespace,
      limit: String(CATALOG_LIMIT),
      ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    };
    const answer = yield* http.read({ apiKey: token.apiKey, path: ["metrics"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: "listing Maple metrics" });
    const body = yield* decoded({ schema: V2MetricListResponse, answer, doing: "listing Maple metrics" });
    for (const entry of body.data) {
      if (!seen.has(entry.name)) seen.set(entry.name, toMetricResource(namespace, entry));
    }
    maybeCursor = nextCursorOf(body);
    if (Option.isNone(maybeCursor)) break;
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
}): Effect.fn.Return<Option.Option<typeof V2MetricEntry.Type>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const answer = yield* http.read({
    apiKey: token.apiKey,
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
  return Arr.findFirst(body.data, (entry) => entry.name === name);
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
  const namespace = yield* partOf(parts, "namespace");
  const name = yield* partOf(parts, "name");
  const now = yield* Clock.currentTimeMillis;
  const maybeEntry = yield* findCatalogEntry({
    token,
    namespace,
    name,
    startTime: new Date(now - CATALOG_WINDOW_MS).toISOString(),
    endTime: new Date(now).toISOString(),
  });
  if (Option.isNone(maybeEntry)) return { status: "missing" };
  return { status: "found", resource: toMetricResource(namespace, maybeEntry.value) };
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
  const sourceSecret = yield* sourceSecretOf(token);
  if (samples.length === 0) return { status: "accepted", count: 0 };
  const namespace = yield* partOf(parts, "namespace");
  const name = yield* partOf(parts, "name");
  const http = yield* MapleHttp;
  const payload = buildOtlpMetricsPayload({ namespace, items: [{ name, samples: [...samples] }] });
  const answer = yield* http.ingest({ sourceSecret, path: ["metrics"], body: payload });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `ingesting Maple metric "${name}"` });
  yield* checkOtlpPartialSuccess(answer.text, "metrics");
  return { status: "accepted", count: samples.length };
}

/** Validates every metric name in a batch against the observability provider's `metricId` format. */
export function validateMetricBatchNames(namespace: string, metrics: ReadonlyArray<MetricBatchItem>): Effect.Effect<void, MapleFailure> {
  const maybeInvalid = Arr.findFirst(metrics, (item) => Option.isNone(metricId.fromParts({ namespace, name: item.name })));
  if (Option.isSome(maybeInvalid)) {
    return Effect.fail(mapleFailed(`Invalid metric name "${maybeInvalid.value.name}" for namespace "${namespace}".`));
  }
  return Effect.void;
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
  const sourceSecret = yield* sourceSecretOf(token);
  const namespace = yield* partOf(parts, "namespace");
  yield* validateMetricBatchNames(namespace, metrics);
  const totalCount = metrics.reduce((sum, item) => sum + item.samples.length, 0);
  if (totalCount === 0) return { status: "accepted", count: 0 };
  const http = yield* MapleHttp;
  const payload = buildOtlpMetricsPayload({ namespace, items: metrics });
  const answer = yield* http.ingest({ sourceSecret, path: ["metrics"], body: payload });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: "ingesting Maple metric batch" });
  yield* checkOtlpPartialSuccess(answer.text, "metrics");
  return { status: "accepted", count: totalCount };
}

/** Queries a metric time series using Maple's typed timeseries API or PromQL for multi-label filters/grouping. */
export function* query(asked: CallOf<"metric", "query">): Effect.fn.Return<AnswerOf<"metric", "query">, MapleFailure, MapleHttp> {
  const { token, parts, from, to, aggregation } = asked;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return yield* mapleFailed("Metric query requires finite timestamps with `to` greater than `from`.");
  }
  const namespace = yield* partOf(parts, "namespace");
  const name = yield* partOf(parts, "name");
  const startTime = new Date(from).toISOString();
  const endTime = new Date(to).toISOString();
  const http = yield* MapleHttp;

  const maybeCatalogEntry = yield* findCatalogEntry({ token, namespace, name, startTime, endTime });
  const metricType: MapleMetricType = Option.match(maybeCatalogEntry, { onNone: () => "gauge", onSome: ({ type }) => normalizeMapleMetricType(type) });

  const filter = Option.getOrElse(Option.fromUndefinedOr(asked.filter), () => ({}));
  const groupBy = Option.getOrElse(Option.fromUndefinedOr(asked.groupBy), (): ReadonlyArray<string> => []);
  const maybeStep = Option.map(
    Option.filter(Option.fromUndefinedOr(asked.stepSeconds), (seconds) => Number.isFinite(seconds) && seconds >= 1),
    Math.round,
  );

  if (Object.keys(filter).length > 0 || groupBy.length > 1) {
    const resolvedStep = Option.getOrElse(maybeStep, () => Math.max(15, Math.round((to - from) / 1000 / 60)));
    const built = buildPromqlQuery({
      namespace,
      name,
      metricType,
      aggregation,
      filter,
      groupBy,
      stepSeconds: resolvedStep,
    });
    if (Result.isFailure(built)) {
      return yield* mapleFailed(built.failure);
    }
    const answer = yield* http.sendForm({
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

  // At most one, since more go through PromQL.
  const maybeGroupBy = Arr.head(groupBy);
  const body = {
    start_time: startTime,
    end_time: endTime,
    aggregation,
    filters: {
      metric_name: name,
      metric_type: metricType,
      service_name: namespace,
    },
    ...Option.match(maybeStep, { onNone: () => ({}), onSome: (seconds) => ({ bucket_seconds: seconds }) }),
    ...Option.match(maybeGroupBy, { onNone: () => ({}), onSome: (key) => ({ group_by: "attribute", group_by_attribute_key: key }) }),
  };

  const answer = yield* http.send({
    apiKey: token.apiKey,
    method: "POST",
    path: ["metrics", "timeseries"],
    maybeBody: Option.some(body),
  });
  if (!succeeded(answer)) {
    return yield* unexpected({ answer, doing: `querying Maple metric "${name}"` });
  }
  const parsed = yield* decoded({
    schema: V2MetricTimeseriesResponse,
    answer,
    doing: `querying Maple metric "${name}"`,
  });
  const attribute = Option.getOrElse(maybeGroupBy, () => "group");
  const series = parsed.series.map((entry) => ({
    attributes: Option.match(entry.group, { onNone: () => ({}), onSome: (group) => ({ [attribute]: group }) }),
    points: entry.points
      .map((point) => ({ timestamp: Date.parse(point.timestamp), value: point.value }))
      .filter((point) => Number.isFinite(point.timestamp) && Number.isFinite(point.value)),
  }));
  return { status: "queried", series };
}
