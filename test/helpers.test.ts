import { describe, expect, test } from "bun:test";
import { Effect, Option, Result } from "effect";
import { credentialFor, needsIngestSource, resourcesCoveredBy } from "../src/credential";
import { mapleIdentity } from "../src/identity";
import { errorDetailOf, unexpected } from "../src/component/maple/answers";
import {
  encodeDashboardVariable,
  encodeDashboardWidget,
  encodeTimeRange,
  panelTypeToMaple,
  parseWhereClause,
  promqlDisplayTypeFor,
} from "../src/component/maple/dashboards";
import {
  buildMapleRuleQueryFields,
  quoteWhereClauseValue,
  validateMonitorName,
  validateNamespaceTag,
  validateThreshold,
  validateWindowSeconds,
} from "../src/component/maple/monitors";
import {
  HISTOGRAM_BOUNDS_DEFAULT,
  HISTOGRAM_BOUNDS_MS,
  HISTOGRAM_BOUNDS_SECONDS,
  bucketCountsForValue,
  buildOtlpLogsPayload,
  buildOtlpMetricsPayload,
  checkOtlpPartialSuccess,
  histogramBoundsForUnit,
  otlpSeverityToLogSeverity,
  toUnixNanoString,
} from "../src/component/maple/otlp";
import { buildPromqlQuery, escapePromqlString, parsePrometheusMatrix, toPromqlLabelName } from "../src/component/maple/promql";
import { MAX_PUBLIC_ID_BODY_LENGTH, decodeMaplePublicId, type MaplePublicIdPrefix } from "../src/component/maple/publicId";
import { MAPLE_ORIGINS } from "../src/regions";
import { wire } from "./fake-maple";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));

describe("identity and regions", () => {
  test("mapleIdentity declares device-code sign-in with no inputs, that reaches the whole account", () => {
    expect(mapleIdentity).toEqual({
      system: "maple",
      name: "Maple",
      signIn: {
        _tag: "Offered",
        canonicalType: "account",
        label: "Account (device sign-in)",
        description: "Sign in with your Maple account via device authorization.",
        declaration: {
          signInHost: "app.maple.dev",
          inputs: [],
          steps: [{ kind: "device-code" }, { kind: "done" }],
        },
      },
      reach: "account",
      passkeySites: [],
    });
  });

  test("a sign-in opens the pages of both regions alone", () => {
    expect(MAPLE_ORIGINS).toEqual(["https://app.maple.dev", "https://app.eu.maple.dev"]);
  });
});

describe("credentials and permissions", () => {
  test("computes minimal permissions and source requirement per resource", () => {
    const monitorOnly = [{ provider: "observability", resourceType: "monitor" }];
    expect(needsIngestSource(monitorOnly)).toBe(false);
    expect(credentialFor({ requested: monitorOnly }).request.scopes).toEqual(["telemetry:read", "alerts:manage"]);

    const allFour = [
      { provider: "observability", resourceType: "metric" },
      { provider: "observability", resourceType: "monitor" },
      { provider: "observability", resourceType: "log" },
      { provider: "observability", resourceType: "dashboard" },
    ];
    expect(needsIngestSource(allFour)).toBe(true);
    expect(credentialFor({ requested: allFour }).request.scopes).toEqual(["telemetry:read", "sources:manage", "alerts:manage", "dashboards:edit"]);

    const dashboardOnly = [{ provider: "observability", resourceType: "dashboard" }];
    expect(needsIngestSource(dashboardOnly)).toBe(false);
    expect(credentialFor({ requested: dashboardOnly }).request.scopes).toEqual(["telemetry:read", "dashboards:edit"]);
  });
});

test("rejects namespace-limited roles and requires ingest source for metric/log", () => {
  const permissions = ["telemetry:read", "sources:manage", "alerts:manage", "dashboards:edit"];
  expect(resourcesCoveredBy({ permissions, maybeNamespaces: Option.some(["prod"]), hasIngestSource: true })).toEqual([]);
  expect(resourcesCoveredBy({ permissions, maybeNamespaces: Option.none(), hasIngestSource: false })).toEqual([
    { provider: "observability", resourceType: "monitor" },
    { provider: "observability", resourceType: "dashboard" },
  ]);
});

describe("OTLP/HTTP JSON builders", () => {
  test("formats 64-bit timeUnixNano decimal strings accurately", () => {
    expect(toUnixNanoString(1_735_000_000_123)).toBe("1735000000123000000");
  });

  test("builds resourceMetrics for gauge, counter, and histogram without null or empty AnyValue", () => {
    const payload = buildOtlpMetricsPayload({
      namespace: "prod",
      items: [
        {
          name: "http.requests",
          unit: "1",
          samples: [
            { timestamp: 1_700_000_000_000, value: 42, kind: "counter", attributes: { route: "/checkout" } },
            { timestamp: 1_700_000_001_000, value: 0.75, kind: "gauge" },
            { timestamp: 1_700_000_002_000, value: 120.5, kind: "histogram", attributes: { status: "200" } },
          ],
        },
      ],
    });
    const counter = {
      aggregationTemporality: 1,
      isMonotonic: true,
      dataPoints: [
        {
          timeUnixNano: "1700000000000000000",
          asDouble: 42,
          attributes: [{ key: "route", value: { stringValue: "/checkout" } }],
        },
      ],
    };
    const gauge = { dataPoints: [{ timeUnixNano: "1700000001000000000", asDouble: 0.75 }] };
    const histogram = {
      aggregationTemporality: 1,
      dataPoints: [
        {
          timeUnixNano: "1700000002000000000",
          count: "1",
          sum: 120.5,
          min: 120.5,
          max: 120.5,
          bucketCounts: ["0", "0", "0", "0", "0", "0", "0", "1", "0", "0", "0", "0", "0", "0", "0", "0"],
          explicitBounds: [...HISTOGRAM_BOUNDS_DEFAULT],
          attributes: [{ key: "status", value: { stringValue: "200" } }],
        },
      ],
    };
    // As it is sent, so in this order of fields too.
    expect(JSON.stringify(payload)).toBe(
      JSON.stringify({
        resourceMetrics: [
          {
            resource: {
              attributes: [
                { key: "service.namespace", value: { stringValue: "prod" } },
                { key: "service.name", value: { stringValue: "prod" } },
              ],
            },
            scopeMetrics: [
              {
                scope: { name: "jive-connector-maple" },
                metrics: [
                  { name: "http.requests", unit: "1", sum: counter },
                  { name: "http.requests", unit: "1", gauge },
                  { name: "http.requests", unit: "1", histogram },
                ],
              },
            ],
          },
        ],
      }),
    );
  });

  test("gathers an item's samples by kind, and leaves out a blank unit and nameless attributes", () => {
    const sample = (kind: "gauge" | "counter", timestamp: number) => ({ timestamp, value: timestamp, kind, attributes: { "": "nameless" } });
    const point = (timestamp: number) => ({ timeUnixNano: `${timestamp}000000`, asDouble: timestamp });
    const payload = buildOtlpMetricsPayload({
      namespace: "prod",
      items: [
        { name: "none", samples: [] },
        { name: "m", unit: "", samples: [sample("counter", 1), sample("gauge", 2), sample("counter", 3)] },
      ],
    });
    expect(payload.resourceMetrics.flatMap(({ scopeMetrics }) => scopeMetrics.map(({ metrics }) => JSON.stringify(metrics)))).toEqual([
      JSON.stringify([
        { name: "m", sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [point(1), point(3)] } },
        { name: "m", gauge: { dataPoints: [point(2)] } },
      ]),
    ]);
  });

  test("selects unit-aware explicit histogram bounds for ms, s, and default units", () => {
    expect(histogramBoundsForUnit(Option.some("ms"))).toEqual(HISTOGRAM_BOUNDS_MS);
    expect(histogramBoundsForUnit(Option.some("s"))).toEqual(HISTOGRAM_BOUNDS_SECONDS);
    expect(histogramBoundsForUnit(Option.some("bytes"))).toEqual(HISTOGRAM_BOUNDS_DEFAULT);
    expect(histogramBoundsForUnit(Option.none())).toEqual(HISTOGRAM_BOUNDS_DEFAULT);
    expect(HISTOGRAM_BOUNDS_MS).toEqual([5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000, 30000, 60000, 120000, 300000, 600000, 1800000]);
    expect(HISTOGRAM_BOUNDS_SECONDS).toEqual([0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 120, 300, 600, 1800]);
    expect(HISTOGRAM_BOUNDS_DEFAULT).toEqual([0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000]);

    const unitlessPayload = buildOtlpMetricsPayload({
      namespace: "prod",
      items: [{ name: "request.size", samples: [{ timestamp: 1_700_000_000_000, value: 40, kind: "histogram" }] }],
    });
    const unitlessPoints = unitlessPayload.resourceMetrics.flatMap(({ scopeMetrics }) =>
      scopeMetrics.flatMap(({ metrics }) => metrics.flatMap((metric) => ("histogram" in metric ? metric.histogram.dataPoints : []))),
    );
    expect(unitlessPoints).toEqual([
      {
        timeUnixNano: "1700000000000000000",
        count: "1",
        sum: 40,
        min: 40,
        max: 40,
        bucketCounts: bucketCountsForValue(40, HISTOGRAM_BOUNDS_DEFAULT),
        explicitBounds: [...HISTOGRAM_BOUNDS_DEFAULT],
      },
    ]);
  });

  test.each([
    { name: "negative value into bucket 0", unit: "ms", value: -10, bounds: HISTOGRAM_BOUNDS_MS, bucket: 0 },
    { name: "value below first bound into bucket 0", unit: "ms", value: 2, bounds: HISTOGRAM_BOUNDS_MS, bucket: 0 },
    { name: "value equal to first bound into bucket 0", unit: "ms", value: 5, bounds: HISTOGRAM_BOUNDS_MS, bucket: 0 },
    { name: "value equal to interior ms bound", unit: "ms", value: 100, bounds: HISTOGRAM_BOUNDS_MS, bucket: 5 },
    { name: "value just above interior ms bound", unit: "ms", value: 100.1, bounds: HISTOGRAM_BOUNDS_MS, bucket: 6 },
    { name: "value equal to last ms bound", unit: "ms", value: 1800000, bounds: HISTOGRAM_BOUNDS_MS, bucket: 19 },
    { name: "overflow value above last ms bound", unit: "ms", value: 1800001, bounds: HISTOGRAM_BOUNDS_MS, bucket: 20 },
    { name: "value equal to second bound", unit: "s", value: 0.5, bounds: HISTOGRAM_BOUNDS_SECONDS, bucket: 7 },
    { name: "overflow value above last second bound", unit: "s", value: 3600, bounds: HISTOGRAM_BOUNDS_SECONDS, bucket: 20 },
    { name: "zero into default bucket 0", unit: "", value: 0, bounds: HISTOGRAM_BOUNDS_DEFAULT, bucket: 0 },
    { name: "negative into default bucket 0", unit: "", value: -1, bounds: HISTOGRAM_BOUNDS_DEFAULT, bucket: 0 },
    { name: "overflow above default bounds", unit: "1", value: 25000, bounds: HISTOGRAM_BOUNDS_DEFAULT, bucket: 15 },
  ])("places $name", ({ unit, value, bounds, bucket }) => {
    const counts = bucketCountsForValue(value, bounds);
    expect(counts).toHaveLength(bounds.length + 1);
    expect(counts.filter((count) => count === "1")).toHaveLength(1);
    expect(counts.filter((count) => count === "0")).toHaveLength(bounds.length);
    expect(counts.indexOf("1")).toBe(bucket);

    const payload = buildOtlpMetricsPayload({
      namespace: "cicd",
      items: [{ name: "ci.step.duration", unit, samples: [{ timestamp: 1_700_000_000_000, value, kind: "histogram" }] }],
    });
    const metrics = payload.resourceMetrics.flatMap(({ scopeMetrics }) => scopeMetrics.flatMap(({ metrics: list }) => list));
    const points = metrics.flatMap((metric) => ("histogram" in metric ? metric.histogram.dataPoints : []));
    expect(points).toEqual([
      {
        timeUnixNano: "1700000000000000000",
        count: "1",
        sum: value,
        min: value,
        max: value,
        bucketCounts: counts,
        explicitBounds: [...bounds],
      },
    ]);
  });

  test("builds resourceLogs with canonical OTLP severities 5/9/13/17/21", () => {
    const payload = buildOtlpLogsPayload({
      namespace: "prod",
      stream: "api-gateway",
      entries: [
        { timestamp: 1_700_000_000_000, severity: "debug", body: "d" },
        { timestamp: 1_700_000_000_001, severity: "info", body: "i" },
        { timestamp: 1_700_000_000_002, severity: "warn", body: "w" },
        { timestamp: 1_700_000_000_003, severity: "error", body: "e", attributes: { request_id: "req_1" } },
        { timestamp: 1_700_000_000_004, severity: "fatal", body: "f" },
      ],
    });
    const records = payload.resourceLogs.flatMap(({ scopeLogs }) => scopeLogs.flatMap(({ logRecords }) => logRecords));
    expect(records.map(({ severityNumber, severityText }) => ({ severityNumber, severityText }))).toEqual([
      { severityNumber: 5, severityText: "DEBUG" },
      { severityNumber: 9, severityText: "INFO" },
      { severityNumber: 13, severityText: "WARN" },
      { severityNumber: 17, severityText: "ERROR" },
      { severityNumber: 21, severityText: "FATAL" },
    ]);
    expect(payload.resourceLogs.map(({ resource }) => resource.attributes)).toEqual([
      [
        { key: "service.namespace", value: { stringValue: "prod" } },
        { key: "service.name", value: { stringValue: "api-gateway" } },
      ],
    ]);
    expect(otlpSeverityToLogSeverity(17, "ERROR")).toBe("error");
    expect(otlpSeverityToLogSeverity(0, "WARN")).toBe("warn");
  });

  test("checkOtlpPartialSuccess fails when rejectedDataPoints or rejectedLogRecords > 0", async () => {
    const failed = (message: string) => ({ failure: expect.objectContaining({ message }) });
    const rejectedMetrics = JSON.stringify({ partialSuccess: { rejectedDataPoints: "2", errorMessage: "bad timestamp" } });
    expect(await run(checkOtlpPartialSuccess(rejectedMetrics, "metrics"))).toMatchObject(failed("Maple rejected 2 metric data point(s): bad timestamp"));
    expect(Result.isSuccess(await run(checkOtlpPartialSuccess(rejectedMetrics, "logs")))).toBe(true);

    const rejectedLogs = JSON.stringify({ partialSuccess: { rejectedLogRecords: 1 } });
    expect(await run(checkOtlpPartialSuccess(rejectedLogs, "logs"))).toMatchObject(failed("Maple rejected 1 log record(s)"));
    expect(Result.isSuccess(await run(checkOtlpPartialSuccess(rejectedLogs, "metrics")))).toBe(true);
  });

  test.each([
    { name: "no text", answer: " " },
    { name: "text that isn't JSON", answer: "accepted" },
    { name: "no word of it", answer: "{}" },
    { name: "no count", answer: '{"partialSuccess":{"errorMessage":"a warning"}}' },
    { name: "none rejected", answer: '{"partialSuccess":{"rejectedDataPoints":"0"}}' },
    { name: "a count that isn't one", answer: '{"partialSuccess":{"rejectedDataPoints":"some"}}' },
  ])("checkOtlpPartialSuccess takes $name as success", async ({ answer }) => {
    expect(Result.isSuccess(await run(checkOtlpPartialSuccess(answer, "metrics")))).toBe(true);
  });
});

describe("PromQL builder and escaping", () => {
  test("escapes quotes, backslashes, and control chars against PromQL injection", () => {
    expect(escapePromqlString('a"b\\c\nd\te')).toBe('a\\"b\\\\c\\nd\\te');
    const badKey = toPromqlLabelName('env"} or 1==1 #');
    expect(Result.isFailure(badKey)).toBe(true);

    const built = buildPromqlQuery({
      namespace: "prod",
      name: "http.server.duration",
      metricType: "histogram",
      aggregation: "p95",
      filter: { "http.route": '/api/"quoted"\\path' },
      groupBy: ["http.method", "status.code"],
      stepSeconds: 60,
    });
    expect(built).toEqual(
      Result.succeed(
        'histogram_quantile(0.95, sum by (http_method, status_code, le) (rate(http_server_duration_bucket{service_name="prod", http_route="/api/\\"quoted\\"\\\\path"}[60s])))',
      ),
    );
  });

  test("scopes by service_name so datapoint job labels filter and group without colliding", () => {
    const built = buildPromqlQuery({
      namespace: "jive-sh",
      name: "ci.step.duration",
      metricType: "histogram",
      aggregation: "avg",
      filter: { job: "build" },
      groupBy: ["repository", "job"],
      stepSeconds: 1440,
    });
    expect(built).toEqual(
      Result.succeed(
        'sum by (repository, job)(sum_over_time(ci_step_duration_sum{service_name="jive-sh", job="build"}[1440s])) / sum by (repository, job)(sum_over_time(ci_step_duration_count{service_name="jive-sh", job="build"}[1440s]))',
      ),
    );
  });

  test.each([{ key: "service_name" }, { key: "service.name" }, { key: "service-name" }])("rejects reserved namespace filter key $key", ({ key }) => {
    const built = buildPromqlQuery({
      namespace: "prod",
      name: "http.requests",
      metricType: "sum",
      aggregation: "sum",
      filter: { [key]: "other" },
      groupBy: [],
      stepSeconds: 60,
    });
    expect(built).toEqual(Result.fail(`Filter key "${key}" is reserved for namespace scoping.`));
  });

  test.each([
    {
      metricType: "sum" as const,
      aggregation: "sum" as const,
      expected: 'sum by (repo, job)(sum_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "sum" as const,
      aggregation: "count" as const,
      expected: 'sum by (repo, job)(count_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "sum" as const,
      aggregation: "avg" as const,
      expected:
        'sum by (repo, job)(sum_over_time(ci_runs{service_name="prod", job="build"}[1440s])) / sum by (repo, job)(count_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "sum" as const,
      aggregation: "min" as const,
      expected: 'min by (repo, job)(min_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "sum" as const,
      aggregation: "max" as const,
      expected: 'max by (repo, job)(max_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "sum" as const,
      aggregation: "p95" as const,
      expected: 'quantile by (repo, job)(0.95, quantile_over_time(0.95, ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "sum" as const,
      aggregation: "p99" as const,
      expected: 'quantile by (repo, job)(0.99, quantile_over_time(0.99, ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "gauge" as const,
      aggregation: "sum" as const,
      expected: 'sum by (repo, job)(sum_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "gauge" as const,
      aggregation: "count" as const,
      expected: 'sum by (repo, job)(count_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "gauge" as const,
      aggregation: "avg" as const,
      expected:
        'sum by (repo, job)(sum_over_time(ci_runs{service_name="prod", job="build"}[1440s])) / sum by (repo, job)(count_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "gauge" as const,
      aggregation: "min" as const,
      expected: 'min by (repo, job)(min_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "gauge" as const,
      aggregation: "max" as const,
      expected: 'max by (repo, job)(max_over_time(ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "gauge" as const,
      aggregation: "p95" as const,
      expected: 'quantile by (repo, job)(0.95, quantile_over_time(0.95, ci_runs{service_name="prod", job="build"}[1440s]))',
    },
    {
      metricType: "gauge" as const,
      aggregation: "p99" as const,
      expected: 'quantile by (repo, job)(0.99, quantile_over_time(0.99, ci_runs{service_name="prod", job="build"}[1440s]))',
    },
  ])("wraps $metricType $aggregation in *_over_time over stepSeconds", ({ metricType, aggregation, expected }) => {
    expect(
      buildPromqlQuery({
        namespace: "prod",
        name: "ci.runs",
        metricType,
        aggregation,
        filter: { job: "build" },
        groupBy: ["repo", "job"],
        stepSeconds: 1440,
      }),
    ).toEqual(Result.succeed(expected));
  });

  test.each([
    {
      metricType: "histogram" as const,
      aggregation: "sum" as const,
      expected: 'sum(sum_over_time(ci_step_duration_sum{service_name="prod", job="deploy"}[300s]))',
    },
    {
      metricType: "histogram" as const,
      aggregation: "count" as const,
      expected: 'sum(sum_over_time(ci_step_duration_count{service_name="prod", job="deploy"}[300s]))',
    },
    {
      metricType: "histogram" as const,
      aggregation: "avg" as const,
      expected:
        'sum(sum_over_time(ci_step_duration_sum{service_name="prod", job="deploy"}[300s])) / sum(sum_over_time(ci_step_duration_count{service_name="prod", job="deploy"}[300s]))',
    },
    {
      metricType: "histogram" as const,
      aggregation: "p95" as const,
      expected: 'histogram_quantile(0.95, sum by (le) (rate(ci_step_duration_bucket{service_name="prod", job="deploy"}[300s])))',
    },
    {
      metricType: "histogram" as const,
      aggregation: "p99" as const,
      expected: 'histogram_quantile(0.99, sum by (le) (rate(ci_step_duration_bucket{service_name="prod", job="deploy"}[300s])))',
    },
    {
      metricType: "exponential_histogram" as const,
      aggregation: "sum" as const,
      expected: 'sum(sum_over_time(ci_step_duration_sum{service_name="prod", job="deploy"}[300s]))',
    },
    {
      metricType: "exponential_histogram" as const,
      aggregation: "count" as const,
      expected: 'sum(sum_over_time(ci_step_duration_count{service_name="prod", job="deploy"}[300s]))',
    },
    {
      metricType: "exponential_histogram" as const,
      aggregation: "avg" as const,
      expected:
        'sum(sum_over_time(ci_step_duration_sum{service_name="prod", job="deploy"}[300s])) / sum(sum_over_time(ci_step_duration_count{service_name="prod", job="deploy"}[300s]))',
    },
    {
      metricType: "exponential_histogram" as const,
      aggregation: "p95" as const,
      expected: 'histogram_quantile(0.95, sum by (le) (rate(ci_step_duration_bucket{service_name="prod", job="deploy"}[300s])))',
    },
    {
      metricType: "exponential_histogram" as const,
      aggregation: "p99" as const,
      expected: 'histogram_quantile(0.99, sum by (le) (rate(ci_step_duration_bucket{service_name="prod", job="deploy"}[300s])))',
    },
  ])("uses histogram suffixes for $metricType $aggregation", ({ metricType, aggregation, expected }) => {
    expect(
      buildPromqlQuery({
        namespace: "prod",
        name: "ci.step.duration",
        metricType,
        aggregation,
        filter: { job: "deploy" },
        groupBy: [],
        stepSeconds: 300,
      }),
    ).toEqual(Result.succeed(expected));
  });

  test.each([
    { metricType: "histogram" as const, aggregation: "min" as const },
    { metricType: "histogram" as const, aggregation: "max" as const },
    { metricType: "exponential_histogram" as const, aggregation: "min" as const },
    { metricType: "exponential_histogram" as const, aggregation: "max" as const },
  ])("rejects unsupported $aggregation aggregation on $metricType", ({ metricType, aggregation }) => {
    expect(
      buildPromqlQuery({
        namespace: "prod",
        name: "ci.step.duration",
        metricType,
        aggregation,
        filter: { job: "build" },
        groupBy: [],
        stepSeconds: 60,
      }),
    ).toEqual(
      Result.fail(
        `Aggregation "${aggregation}" is not supported for histogram metric "ci.step.duration" in PromQL queries; Maple histograms only expose _bucket, _count, and _sum series.`,
      ),
    );
  });

  test("groups by a label once, clamps sub-second step windows, and refuses keys PromQL can't hold", () => {
    const input = { namespace: "prod", name: "9.lives", metricType: "gauge" as const, aggregation: "p99" as const, filter: {}, stepSeconds: 60 };
    expect(buildPromqlQuery({ ...input, groupBy: ["http.method", "http-method"] })).toEqual(
      Result.succeed('quantile by (http_method)(0.99, quantile_over_time(0.99, _9_lives{service_name="prod"}[60s]))'),
    );
    expect(buildPromqlQuery({ ...input, aggregation: "sum", groupBy: [], stepSeconds: 0.4 })).toEqual(
      Result.succeed('sum(sum_over_time(_9_lives{service_name="prod"}[1s]))'),
    );
    expect(
      buildPromqlQuery({
        namespace: "prod",
        name: "http.latency",
        metricType: "histogram",
        aggregation: "p95",
        filter: {},
        groupBy: ["route", "le"],
        stepSeconds: 60,
      }),
    ).toEqual(Result.succeed('histogram_quantile(0.95, sum by (route, le) (rate(http_latency_bucket{service_name="prod"}[60s])))'));
    expect(buildPromqlQuery({ ...input, groupBy: ["a}"] })).toEqual(Result.fail('Invalid metric label key "a}"'));
    expect(Result.isSuccess(toPromqlLabelName("a".repeat(128)))).toBe(true);
    expect(Result.isFailure(toPromqlLabelName("a".repeat(129)))).toBe(true);
    expect(buildPromqlQuery({ ...input, groupBy: [], filter: { "a}": "b" } })).toEqual(Result.fail('Invalid metric label key "a}"'));
  });

  test("parses Prometheus matrix JSON into MetricSeries", async () => {
    const parsed = await Effect.runPromise(
      parsePrometheusMatrix(
        JSON.stringify({
          status: "success",
          data: {
            resultType: "matrix",
            result: [
              {
                metric: { region: "us" },
                values: [
                  [1700000000, "12.5"],
                  [1700000060, "NaN"],
                ],
              },
            ],
          },
        }),
      ),
    );
    expect(parsed).toEqual([{ attributes: { region: "us" }, points: [{ timestamp: 1700000000000, value: 12.5 }] }]);
  });
});

describe("monitor validation and query_builder_draft", () => {
  test.each([
    { name: "zero", seconds: 0, expected: Result.fail(expect.stringContaining("positive integer")) },
    { name: "negative", seconds: -60, expected: Result.fail(expect.stringContaining("positive integer")) },
    { name: "non-whole minute", seconds: 90, expected: Result.fail(expect.stringContaining("multiple of 60")) },
    { name: "above 1440 minutes", seconds: 1441 * 60, expected: Result.fail(expect.stringContaining("between 60 and 86400")) },
    { name: "1 minute", seconds: 60, expected: Result.succeed(1) },
    { name: "5 minutes", seconds: 300, expected: Result.succeed(5) },
    { name: "1440 minutes", seconds: 86400, expected: Result.succeed(1440) },
  ])("validateWindowSeconds: $name", ({ seconds, expected }) => {
    expect(validateWindowSeconds(seconds)).toEqual(expected);
  });

  test("validateNamespaceTag enforces Maple's 32-character tag cap", () => {
    expect(Result.isSuccess(validateNamespaceTag("a".repeat(29)))).toBe(true);
    expect(Result.isFailure(validateNamespaceTag("a".repeat(30)))).toBe(true);
  });

  test("quoteWhereClauseValue handles double quotes and rejects mixed quotes or newlines", () => {
    expect(quoteWhereClauseValue("checkout")).toEqual(Result.succeed('"checkout"'));
    expect(quoteWhereClauseValue('say "hi"')).toEqual(Result.succeed("'say \"hi\"'"));
    expect(Result.isFailure(quoteWhereClauseValue(`both " and '`))).toBe(true);
    expect(Result.isFailure(quoteWhereClauseValue("line1\nline2"))).toBe(true);
  });

  test("validateMonitorName trims and rejects empty or whitespace-only names", () => {
    expect(validateMonitorName("  High latency  ")).toEqual(Result.succeed("High latency"));
    expect(Result.isFailure(validateMonitorName(""))).toBe(true);
    expect(Result.isFailure(validateMonitorName("   "))).toBe(true);
  });

  test("validateThreshold accepts finite numbers and rejects NaN or Infinity", () => {
    expect(validateThreshold(0)).toEqual(Result.succeed(0));
    expect(validateThreshold(-1.5)).toEqual(Result.succeed(-1.5));
    expect(Result.isFailure(validateThreshold(Number.NaN))).toBe(true);
    expect(Result.isFailure(validateThreshold(Number.POSITIVE_INFINITY))).toBe(true);
    expect(Result.isFailure(validateThreshold(Number.NEGATIVE_INFINITY))).toBe(true);
  });

  test("buildMapleRuleQueryFields rejects blank metric names", () => {
    expect(buildMapleRuleQueryFields("prod", { kind: "metric", metric: "   ", aggregation: "max" })).toEqual(
      Result.fail("Metric monitor query requires a non-empty metric name."),
    );
  });

  test("errorDetailOf extracts structured Maple v2 error messages safely and ignores raw bodies", () => {
    const answerOf = (text: string, status = 400) => ({ status, maybeRetryAfter: Option.none<string>(), text, refusesSignIn: false });
    expect(
      errorDetailOf(
        answerOf(
          JSON.stringify({
            error: {
              code: "alert_invalid",
              message: "  Invalid alert rule:\n  at least one destination must be selected  ",
              param: "destination_ids",
            },
          }),
        ),
      ),
    ).toEqual(Option.some("Invalid alert rule: at least one destination must be selected (destination_ids)"));
    expect(errorDetailOf(answerOf(JSON.stringify({ error: { message: "a".repeat(320) } })))).toEqual(Option.some(`${"a".repeat(297)}...`));
    expect(errorDetailOf(answerOf(JSON.stringify({ error: "plain_secret_text" })))).toEqual(Option.none());
    expect(errorDetailOf(answerOf("<html>502 Bad Gateway</html>", 502))).toEqual(Option.none());
    expect(errorDetailOf(answerOf(JSON.stringify({ error: { type: "permission_error", code: "insufficient_scope" } }), 403))).toEqual(Option.none());
    expect(
      unexpected({
        answer: answerOf(JSON.stringify({ error: { message: "Invalid alert rule: missing destination" } }), 400),
        doing: 'creating Maple monitor "CPU"',
      }).message,
    ).toBe('creating Maple monitor "CPU": Maple answered HTTP 400: Invalid alert rule: missing destination');
  });

  test("buildMapleRuleQueryFields conforms to @maple/query-model for metric, log, and raw", () => {
    const metricFields = buildMapleRuleQueryFields("prod", {
      kind: "metric",
      metric: "http.errors",
      aggregation: "sum",
      filter: { route: "/pay" },
    });
    expect(metricFields).toEqual(
      Result.succeed({
        signal_type: "builder_query",
        environments: [],
        query_builder_draft: {
          id: "q",
          name: "A",
          dataSource: "metrics",
          metricName: "http.errors",
          aggregation: "sum",
          whereClause: 'service.name = "prod" AND attr.route = "/pay"',
        },
        ...wire('{"raw_query_sql":null,"raw_query_reducer":null}'),
      }),
    );

    const logFields = buildMapleRuleQueryFields("prod", {
      kind: "log",
      search: "timeout",
      severity: "error",
      filter: { service: "worker" },
    });
    expect(logFields).toEqual(
      Result.succeed({
        signal_type: "builder_query",
        environments: [],
        query_builder_draft: {
          id: "q",
          name: "A",
          dataSource: "logs",
          aggregation: "count",
          whereClause: 'resource.service.namespace = "prod" AND body contains "timeout" AND severity = "ERROR" AND attr.service = "worker"',
        },
        ...wire('{"raw_query_sql":null,"raw_query_reducer":null}'),
      }),
    );

    const rawFields = buildMapleRuleQueryFields("prod", {
      kind: "raw",
      expression: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
    });
    expect(rawFields).toEqual(
      Result.succeed({
        signal_type: "raw_query",
        environments: [],
        ...wire('{"query_builder_draft":null}'),
        raw_query_sql: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
        raw_query_reducer: "identity",
      }),
    );
  });
});

describe("dashboard encoding", () => {
  test("maps panel types to Maple PromQL display_type values", () => {
    expect(promqlDisplayTypeFor("line")).toEqual(Option.some("line"));
    expect(promqlDisplayTypeFor("bar")).toEqual(Option.some("bar"));
    expect(promqlDisplayTypeFor("area")).toEqual(Option.some("area"));
    expect(promqlDisplayTypeFor("hbar")).toEqual(Option.some("hbar"));
    expect(promqlDisplayTypeFor("pie")).toEqual(Option.some("pie"));
    expect(promqlDisplayTypeFor("table")).toEqual(Option.some("table"));
    expect(promqlDisplayTypeFor("histogram")).toEqual(Option.some("histogram"));
    expect(promqlDisplayTypeFor("heatmap")).toEqual(Option.some("heatmap"));
    expect(promqlDisplayTypeFor("stat")).toEqual(Option.some("stat"));
    expect(promqlDisplayTypeFor("gauge")).toEqual(Option.some("stat"));
    expect(promqlDisplayTypeFor("list")).toEqual(Option.none());
    expect(promqlDisplayTypeFor("markdown")).toEqual(Option.none());
  });

  test("maps panel types to Maple visualization and chart_id", () => {
    expect(panelTypeToMaple("line")).toEqual({ visualization: "chart", maybeChartId: Option.some("query-builder-line") });
    expect(panelTypeToMaple("bar")).toEqual({ visualization: "chart", maybeChartId: Option.some("query-builder-bar") });
    expect(panelTypeToMaple("hbar")).toEqual({ visualization: "hbar", maybeChartId: Option.some("query-builder-hbar") });
    expect(panelTypeToMaple("stat")).toEqual({ visualization: "stat", maybeChartId: Option.none() });
    expect(panelTypeToMaple("table")).toEqual({ visualization: "table", maybeChartId: Option.none() });
  });

  test("encodes metric, promql, and static widgets to Maple v2 snake_case wire format", () => {
    const metricWidget = encodeDashboardWidget("jive-sh", {
      id: "w-io",
      title: "Convex Database I/O Rate",
      panelType: "line",
      unit: "GB/h",
      sectionId: "sec-convex",
      tabId: "tab-usage",
      layout: { x: 0, y: 0, w: 6, h: 6 },
      query: {
        kind: "metric",
        metric: "jive.convex.database_io_gb.rate_per_hour",
        aggregation: "max",
        metricType: "gauge",
        groupBy: ["deployment"],
        filter: { environment: "prod" },
      },
    });
    expect(metricWidget).toEqual(
      Result.succeed({
        id: "w-io",
        visualization: "chart",
        data_source: {
          kind: "query",
          result_shape: "timeseries",
          queries: [
            {
              id: "q",
              name: "A",
              data_source: "metrics",
              metric_name: "jive.convex.database_io_gb.rate_per_hour",
              aggregation: "max",
              where_clause: 'service.name = "jive-sh" AND attr.environment = "prod"',
              metric_type: "gauge",
              group_by: ["deployment"],
            },
          ],
        },
        display: { title: "Convex Database I/O Rate", chart_id: "query-builder-line", unit: "GB/h" },
        layout: { x: 0, y: 0, w: 6, h: 6 },
        section_id: "sec-convex",
        tab_id: "tab-usage",
      }),
    );

    const promqlWidget = encodeDashboardWidget("jive-sh", {
      id: "w-prom",
      title: "CI Step P95",
      panelType: "bar",
      layout: { x: 6, y: 0, w: 6, h: 6 },
      query: { kind: "promql", query: "avg by (step, repo) (jive_ci_step_duration_ms)", legendFormat: "{{repo}} / {{step}}" },
    });
    expect(promqlWidget).toEqual(
      Result.succeed({
        id: "w-prom",
        visualization: "chart",
        data_source: {
          kind: "promql",
          query: "avg by (step, repo) (jive_ci_step_duration_ms)",
          legend_format: "{{repo}} / {{step}}",
          display_type: "bar",
        },
        display: { title: "CI Step P95", chart_id: "query-builder-bar" },
        layout: { x: 6, y: 0, w: 6, h: 6 },
      }),
    );

    const promqlHbarDefault = encodeDashboardWidget("cicd", {
      id: "w-hbar-default",
      title: "Hook p95 Duration",
      panelType: "hbar",
      unit: "duration_ms",
      layout: { x: 0, y: 0, w: 6, h: 6 },
      query: {
        kind: "promql",
        query: 'histogram_quantile(0.95, sum by (le, step) (sum_over_time(ci_step_duration_bucket{service_name="cicd"}[$__range])))',
        legendFormat: "{{step}}",
      },
    });
    expect(promqlHbarDefault).toEqual(
      Result.succeed({
        id: "w-hbar-default",
        visualization: "hbar",
        data_source: {
          kind: "promql",
          query: 'histogram_quantile(0.95, sum by (le, step) (sum_over_time(ci_step_duration_bucket{service_name="cicd"}[$__range])))',
          legend_format: "{{step}}",
          display_type: "hbar",
        },
        display: { title: "Hook p95 Duration", chart_id: "query-builder-hbar", unit: "duration_ms" },
        layout: { x: 0, y: 0, w: 6, h: 6 },
      }),
    );

    const promqlExplicitDisplay = encodeDashboardWidget("cicd", {
      id: "w-prom-explicit",
      title: "Custom Display",
      panelType: "hbar",
      layout: { x: 0, y: 6, w: 6, h: 6 },
      query: { kind: "promql", query: "sum by (step) (ci_step_runs)", displayType: "table" },
    });
    expect(promqlExplicitDisplay).toEqual(
      Result.succeed({
        id: "w-prom-explicit",
        visualization: "hbar",
        data_source: {
          kind: "promql",
          query: "sum by (step) (ci_step_runs)",
          display_type: "table",
        },
        display: { title: "Custom Display", chart_id: "query-builder-hbar" },
        layout: { x: 0, y: 6, w: 6, h: 6 },
      }),
    );

    const promqlBlankDisplayFallback = encodeDashboardWidget("cicd", {
      id: "w-prom-blank",
      title: "Blank Fallback",
      panelType: "hbar",
      layout: { x: 6, y: 6, w: 6, h: 6 },
      query: { kind: "promql", query: "sum by (step) (ci_step_runs)", displayType: "   " },
    });
    expect(promqlBlankDisplayFallback).toEqual(
      Result.succeed({
        id: "w-prom-blank",
        visualization: "hbar",
        data_source: {
          kind: "promql",
          query: "sum by (step) (ci_step_runs)",
          display_type: "hbar",
        },
        display: { title: "Blank Fallback", chart_id: "query-builder-hbar" },
        layout: { x: 6, y: 6, w: 6, h: 6 },
      }),
    );

    const promqlStatWidget = encodeDashboardWidget("cicd", {
      id: "w-prom-stat",
      title: "CI Failure Rate",
      panelType: "stat",
      unit: "percent_100",
      layout: { x: 0, y: 12, w: 3, h: 4 },
      query: { kind: "promql", query: '100 * sum(sum_over_time(ci_step_runs{outcome="failure"}[$__range])) / sum(sum_over_time(ci_step_runs[$__range]))' },
    });
    expect(promqlStatWidget).toEqual(
      Result.succeed({
        id: "w-prom-stat",
        visualization: "stat",
        data_source: {
          kind: "promql",
          query: '100 * sum(sum_over_time(ci_step_runs{outcome="failure"}[$__range])) / sum(sum_over_time(ci_step_runs[$__range]))',
          display_type: "stat",
          transform: { reduce_to_value: { field: "value", aggregate: "first" } },
        },
        display: { title: "CI Failure Rate", unit: "percent_100" },
        layout: { x: 0, y: 12, w: 3, h: 4 },
      }),
    );

    const promqlGaugeWidget = encodeDashboardWidget("cicd", {
      id: "w-prom-gauge",
      title: "CI Pass Rate",
      panelType: "gauge",
      unit: "percent_100",
      layout: { x: 3, y: 12, w: 4, h: 6 },
      query: { kind: "promql", query: '100 * sum(sum_over_time(ci_step_runs{outcome="success"}[$__range])) / sum(sum_over_time(ci_step_runs[$__range]))' },
    });
    expect(promqlGaugeWidget).toEqual(
      Result.succeed({
        id: "w-prom-gauge",
        visualization: "gauge",
        data_source: {
          kind: "promql",
          query: '100 * sum(sum_over_time(ci_step_runs{outcome="success"}[$__range])) / sum(sum_over_time(ci_step_runs[$__range]))',
          display_type: "stat",
          transform: { reduce_to_value: { field: "value", aggregate: "first" } },
        },
        display: { title: "CI Pass Rate", unit: "percent_100" },
        layout: { x: 3, y: 12, w: 4, h: 6 },
      }),
    );

    expect(
      encodeDashboardVariable({
        type: "metric",
        name: "deployment",
        label: "Deployment",
        includeAll: true,
        metricType: "gauge",
        metricNames: ["jive.convex.database_io_gb.monthly_total"],
        attributeKey: "deployment",
      }),
    ).toEqual({
      name: "deployment",
      label: "Deployment",
      include_all: true,
      type: "query",
      source: {
        kind: "metric",
        metric_type: "gauge",
        metric_names: ["jive.convex.database_io_gb.monthly_total"],
        scope: "metric",
        attribute_key: "deployment",
      },
    });

    expect(encodeTimeRange({ type: "relative", value: "24h" })).toEqual({ type: "relative", value: "24h" });
    expect(encodeTimeRange({ type: "absolute", startTime: 1_700_000_000_000, endTime: 1_700_003_600_000 })).toEqual({
      type: "absolute",
      start_time: "2023-11-14T22:13:20.000Z",
      end_time: "2023-11-14T23:13:20.000Z",
    });
  });

  test("parseWhereClause strips namespace clauses and parses quote-aware AND-delimited metric filters", () => {
    expect(parseWhereClause('service.name = "prod"')).toEqual({ maybeSearch: Option.none(), maybeSeverity: Option.none(), filter: {} });

    const metricClause =
      'service.name = "prod AND staging" AND attr.http.route = "/api AND /v2" AND attr.note = \'say "hi" AND bye\' AND attr.path = "C:\\logs\\app" AND attr.empty = ""';
    expect(parseWhereClause(metricClause)).toEqual({
      maybeSearch: Option.none(),
      maybeSeverity: Option.none(),
      filter: { "http.route": "/api AND /v2", note: 'say "hi" AND bye', path: "C:\\logs\\app", empty: "" },
    });
  });

  test("parseWhereClause unescapes backslash-escaped quotes and backslashes inside quoted strings without splitting on AND", () => {
    const escapedClause = 'service.name = "prod" AND attr.msg = "say \\"hello\\" AND \\\\world" AND attr.dir = "C:\\\\logs\\\\"';
    expect(parseWhereClause(escapedClause)).toEqual({
      maybeSearch: Option.none(),
      maybeSeverity: Option.none(),
      filter: { msg: 'say "hello" AND \\world', dir: "C:\\logs\\" },
    });
  });

  test.each([
    { wireSeverity: "DEBUG", expected: "debug" as const },
    { wireSeverity: "INFO", expected: "info" as const },
    { wireSeverity: "WARN", expected: "warn" as const },
    { wireSeverity: "ERROR", expected: "error" as const },
    { wireSeverity: "FATAL", expected: "fatal" as const },
  ])("parseWhereClause decodes log search, $wireSeverity severity, and attribute filters", ({ wireSeverity, expected }) => {
    const logClause = `resource.service.namespace = "prod" AND body contains "timeout AND retry" AND severity = "${wireSeverity}" AND attr.service = "api-gateway" AND attr.region = "us-east"`;
    expect(parseWhereClause(logClause)).toEqual({
      maybeSearch: Option.some("timeout AND retry"),
      maybeSeverity: Option.some(expected),
      filter: { service: "api-gateway", region: "us-east" },
    });
  });

  test("parseWhereClause safely ignores malformed, unrecognized, and hand-edited Maple UI clauses", () => {
    expect(parseWhereClause("")).toEqual({ maybeSearch: Option.none(), maybeSeverity: Option.none(), filter: {} });
    const messyClause =
      'service.name = "prod" AND (status >= 500 OR status = 429) AND severity = "ERROR" AND severity = "notice" AND attr.env = "prod" OR attr.env = "staging" AND attr.__proto__ = "bad" AND attr.valid = "ok" AND attr.broken = "unterminated';
    expect(parseWhereClause(messyClause)).toEqual({ maybeSearch: Option.none(), maybeSeverity: Option.some("error"), filter: { valid: "ok" } });
  });

  test("encodeDashboardWidget and parseWhereClause round-trip log and metric filters with spaces, quotes, backslashes, and AND", () => {
    const encodedLog = encodeDashboardWidget("prod", {
      id: "w-log-rt",
      title: "Checkout Errors",
      panelType: "list",
      layout: { x: 0, y: 0, w: 12, h: 6 },
      query: {
        kind: "log",
        search: 'failed "checkout" AND retried',
        severity: "error",
        filter: { service: "checkout worker", path: "C:\\var\\log", route: "/pay AND /refund" },
      },
    });
    expect(Result.isSuccess(encodedLog)).toBe(true);
    if (Result.isSuccess(encodedLog)) {
      const expectedWhere =
        'resource.service.namespace = "prod" AND body contains \'failed "checkout" AND retried\' AND severity = "ERROR" AND attr.service = "checkout worker" AND attr.path = "C:\\var\\log" AND attr.route = "/pay AND /refund"';
      expect(encodedLog.success).toMatchObject({
        data_source: { kind: "query", queries: [{ data_source: "logs", where_clause: expectedWhere }] },
      });
      expect(parseWhereClause(expectedWhere)).toEqual({
        maybeSearch: Option.some('failed "checkout" AND retried'),
        maybeSeverity: Option.some("error"),
        filter: { service: "checkout worker", path: "C:\\var\\log", route: "/pay AND /refund" },
      });
    }
  });
});

describe("Maple public ID decoding", () => {
  interface PublicIdVector {
    readonly name: string;
    readonly prefix: MaplePublicIdPrefix;
    readonly publicId: string;
    readonly expected: string;
  }

  const uuidVectors: ReadonlyArray<PublicIdVector> = [
    { name: "dashboard golden vector 1", prefix: "dash", publicId: "dash_miazoavsuR2u3ZQ2WYTADC", expected: "6a208bf8-a5d0-46bd-b6c8-55f8e786ece7" },
    { name: "dashboard golden vector 2", prefix: "dash", publicId: "dash_bphpGvP9aiE7yrMsqSiEta", expected: "19ffd327-0fc3-43ae-9505-aac621c016fb" },
    { name: "alert rule UUID vector 1", prefix: "alrt", publicId: "alrt_miazoavsuR2u3ZQ2WYTADC", expected: "6a208bf8-a5d0-46bd-b6c8-55f8e786ece7" },
    { name: "alert rule UUID vector 2", prefix: "alrt", publicId: "alrt_bphpGvP9aiE7yrMsqSiEta", expected: "19ffd327-0fc3-43ae-9505-aac621c016fb" },
  ];
  test.each(uuidVectors)("decodes mode 0x01 UUID for $name", ({ prefix, publicId, expected }) => {
    expect(decodeMaplePublicId(prefix, publicId)).toBe(expected);
  });

  const utf8Vectors: ReadonlyArray<PublicIdVector> = [
    { name: "single ASCII byte", prefix: "dash", publicId: "dash_BW", expected: "a" },
    { name: "multi-byte ASCII string", prefix: "dash", publicId: "dash_oui", expected: "hi" },
    { name: "multi-byte UTF-8 character", prefix: "alrt", publicId: "alrt_vrU", expected: "é" },
  ];
  test.each(utf8Vectors)("decodes mode 0x02 UTF-8 for $name", ({ prefix, publicId, expected }) => {
    expect(decodeMaplePublicId(prefix, publicId)).toBe(expected);
  });

  interface PublicIdFallback {
    readonly name: string;
    readonly prefix: MaplePublicIdPrefix;
    readonly publicId: string;
  }

  const fallbacks: ReadonlyArray<PublicIdFallback> = [
    { name: "raw UUID passthrough for dashboard", prefix: "dash", publicId: "6a208bf8-a5d0-46bd-b6c8-55f8e786ece7" },
    { name: "raw UUID passthrough for alert rule", prefix: "alrt", publicId: "19ffd327-0fc3-43ae-9505-aac621c016fb" },
    { name: "mismatched prefix (alrt passed as dash)", prefix: "dash", publicId: "alrt_miazoavsuR2u3ZQ2WYTADC" },
    { name: "mismatched prefix (dash passed as alrt)", prefix: "alrt", publicId: "dash_miazoavsuR2u3ZQ2WYTADC" },
    { name: "empty base58 body", prefix: "dash", publicId: "dash_" },
    { name: "body exceeding max length", prefix: "dash", publicId: `dash_${"2".repeat(MAX_PUBLIC_ID_BODY_LENGTH + 1)}` },
    { name: "invalid base58 alphabet characters", prefix: "dash", publicId: "dash_0OIl" },
    { name: "single decoded byte", prefix: "dash", publicId: "dash_2" },
    { name: "leading zero mode byte", prefix: "dash", publicId: "dash_11" },
    { name: "UUID mode with wrong byte length", prefix: "dash", publicId: "dash_76" },
    { name: "UTF-8 mode with invalid byte sequence", prefix: "dash", publicId: "dash_EE" },
    { name: "unknown mode byte", prefix: "alrt", publicId: "alrt_Fv" },
  ];
  test.each(fallbacks)("falls back to input unchanged for $name", ({ prefix, publicId }) => {
    expect(decodeMaplePublicId(prefix, publicId)).toBe(publicId);
  });
});
