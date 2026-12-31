import { Array as Arr, Effect, Option, Schema } from "effect";
import type { LogIngestEntry, LogSeverity, MetricBatchItem, MetricKind, MetricSample } from "jive-resource-provider-observability";
import { mapleFailed, type MapleFailure } from "./failure";

export const OTLP_SCOPE_NAME = "jive-connector-maple";

/** Default OpenTelemetry explicit histogram bucket upper bounds for non-duration or unitless metrics. */
export const HISTOGRAM_BOUNDS_DEFAULT: ReadonlyArray<number> = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000];

/** Explicit histogram bucket upper bounds (in ms) from 5ms up to 30m for millisecond-unit metrics. */
export const HISTOGRAM_BOUNDS_MS: ReadonlyArray<number> = [...HISTOGRAM_BOUNDS_DEFAULT.slice(1), 30000, 60000, 120000, 300000, 600000, 1800000];

/** Explicit histogram bucket upper bounds (in s) from 5ms up to 30m for second-unit metrics. */
export const HISTOGRAM_BOUNDS_SECONDS: ReadonlyArray<number> = HISTOGRAM_BOUNDS_MS.map((ms) => ms / 1000);

/** Selects explicit histogram bucket upper bounds appropriate for the metric's unit. */
export function histogramBoundsForUnit(maybeUnit: Option.Option<string>): ReadonlyArray<number> {
  return Option.match(maybeUnit, {
    onNone: () => HISTOGRAM_BOUNDS_DEFAULT,
    onSome: (unit) => {
      switch (unit) {
        case "ms":
          return HISTOGRAM_BOUNDS_MS;
        case "s":
          return HISTOGRAM_BOUNDS_SECONDS;
        default:
          return HISTOGRAM_BOUNDS_DEFAULT;
      }
    },
  });
}

/** Non-cumulative OTLP `bucketCounts` placing one observation in the first bucket with `value <= bound`, or `+Inf` overflow. */
export function bucketCountsForValue(value: number, bounds: ReadonlyArray<number>): Array<string> {
  const found = bounds.findIndex((bound) => value <= bound);
  const bucketIndex = found === -1 ? bounds.length : found;
  const counts: Array<string> = [];
  for (let index = 0; index <= bounds.length; index += 1) {
    counts.push(index === bucketIndex ? "1" : "0");
  }
  return counts;
}

/** Canonical OTLP severity numbers and texts matching `LogSeverity`. */
export const LOG_SEVERITY_TO_OTLP: Readonly<Record<LogSeverity, { readonly number: number; readonly text: string }>> = {
  debug: { number: 5, text: "DEBUG" },
  info: { number: 9, text: "INFO" },
  warn: { number: 13, text: "WARN" },
  error: { number: 17, text: "ERROR" },
  fatal: { number: 21, text: "FATAL" },
};

/** Maps a Maple/OTLP severity number and optional text back to `LogSeverity`. */
export function otlpSeverityToLogSeverity(severityNumber: number, severityText: string): LogSeverity {
  if (severityNumber >= 21) return "fatal";
  if (severityNumber >= 17) return "error";
  if (severityNumber >= 13) return "warn";
  if (severityNumber >= 9) return "info";
  if (severityNumber >= 1) return "debug";
  const upper = severityText.trim().toUpperCase();
  if (upper.startsWith("FATAL") || upper === "CRITICAL") return "fatal";
  if (upper.startsWith("ERR")) return "error";
  if (upper.startsWith("WARN")) return "warn";
  if (upper.startsWith("INFO")) return "info";
  return "debug";
}

/** Converts epoch milliseconds to a 64-bit decimal nanosecond string required by Maple's OTLP/JSON decoder. */
export function toUnixNanoString(timestampMs: number): string {
  return String(BigInt(Math.round(timestampMs)) * 1_000_000n);
}

/** The `attributes` field of a data point or log record: non-empty OTLP string attributes, or no field where there are none. */
function attributesField(maybeAttributes: Option.Option<Readonly<Record<string, string>>>) {
  const attributes = Object.entries(Option.getOrElse(maybeAttributes, () => ({})))
    .filter(([key]) => key !== "")
    .map(([key, value]) => ({ key, value: { stringValue: value } }));
  return attributes.length > 0 ? { attributes } : {};
}

const toNumberDataPoint = (sample: MetricSample) => ({
  timeUnixNano: toUnixNanoString(sample.timestamp),
  asDouble: sample.value,
  ...attributesField(Option.fromUndefinedOr(sample.attributes)),
});

const toHistogramDataPoint = (bounds: ReadonlyArray<number>) => (sample: MetricSample) => ({
  timeUnixNano: toUnixNanoString(sample.timestamp),
  count: "1",
  sum: sample.value,
  min: sample.value,
  max: sample.value,
  bucketCounts: bucketCountsForValue(sample.value, bounds),
  explicitBounds: [...bounds],
  ...attributesField(Option.fromUndefinedOr(sample.attributes)),
});

/** The field an OTLP metric of that kind holds its data points in. */
function dataOf(kind: MetricKind, samples: ReadonlyArray<MetricSample>, maybeUnit: Option.Option<string>) {
  switch (kind) {
    case "gauge":
      return { gauge: { dataPoints: samples.map(toNumberDataPoint) } };
    case "counter":
      return { sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: samples.map(toNumberDataPoint) } };
    case "histogram": {
      const bounds = histogramBoundsForUnit(maybeUnit);
      return { histogram: { aggregationTemporality: 1, dataPoints: samples.map(toHistogramDataPoint(bounds)) } };
    }
  }
}

/** One OTLP metric for each kind of sample the item has, in the order the kinds first appear. */
const toOtlpMetrics = (item: MetricBatchItem) => {
  const maybeUnit = Option.filter(Option.fromUndefinedOr(item.unit), (unit) => unit !== "");
  return Arr.dedupe(item.samples.map(({ kind }) => kind)).map((kind) => ({
    name: item.name,
    ...Option.match(maybeUnit, { onNone: () => ({}), onSome: (unit) => ({ unit }) }),
    ...dataOf(
      kind,
      item.samples.filter((sample) => sample.kind === kind),
      maybeUnit,
    ),
  }));
};

/** Builds an OTLP/HTTP JSON `ExportMetricsServiceRequest` body (`resourceMetrics` camelCase root). */
export function buildOtlpMetricsPayload(input: { readonly namespace: string; readonly items: ReadonlyArray<MetricBatchItem> }) {
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: "service.namespace", value: { stringValue: input.namespace } },
            { key: "service.name", value: { stringValue: input.namespace } },
          ],
        },
        scopeMetrics: [
          {
            scope: { name: OTLP_SCOPE_NAME },
            metrics: input.items.flatMap(toOtlpMetrics),
          },
        ],
      },
    ],
  };
}

/** Builds an OTLP/HTTP JSON `ExportLogsServiceRequest` body (`resourceLogs` camelCase root). */
export function buildOtlpLogsPayload(input: { readonly namespace: string; readonly stream: string; readonly entries: ReadonlyArray<LogIngestEntry> }) {
  const logRecords = input.entries.map((entry) => {
    const severity = LOG_SEVERITY_TO_OTLP[entry.severity];
    const timeUnixNano = toUnixNanoString(entry.timestamp);
    return {
      timeUnixNano,
      observedTimeUnixNano: timeUnixNano,
      severityNumber: severity.number,
      severityText: severity.text,
      body: { stringValue: entry.body },
      ...attributesField(Option.fromUndefinedOr(entry.attributes)),
    };
  });

  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: "service.namespace", value: { stringValue: input.namespace } },
            { key: "service.name", value: { stringValue: input.stream } },
          ],
        },
        scopeLogs: [
          {
            scope: { name: OTLP_SCOPE_NAME },
            logRecords,
          },
        ],
      },
    ],
  };
}

const NumericOrStringCount = Schema.Union([Schema.Number, Schema.String]);

const OtlpPartialSuccessResponse = Schema.fromJsonString(
  Schema.Struct({
    partialSuccess: Schema.OptionFromOptionalKey(
      Schema.Struct({
        rejectedDataPoints: Schema.OptionFromOptionalKey(NumericOrStringCount),
        rejectedLogRecords: Schema.OptionFromOptionalKey(NumericOrStringCount),
        errorMessage: Schema.OptionFromOptionalKey(Schema.String),
      }),
    ),
  }),
);

const toCount = (maybeCount: Option.Option<number | string>): number =>
  Option.getOrElse(Option.filter(Option.map(maybeCount, Number), Number.isFinite), () => 0);

/** Fails if an OTLP HTTP 2xx response reports any rejected data points or log records in `partialSuccess`. */
export function checkOtlpPartialSuccess(responseText: string, signal: "metrics" | "logs"): Effect.Effect<void, MapleFailure> {
  if (responseText.trim() === "") return Effect.void;
  const maybePartial = Option.flatMap(Schema.decodeUnknownOption(OtlpPartialSuccessResponse)(responseText), ({ partialSuccess }) => partialSuccess);
  if (Option.isNone(maybePartial)) return Effect.void;
  const partial = maybePartial.value;
  const rejected = signal === "metrics" ? toCount(partial.rejectedDataPoints) : toCount(partial.rejectedLogRecords);
  if (rejected > 0) {
    const detail = Option.match(
      Option.filter(partial.errorMessage, (message) => message.trim() !== ""),
      { onNone: () => "", onSome: (message) => `: ${message}` },
    );
    const noun = signal === "metrics" ? "metric data point(s)" : "log record(s)";
    return Effect.fail(mapleFailed(`Maple rejected ${rejected} ${noun}${detail}`));
  }
  return Effect.void;
}
