import { Effect, Option, Result, Schema, pipe } from "effect";
import type { MetricAggregation, MetricSeries } from "jive-resource-provider-observability";
import { mapleFailed, type MapleFailure } from "./failure";

const LABEL_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const PROM_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Escapes a PromQL double-quoted string literal to prevent matcher injection. */
export function escapePromqlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

/** Converts an OpenTelemetry metric name into Maple's Prometheus metric identifier. */
export function toPromqlMetricName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_:]/g, "_");
  return /^[0-9]/.test(sanitized) ? `_${sanitized}` : sanitized;
}

/**
 * Converts an attribute key (e.g. `http.route`) to Maple's Prometheus label name (`http_route`),
 * rejecting any key containing characters that could escape a PromQL label identifier.
 */
export function toPromqlLabelName(key: string): Result.Result<string, string> {
  if (!LABEL_KEY_PATTERN.test(key)) {
    return Result.fail(`Invalid metric label key "${key}"`);
  }
  const normalized = key.replace(/[.-]/g, "_");
  if (!PROM_IDENTIFIER_PATTERN.test(normalized)) {
    return Result.fail(`Invalid metric label key "${key}"`);
  }
  return Result.succeed(normalized);
}

/**
 * Builds a PromQL expression scoped to `namespace`, with properly escaped label matchers and
 * optional grouping labels.
 */
export function buildPromqlQuery(input: {
  readonly namespace: string;
  readonly name: string;
  readonly metricType: "sum" | "gauge" | "histogram" | "exponential_histogram";
  readonly aggregation: MetricAggregation;
  readonly filter: Readonly<Record<string, string>>;
  readonly groupBy: ReadonlyArray<string>;
  readonly stepSeconds: number;
}): Result.Result<string, string> {
  const promName = toPromqlMetricName(input.name);
  const escapedNamespace = escapePromqlString(input.namespace);
  // Maple exposes `service_name` as a matcher-only alias for ServiceName / service.name,
  // avoiding collisions with datapoint attributes named `job` (for example CI job="build").
  const matchers: Array<string> = [`service_name="${escapedNamespace}"`];

  for (const [key, value] of Object.entries(input.filter)) {
    const label = toPromqlLabelName(key);
    if (Result.isFailure(label)) return label;
    if (label.success === "service_name") {
      return Result.fail(`Filter key "${key}" is reserved for namespace scoping.`);
    }
    matchers.push(`${label.success}="${escapePromqlString(value)}"`);
  }

  const groupLabels: Array<string> = [];
  for (const key of input.groupBy) {
    const label = toPromqlLabelName(key);
    if (Result.isFailure(label)) return label;
    if (!groupLabels.includes(label.success)) groupLabels.push(label.success);
  }

  const matcherList = matchers.join(", ");
  const byClause = groupLabels.length > 0 ? ` by (${groupLabels.join(", ")})` : "";
  const window = `${Math.max(1, Math.round(input.stepSeconds))}s`;
  const isHistogram = input.metricType === "histogram" || input.metricType === "exponential_histogram";

  if (isHistogram) {
    switch (input.aggregation) {
      case "p95":
      case "p99": {
        const quantile = input.aggregation === "p95" ? "0.95" : "0.99";
        const histBy = (groupLabels.includes("le") ? groupLabels : [...groupLabels, "le"]).join(", ");
        return Result.succeed(`histogram_quantile(${quantile}, sum by (${histBy}) (rate(${promName}_bucket{${matcherList}}[${window}])))`);
      }
      case "sum":
        return Result.succeed(`sum${byClause}(sum_over_time(${promName}_sum{${matcherList}}[${window}]))`);
      case "count":
        return Result.succeed(`sum${byClause}(sum_over_time(${promName}_count{${matcherList}}[${window}]))`);
      case "avg":
        return Result.succeed(
          `sum${byClause}(sum_over_time(${promName}_sum{${matcherList}}[${window}])) / sum${byClause}(sum_over_time(${promName}_count{${matcherList}}[${window}]))`,
        );
      case "min":
      case "max":
        return Result.fail(
          `Aggregation "${input.aggregation}" is not supported for histogram metric "${input.name}" in PromQL queries; Maple histograms only expose _bucket, _count, and _sum series.`,
        );
    }
  }

  switch (input.aggregation) {
    case "sum":
      return Result.succeed(`sum${byClause}(sum_over_time(${promName}{${matcherList}}[${window}]))`);
    case "count":
      return Result.succeed(`sum${byClause}(count_over_time(${promName}{${matcherList}}[${window}]))`);
    case "avg":
      return Result.succeed(
        `sum${byClause}(sum_over_time(${promName}{${matcherList}}[${window}])) / sum${byClause}(count_over_time(${promName}{${matcherList}}[${window}]))`,
      );
    case "min":
      return Result.succeed(`min${byClause}(min_over_time(${promName}{${matcherList}}[${window}]))`);
    case "max":
      return Result.succeed(`max${byClause}(max_over_time(${promName}{${matcherList}}[${window}]))`);
    case "p95":
    case "p99": {
      const quantile = input.aggregation === "p95" ? "0.95" : "0.99";
      return Result.succeed(`quantile${byClause}(${quantile}, quantile_over_time(${quantile}, ${promName}{${matcherList}}[${window}]))`);
    }
  }
}

const PrometheusMatrixSuccess = Schema.Struct({
  status: Schema.Literal("success"),
  data: Schema.Struct({
    resultType: Schema.Literal("matrix"),
    result: Schema.Array(
      Schema.Struct({
        metric: Schema.Record(Schema.String, Schema.String),
        values: Schema.Array(Schema.Tuple([Schema.Number, Schema.String])),
      }),
    ),
  }),
});

const PrometheusError = Schema.Struct({
  status: Schema.Literal("error"),
  errorType: Schema.OptionFromOptionalKey(Schema.String),
  error: Schema.OptionFromOptionalKey(Schema.String),
});

const PrometheusResponse = Schema.fromJsonString(Schema.Union([PrometheusMatrixSuccess, PrometheusError]));

/** Parses a Prometheus `/api/v1/query_range` JSON response into `MetricSeries[]`. */
export function parsePrometheusMatrix(text: string): Effect.Effect<Array<MetricSeries>, MapleFailure> {
  const parsed = Schema.decodeUnknownResult(PrometheusResponse)(text);
  if (Result.isFailure(parsed)) {
    return Effect.fail(mapleFailed("querying Maple metrics via PromQL: unexpected response shape"));
  }
  if (parsed.success.status === "error") {
    const { error, errorType } = parsed.success;
    const detail = pipe(
      error,
      Option.orElse(() => errorType),
      Option.getOrElse(() => "unknown error"),
    );
    return Effect.fail(mapleFailed(`Maple PromQL query failed: ${detail}`));
  }
  return Effect.succeed(
    parsed.success.data.result.map((entry) => ({
      attributes: entry.metric,
      points: entry.values
        .map(([unixSeconds, rawValue]) => ({
          timestamp: Math.round(unixSeconds * 1000),
          value: Number(rawValue),
        }))
        .filter((point) => Number.isFinite(point.value)),
    })),
  );
}
