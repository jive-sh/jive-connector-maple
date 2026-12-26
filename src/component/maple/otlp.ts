import { Effect, Option, Schema } from "effect";
import type { LogIngestEntry, LogSeverity, MetricBatchItem, MetricKind, MetricSample } from "jive-resource-provider-observability";
import { MapleFailure } from "./failure";

export const OTLP_SCOPE_NAME = "jive-connector-maple";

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

interface OtlpKeyValue {
  readonly key: string;
  readonly value: { readonly stringValue: string };
}

/** Converts epoch milliseconds to a 64-bit decimal nanosecond string required by Maple's OTLP/JSON decoder. */
export function toUnixNanoString(timestampMs: number): string {
  return String(BigInt(Math.round(timestampMs)) * 1_000_000n);
}

/** Builds non-empty OTLP string attributes without `null` values or empty `{}` `AnyValue`s. */
export function toOtlpAttributes(attributes: Readonly<Record<string, string>> | undefined): Array<OtlpKeyValue> {
  if (attributes === undefined) return [];
  const entries: Array<OtlpKeyValue> = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (key === "") continue;
    entries.push({ key, value: { stringValue: value } });
  }
  return entries;
}

interface OtlpNumberDataPoint {
  readonly timeUnixNano: string;
  readonly asDouble: number;
  readonly attributes?: ReadonlyArray<OtlpKeyValue>;
}

interface OtlpHistogramDataPoint {
  readonly timeUnixNano: string;
  readonly count: string;
  readonly sum: number;
  readonly bucketCounts: ReadonlyArray<string>;
  readonly explicitBounds: ReadonlyArray<number>;
  readonly attributes?: ReadonlyArray<OtlpKeyValue>;
}

interface OtlpMetric {
  readonly name: string;
  readonly unit?: string;
  readonly gauge?: { readonly dataPoints: ReadonlyArray<OtlpNumberDataPoint> };
  readonly sum?: {
    readonly aggregationTemporality: 1;
    readonly isMonotonic: true;
    readonly dataPoints: ReadonlyArray<OtlpNumberDataPoint>;
  };
  readonly histogram?: {
    readonly aggregationTemporality: 1;
    readonly dataPoints: ReadonlyArray<OtlpHistogramDataPoint>;
  };
}

function toNumberDataPoint(sample: MetricSample): OtlpNumberDataPoint {
  const attrs = toOtlpAttributes(sample.attributes);
  return {
    timeUnixNano: toUnixNanoString(sample.timestamp),
    asDouble: sample.value,
    ...(attrs.length > 0 ? { attributes: attrs } : {}),
  };
}

function toHistogramDataPoint(sample: MetricSample): OtlpHistogramDataPoint {
  const attrs = toOtlpAttributes(sample.attributes);
  return {
    timeUnixNano: toUnixNanoString(sample.timestamp),
    count: "1",
    sum: sample.value,
    bucketCounts: ["1"],
    explicitBounds: [],
    ...(attrs.length > 0 ? { attributes: attrs } : {}),
  };
}

/** Builds an OTLP/HTTP JSON `ExportMetricsServiceRequest` body (`resourceMetrics` camelCase root). */
export function buildOtlpMetricsPayload(input: {
  readonly namespace: string;
  readonly items: ReadonlyArray<MetricBatchItem>;
}) {
  const metrics: Array<OtlpMetric> = [];
  for (const item of input.items) {
    if (item.samples.length === 0) continue;
    const byKind = new Map<MetricKind, Array<MetricSample>>();
    for (const sample of item.samples) {
      const existing = byKind.get(sample.kind);
      if (existing === undefined) byKind.set(sample.kind, [sample]);
      else existing.push(sample);
    }
    const unitField = item.unit !== undefined && item.unit !== "" ? { unit: item.unit } : {};
    for (const [kind, samples] of byKind) {
      if (kind === "gauge") {
        metrics.push({
          name: item.name,
          ...unitField,
          gauge: { dataPoints: samples.map(toNumberDataPoint) },
        });
      } else if (kind === "counter") {
        metrics.push({
          name: item.name,
          ...unitField,
          sum: {
            aggregationTemporality: 1,
            isMonotonic: true,
            dataPoints: samples.map(toNumberDataPoint),
          },
        });
      } else {
        metrics.push({
          name: item.name,
          ...unitField,
          histogram: {
            aggregationTemporality: 1,
            dataPoints: samples.map(toHistogramDataPoint),
          },
        });
      }
    }
  }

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
            metrics,
          },
        ],
      },
    ],
  };
}

/** Builds an OTLP/HTTP JSON `ExportLogsServiceRequest` body (`resourceLogs` camelCase root). */
export function buildOtlpLogsPayload(input: {
  readonly namespace: string;
  readonly stream: string;
  readonly entries: ReadonlyArray<LogIngestEntry>;
}) {
  const logRecords = input.entries.map((entry) => {
    const severity = LOG_SEVERITY_TO_OTLP[entry.severity];
    const timeUnixNano = toUnixNanoString(entry.timestamp);
    const attrs = toOtlpAttributes(entry.attributes);
    return {
      timeUnixNano,
      observedTimeUnixNano: timeUnixNano,
      severityNumber: severity.number,
      severityText: severity.text,
      body: { stringValue: entry.body },
      ...(attrs.length > 0 ? { attributes: attrs } : {}),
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

const OtlpPartialSuccessResponse = Schema.fromJsonString(Schema.Struct({
  partialSuccess: Schema.optionalKey(Schema.Struct({
    rejectedDataPoints: Schema.optionalKey(NumericOrStringCount),
    rejectedLogRecords: Schema.optionalKey(NumericOrStringCount),
    errorMessage: Schema.optionalKey(Schema.String),
  })),
}));

const toCount = (value: number | string | undefined): number => {
  if (value === undefined) return 0;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** Fails if an OTLP HTTP 2xx response reports any rejected data points or log records in `partialSuccess`. */
export function checkOtlpPartialSuccess(
  responseText: string,
  signal: "metrics" | "logs",
): Effect.Effect<void, MapleFailure> {
  if (responseText.trim() === "") return Effect.void;
  const maybeParsed = Schema.decodeUnknownOption(OtlpPartialSuccessResponse)(responseText);
  if (Option.isNone(maybeParsed)) return Effect.void;
  const partial = maybeParsed.value.partialSuccess;
  if (partial === undefined) return Effect.void;
  const rejected = signal === "metrics"
    ? toCount(partial.rejectedDataPoints)
    : toCount(partial.rejectedLogRecords);
  if (rejected > 0) {
    const detail = partial.errorMessage && partial.errorMessage.trim() !== "" ? `: ${partial.errorMessage}` : "";
    const noun = signal === "metrics" ? "metric data point(s)" : "log record(s)";
    return Effect.fail(new MapleFailure({ message: `Maple rejected ${rejected} ${noun}${detail}` }));
  }
  return Effect.void;
}
