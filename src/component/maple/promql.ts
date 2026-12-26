import { Effect, Result, Schema } from "effect";
import type { MetricAggregation, MetricSeries } from "jive-resource-provider-observability";
import { MapleFailure } from "./failure";

const LABEL_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const PROM_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Escapes a PromQL double-quoted string literal to prevent matcher injection. */
export function escapePromqlString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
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
  readonly filter?: Readonly<Record<string, string>>;
  readonly groupBy?: ReadonlyArray<string>;
  readonly stepSeconds: number;
}): Result.Result<string, string> {
  const promName = toPromqlMetricName(input.name);
  const escapedNamespace = escapePromqlString(input.namespace);
  // Maple sets `job` to `<service.namespace>/<service.name>` when service.namespace is present,
  // or `<service.name>` otherwise. Both match strictly for this namespace (alphanumeric + _ / -).
  const matchers: Array<string> = [`job=~"${escapedNamespace}(/${escapedNamespace})?"`];

  if (input.filter !== undefined) {
    for (const [key, value] of Object.entries(input.filter)) {
      const label = toPromqlLabelName(key);
      if (Result.isFailure(label)) return label;
      matchers.push(`${label.success}="${escapePromqlString(value)}"`);
    }
  }

  const groupLabels: Array<string> = [];
  if (input.groupBy !== undefined) {
    for (const key of input.groupBy) {
      const label = toPromqlLabelName(key);
      if (Result.isFailure(label)) return label;
      if (!groupLabels.includes(label.success)) groupLabels.push(label.success);
    }
  }

  const matcherList = matchers.join(", ");
  const byClause = groupLabels.length > 0 ? ` by (${groupLabels.join(", ")})` : "";
  const isHistogram = input.metricType === "histogram" || input.metricType === "exponential_histogram";

  if (input.aggregation === "p95" || input.aggregation === "p99") {
    const quantile = input.aggregation === "p95" ? "0.95" : "0.99";
    if (isHistogram) {
      const rateWindow = `${Math.max(1, Math.round(input.stepSeconds))}s`;
      const histBy = [...groupLabels, "le"].join(", ");
      return Result.succeed(
        `histogram_quantile(${quantile}, sum by (${histBy}) (rate(${promName}_bucket{${matcherList}}[${rateWindow}])))`,
      );
    }
    return Result.succeed(`quantile${byClause}(${quantile}, ${promName}{${matcherList}})`);
  }

  return Result.succeed(`${input.aggregation}${byClause}(${promName}{${matcherList}})`);
}

const PrometheusMatrixSuccess = Schema.Struct({
  status: Schema.Literal("success"),
  data: Schema.Struct({
    resultType: Schema.Literal("matrix"),
    result: Schema.Array(Schema.Struct({
      metric: Schema.Record(Schema.String, Schema.String),
      values: Schema.Array(Schema.Tuple([Schema.Number, Schema.String])),
    })),
  }),
});

const PrometheusError = Schema.Struct({
  status: Schema.Literal("error"),
  errorType: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

const PrometheusResponse = Schema.fromJsonString(Schema.Union([PrometheusMatrixSuccess, PrometheusError]));

/** Parses a Prometheus `/api/v1/query_range` JSON response into `MetricSeries[]`. */
export function parsePrometheusMatrix(text: string): Effect.Effect<Array<MetricSeries>, MapleFailure> {
  const parsed = Schema.decodeUnknownResult(PrometheusResponse)(text);
  if (Result.isFailure(parsed)) {
    return Effect.fail(new MapleFailure({ message: "querying Maple metrics via PromQL: unexpected response shape" }));
  }
  if (parsed.success.status === "error") {
    const detail = parsed.success.error ?? parsed.success.errorType ?? "unknown error";
    return Effect.fail(new MapleFailure({ message: `Maple PromQL query failed: ${detail}` }));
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
