import { describe, expect, test } from "bun:test";
import { Effect, Option, Result } from "effect";
import { credentialFor, needsIngestSource, resourcesCoveredBy } from "../src/credential";
import { mapleIdentity } from "../src/identity";
import {
  buildMapleRuleQueryFields,
  quoteWhereClauseValue,
  validateNamespaceTag,
  validateWindowSeconds,
} from "../src/component/maple/monitors";
import {
  buildOtlpLogsPayload,
  buildOtlpMetricsPayload,
  checkOtlpPartialSuccess,
  otlpSeverityToLogSeverity,
  toUnixNanoString,
} from "../src/component/maple/otlp";
import {
  buildPromqlQuery,
  escapePromqlString,
  parsePrometheusMatrix,
  toPromqlLabelName,
} from "../src/component/maple/promql";
import { secretsOf } from "../src/component/maple/signIn";
import {
  MAPLE_ORIGINS,
  MAPLE_REGIONS,
  addressesForRegion,
  parseMapleRegion,
  resolveMapleRegion,
} from "../src/regions";

describe("identity and regions", () => {
  test("mapleIdentity declares device-code sign-in with no inputs", () => {
    expect(mapleIdentity.system).toBe("maple");
    expect(mapleIdentity.name).toBe("Maple");
    expect(mapleIdentity.signIn).toEqual({
      _tag: "Offered",
      declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
    });
  });

  test("supports US default, EU region, and rejects invalid region names", () => {
    expect(MAPLE_ORIGINS).toEqual(["https://app.maple.dev", "https://app.eu.maple.dev"]);
    expect(resolveMapleRegion(undefined)).toBe("us");
    expect(resolveMapleRegion("  EU ")).toBe("eu");
    expect(Option.isNone(parseMapleRegion("ap-south"))).toBe(true);
    expect(() => resolveMapleRegion("mars")).toThrow(/MAPLE_REGION/);
    expect(addressesForRegion("eu")).toEqual(MAPLE_REGIONS.eu);
    expect(addressesForRegion("us", { api: "http://127.0.0.1:9999/" }).api).toBe("http://127.0.0.1:9999");
  });
});

describe("credentials and permissions", () => {
  test("computes minimal permissions and source requirement per resource", () => {
    const monitorOnly = [{ provider: "observability", resourceType: "monitor" }];
    expect(needsIngestSource(monitorOnly)).toBe(false);
    expect(credentialFor({ requested: monitorOnly }).request.scopes).toEqual([
      "telemetry:read",
      "alerts:manage",
    ]);

    const allThree = [
      { provider: "observability", resourceType: "metric" },
      { provider: "observability", resourceType: "monitor" },
      { provider: "observability", resourceType: "log" },
    ];
    expect(needsIngestSource(allThree)).toBe(true);
    expect(credentialFor({ requested: allThree }).request.scopes).toEqual([
      "telemetry:read",
      "sources:manage",
      "alerts:manage",
    ]);
  });

  test("rejects namespace-limited roles and requires ingest source for metric/log", () => {
    expect(
      resourcesCoveredBy({
        permissions: ["telemetry:read", "sources:manage", "alerts:manage"],
        namespaces: ["prod"],
        hasIngestSource: true,
      }),
    ).toEqual([]);

    expect(
      resourcesCoveredBy({
        permissions: ["telemetry:read", "sources:manage", "alerts:manage"],
        namespaces: undefined,
        hasIngestSource: false,
      }),
    ).toEqual([{ provider: "observability", resourceType: "monitor" }]);
  });

  test("secretsOf returns both apiKey and sourceSecret and drops null/empty values", () => {
    expect(
      secretsOf({
        region: "us",
        apiKey: "maple_ak_secret",
        sourceId: "src_1",
        sourceSecret: "maple_src_secret",
      }),
    ).toEqual(["maple_ak_secret", "maple_src_secret"]);

    expect(
      secretsOf({
        region: "eu",
        apiKey: "maple_ak_secret",
        sourceId: null,
        sourceSecret: null,
      }),
    ).toEqual(["maple_ak_secret"]);
  });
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
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("null");
    expect(serialized).not.toContain('"value":{}');

    const resourceMetric = payload.resourceMetrics[0]!;
    expect(resourceMetric.resource.attributes).toEqual([
      { key: "service.namespace", value: { stringValue: "prod" } },
      { key: "service.name", value: { stringValue: "prod" } },
    ]);
    const scopeMetric = resourceMetric.scopeMetrics[0]!;
    expect(scopeMetric.scope.name).toBe("jive-connector-maple");
    expect(scopeMetric.metrics).toHaveLength(3);

    const counter = scopeMetric.metrics.find((m) => m.sum !== undefined)!;
    expect(counter.sum).toEqual({
      aggregationTemporality: 1,
      isMonotonic: true,
      dataPoints: [
        {
          timeUnixNano: "1700000000000000000",
          asDouble: 42,
          attributes: [{ key: "route", value: { stringValue: "/checkout" } }],
        },
      ],
    });

    const gauge = scopeMetric.metrics.find((m) => m.gauge !== undefined)!;
    expect(gauge.gauge?.dataPoints[0]).toEqual({
      timeUnixNano: "1700000001000000000",
      asDouble: 0.75,
    });

    const hist = scopeMetric.metrics.find((m) => m.histogram !== undefined)!;
    expect(hist.histogram).toEqual({
      aggregationTemporality: 1,
      dataPoints: [
        {
          timeUnixNano: "1700000002000000000",
          count: "1",
          sum: 120.5,
          bucketCounts: ["1"],
          explicitBounds: [],
          attributes: [{ key: "status", value: { stringValue: "200" } }],
        },
      ],
    });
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
    const records = payload.resourceLogs[0]!.scopeLogs[0]!.logRecords;
    expect(records.map((r) => [r.severityNumber, r.severityText])).toEqual([
      [5, "DEBUG"],
      [9, "INFO"],
      [13, "WARN"],
      [17, "ERROR"],
      [21, "FATAL"],
    ]);
    expect(payload.resourceLogs[0]!.resource.attributes).toEqual([
      { key: "service.namespace", value: { stringValue: "prod" } },
      { key: "service.name", value: { stringValue: "api-gateway" } },
    ]);
    expect(otlpSeverityToLogSeverity(17, "ERROR")).toBe("error");
    expect(otlpSeverityToLogSeverity(0, "WARN")).toBe("warn");
  });

  test("checkOtlpPartialSuccess fails when rejectedDataPoints or rejectedLogRecords > 0", async () => {
    const ok = await Effect.runPromise(Effect.result(checkOtlpPartialSuccess("{}", "metrics")));
    expect(Result.isSuccess(ok)).toBe(true);

    const rejectedMetrics = await Effect.runPromise(
      Effect.result(
        checkOtlpPartialSuccess(
          JSON.stringify({ partialSuccess: { rejectedDataPoints: "2", errorMessage: "bad timestamp" } }),
          "metrics",
        ),
      ),
    );
    expect(Result.isFailure(rejectedMetrics)).toBe(true);
    if (Result.isFailure(rejectedMetrics)) {
      expect(rejectedMetrics.failure.message).toContain("rejected 2 metric data point(s)");
    }

    const rejectedLogs = await Effect.runPromise(
      Effect.result(
        checkOtlpPartialSuccess(
          JSON.stringify({ partialSuccess: { rejectedLogRecords: 1 } }),
          "logs",
        ),
      ),
    );
    expect(Result.isFailure(rejectedLogs)).toBe(true);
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
    expect(Result.isSuccess(built)).toBe(true);
    if (Result.isSuccess(built)) {
      expect(built.success).toBe(
        'histogram_quantile(0.95, sum by (http_method, status_code, le) (rate(http_server_duration_bucket{job=~"prod(/prod)?", http_route="/api/\\"quoted\\"\\\\path"}[60s])))',
      );
    }
  });

  test("parses Prometheus matrix JSON into MetricSeries", async () => {
    const parsed = await Effect.runPromise(
      parsePrometheusMatrix(
        JSON.stringify({
          status: "success",
          data: {
            resultType: "matrix",
            result: [{ metric: { region: "us" }, values: [[1700000000, "12.5"], [1700000060, "NaN"]] }],
          },
        }),
      ),
    );
    expect(parsed).toEqual([
      { attributes: { region: "us" }, points: [{ timestamp: 1700000000000, value: 12.5 }] },
    ]);
  });
});

describe("monitor validation and query_builder_draft", () => {
  test.each([
    { name: "zero", seconds: 0, ok: false },
    { name: "negative", seconds: -60, ok: false },
    { name: "non-whole minute", seconds: 90, ok: false },
    { name: "above 1440 minutes", seconds: 1441 * 60, ok: false },
    { name: "1 minute", seconds: 60, ok: true, minutes: 1 },
    { name: "5 minutes", seconds: 300, ok: true, minutes: 5 },
    { name: "1440 minutes", seconds: 86400, ok: true, minutes: 1440 },
  ])("validateWindowSeconds: $name", ({ seconds, ok, minutes }) => {
    const res = validateWindowSeconds(seconds);
    expect(Result.isSuccess(res)).toBe(ok);
    if (ok && Result.isSuccess(res)) expect(res.success).toBe(minutes);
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
        raw_query_sql: null,
        raw_query_reducer: null,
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
          whereClause:
            'resource.service.namespace = "prod" AND body contains "timeout" AND severity = "ERROR" AND attr.service = "worker"',
        },
        raw_query_sql: null,
        raw_query_reducer: null,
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
        query_builder_draft: null,
        raw_query_sql: "SELECT count() AS value FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)",
        raw_query_reducer: "identity",
      }),
    );
  });
});
