export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly authorization: string | null;
  readonly contentType: string | null;
  readonly body: unknown;
  readonly rawBody: string;
}

export interface FakeMapleState {
  requests: Array<RecordedRequest>;
  verificationOrigin: string;
  pollSequence: Array<
    | { readonly kind: "pending"; readonly interval?: number }
    | { readonly kind: "slowDown" }
    | { readonly kind: "denied" }
    | { readonly kind: "expired" }
    | { readonly kind: "complete"; readonly token: string; readonly orgId?: string; readonly userId?: string }
  >;
  session: {
    orgId: string;
    userId: string;
    roles: Array<string>;
    permissions: Array<string>;
    namespaces?: Array<string>;
    authMode: string;
  };
  organization: { id: string; name: string | null; slug: string | null } | null;
  failOrganizationStatus: number | null;
  failSourceCreateStatus: number | null;
  deleteSourceStatus: number;
  createdSources: Array<{ id: string; secret: string; body: Record<string, unknown> }>;
  deletedSources: Array<string>;
  revokedSessions: Array<string>;
  metricsCatalog: Array<{
    name: string;
    type: string;
    service_name: string;
    unit: string;
  }>;
  timeseriesSeries: Array<{ group: string | null; points: Array<{ timestamp: string; value: number }> }>;
  promqlMatrix: Array<{ metric: Record<string, string>; values: Array<[number, string]> }>;
  otlpMetricsPartialSuccess: { rejectedDataPoints?: number; errorMessage?: string } | null;
  otlpLogsPartialSuccess: { rejectedLogRecords?: number; errorMessage?: string } | null;
  ingestedMetrics: Array<{ authorization: string | null; payload: Record<string, unknown> }>;
  ingestedLogs: Array<{ authorization: string | null; payload: Record<string, unknown> }>;
  rules: Map<string, Record<string, unknown>>;
  incidents: Array<Record<string, unknown>>;
  checks: Array<Record<string, unknown>>;
  silences: Map<string, Record<string, unknown>>;
  logBreakdown: Array<{ name: string; value: number }>;
  logSearchPages: Record<string, { data: Array<Record<string, unknown>>; next_cursor: string | null }>;
  nextIdCounter: number;
  /** What every call made with the sign-in's token is answered with, however good the token. */
  everyCall?: () => Response;
  /** What every ingest call is answered with. */
  everyIngest?: () => Response;
}

export function createFakeMaple() {
  const state: FakeMapleState = {
    requests: [],
    verificationOrigin: "https://app.maple.dev",
    pollSequence: [{ kind: "complete", token: "maple_ak_test_secret_123" }],
    session: {
      orgId: "org_maple_1",
      userId: "user_maple_1",
      roles: ["admin"],
      permissions: ["telemetry:read", "sources:manage", "alerts:manage"],
      authMode: "cli",
    },
    organization: { id: "org_maple_1", name: "Acme Observability", slug: "acme-obs" },
    failOrganizationStatus: null,
    failSourceCreateStatus: null,
    deleteSourceStatus: 200,
    createdSources: [],
    deletedSources: [],
    revokedSessions: [],
    metricsCatalog: [],
    timeseriesSeries: [],
    promqlMatrix: [],
    otlpMetricsPartialSuccess: null,
    otlpLogsPartialSuccess: null,
    ingestedMetrics: [],
    ingestedLogs: [],
    rules: new Map(),
    incidents: [],
    checks: [],
    silences: new Map(),
    logBreakdown: [],
    logSearchPages: {},
    nextIdCounter: 1,
  };

  const json = (data: unknown, status = 200, headers?: Record<string, string>) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const rawBody = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
      const contentType = request.headers.get("content-type");
      let body: unknown = undefined;
      if (rawBody !== "") {
        if (contentType?.includes("application/json")) {
          body = JSON.parse(rawBody);
        } else if (contentType?.includes("application/x-www-form-urlencoded")) {
          body = Object.fromEntries(new URLSearchParams(rawBody).entries());
        } else {
          body = rawBody;
        }
      }
      const query = Object.fromEntries(url.searchParams.entries());
      const authorization = request.headers.get("authorization");
      state.requests.push({
        method: request.method,
        path: url.pathname,
        query,
        authorization,
        contentType,
        body,
        rawBody,
      });

      if (state.everyCall !== undefined && url.pathname.startsWith("/v2/")) return state.everyCall();
      if (state.everyIngest !== undefined && url.pathname.startsWith("/v1/")) return state.everyIngest();

      // --- CLI Device Auth & Session ---
      if (request.method === "POST" && url.pathname === "/api/auth/cli/device") {
        return json({
          deviceCode: "dev_code_abc123",
          userCode: "MAPLE-4242",
          verificationUri: `${state.verificationOrigin}/cli/device`,
          verificationUriComplete: `${state.verificationOrigin}/cli/device?code=MAPLE-4242`,
          expiresIn: 600,
          interval: 2,
        });
      }

      if (request.method === "POST" && url.pathname === "/api/auth/cli/device/token") {
        const next = state.pollSequence.length > 1
          ? state.pollSequence.shift()!
          : state.pollSequence[0] ?? { kind: "pending" as const };
        if (next.kind === "slowDown") {
          return json({ error: "rate_limited" }, 429, { "retry-after": "5" });
        }
        if (next.kind === "pending") {
          return json({ status: "pending", interval: next.interval ?? 2 });
        }
        if (next.kind === "denied") return json({ status: "denied" });
        if (next.kind === "expired") return json({ status: "expired" });
        return json({
          status: "complete",
          token: next.token,
          orgId: next.orgId ?? state.session.orgId,
          userId: next.userId ?? state.session.userId,
        });
      }

      if (request.method === "GET" && url.pathname === "/api/auth/session") {
        return json(state.session);
      }

      if (request.method === "DELETE" && url.pathname === "/api/auth/cli/session") {
        const token = authorization?.replace(/^Bearer\s+/i, "") ?? "";
        state.revokedSessions.push(token);
        return json({ revoked: true });
      }

      // --- Organization ---
      if (request.method === "GET" && url.pathname === "/v2/organization") {
        if (state.failOrganizationStatus !== null) {
          return json({ error: "org_unavailable" }, state.failOrganizationStatus);
        }
        if (state.organization === null) return json({ error: "not_found" }, 404);
        return json({ object: "organization", ...state.organization });
      }

      // --- Sources ---
      if (request.method === "POST" && url.pathname === "/v2/sources") {
        if (state.failSourceCreateStatus !== null) {
          return json({ error: "source_create_failed" }, state.failSourceCreateStatus);
        }
        const payload = body as Record<string, unknown>;
        if ("kind" in payload) {
          return json({ error: "additionalProperties: kind is not allowed" }, 400);
        }
        const id = `src_${state.nextIdCounter++}`;
        const secret = `maple_src_secret_${id}`;
        state.createdSources.push({ id, secret, body: payload });
        return json({
          id,
          object: "source",
          name: payload["name"],
          platform: payload["platform"],
          kind: "token",
          allowed_signals: payload["allowed_signals"],
          secret,
        });
      }

      if (request.method === "DELETE" && url.pathname.startsWith("/v2/sources/")) {
        const sourceId = decodeURIComponent(url.pathname.slice("/v2/sources/".length));
        state.deletedSources.push(sourceId);
        return json({ id: sourceId, deleted: state.deleteSourceStatus < 300 }, state.deleteSourceStatus);
      }

      // --- OTLP Ingest ---
      if (request.method === "POST" && url.pathname === "/v1/metrics") {
        state.ingestedMetrics.push({ authorization, payload: body as Record<string, unknown> });
        if (state.otlpMetricsPartialSuccess !== null) {
          return json({ partialSuccess: state.otlpMetricsPartialSuccess });
        }
        return json({});
      }

      if (request.method === "POST" && url.pathname === "/v1/logs") {
        state.ingestedLogs.push({ authorization, payload: body as Record<string, unknown> });
        if (state.otlpLogsPartialSuccess !== null) {
          return json({ partialSuccess: state.otlpLogsPartialSuccess });
        }
        return json({});
      }

      // --- Metrics Read / Query ---
      if (request.method === "GET" && url.pathname === "/v2/metrics") {
        const serviceName = query["service_name"];
        const search = query["search"];
        const filtered = state.metricsCatalog.filter((entry) => {
          if (serviceName !== undefined && entry.service_name !== serviceName) return false;
          if (search !== undefined && !entry.name.includes(search)) return false;
          return true;
        });
        return json({ object: "list", data: filtered, has_more: false, next_cursor: null });
      }

      if (request.method === "POST" && url.pathname === "/v2/metrics/timeseries") {
        return json({
          object: "metric_timeseries",
          series: state.timeseriesSeries,
        });
      }

      if (request.method === "POST" && url.pathname === "/v2/metrics/prometheus/api/v1/query_range") {
        return json({
          status: "success",
          data: {
            resultType: "matrix",
            result: state.promqlMatrix,
          },
        });
      }

      // --- Alerts / Monitors ---
      if (request.method === "POST" && url.pathname === "/v2/alerts/rules") {
        const payload = body as Record<string, unknown>;
        const id = `alrt_${state.nextIdCounter++}`;
        const rule: Record<string, unknown> = {
          id,
          object: "alert_rule",
          name: payload["name"],
          notes: payload["notes"] ?? null,
          enabled: payload["enabled"] ?? true,
          severity: payload["severity"] ?? "warning",
          tags: payload["tags"] ?? [],
          environments: payload["environments"] ?? [],
          signal_type: payload["signal_type"],
          comparator: payload["comparator"],
          threshold: payload["threshold"],
          window_minutes: payload["window_minutes"],
          query_builder_draft: payload["query_builder_draft"] ?? null,
          raw_query_sql: payload["raw_query_sql"] ?? null,
          raw_query_reducer: payload["raw_query_reducer"] ?? null,
          last_evaluated_at: null,
        };
        state.rules.set(id, rule);
        return json(rule);
      }

      if (request.method === "GET" && url.pathname === "/v2/alerts/rules") {
        return json({ object: "list", data: [...state.rules.values()], has_more: false, next_cursor: null });
      }

      const checksMatch = /^\/v2\/alerts\/rules\/([^/]+)\/checks$/.exec(url.pathname);
      if (request.method === "GET" && checksMatch !== null) {
        return json({ object: "list", data: state.checks, has_more: false, next_cursor: null });
      }

      const ruleMatch = /^\/v2\/alerts\/rules\/([^/]+)$/.exec(url.pathname);
      if (ruleMatch !== null) {
        const id = decodeURIComponent(ruleMatch[1]!);
        const existing = state.rules.get(id);
        if (existing === undefined) return json({ error: "not_found" }, 404);
        if (request.method === "GET") return json(existing);
        if (request.method === "PATCH") {
          const updated = { ...existing, ...(body as Record<string, unknown>) };
          state.rules.set(id, updated);
          return json(updated);
        }
        if (request.method === "DELETE") {
          state.rules.delete(id);
          return json({ id, object: "alert_rule", deleted: true });
        }
      }

      if (request.method === "GET" && url.pathname === "/v2/alerts/incidents") {
        const ruleId = query["rule_id"];
        const matched = ruleId === undefined
          ? state.incidents
          : state.incidents.filter((item) => item["rule_id"] === ruleId);
        return json({ object: "list", data: matched, has_more: false, next_cursor: null });
      }

      if (request.method === "GET" && url.pathname === "/v2/alerts/silences") {
        const statusFilter = query["status"];
        const matched = [...state.silences.values()].filter((s) =>
          statusFilter === undefined ? true : s["status"] === statusFilter,
        );
        return json({ object: "list", data: matched, has_more: false, next_cursor: null });
      }

      if (request.method === "POST" && url.pathname === "/v2/alerts/silences") {
        const payload = body as Record<string, unknown>;
        const id = `sil_${state.nextIdCounter++}`;
        const silence: Record<string, unknown> = {
          id,
          object: "alert_silence",
          reason: payload["reason"],
          matchers: payload["matchers"],
          status: "active",
          starts_at: new Date().toISOString(),
          ends_at: payload["ends_at"],
        };
        state.silences.set(id, silence);
        return json(silence);
      }

      const endSilenceMatch = /^\/v2\/alerts\/silences\/([^/]+)\/end$/.exec(url.pathname);
      if (request.method === "POST" && endSilenceMatch !== null) {
        const id = decodeURIComponent(endSilenceMatch[1]!);
        const existing = state.silences.get(id);
        if (existing === undefined) return json({ error: "not_found" }, 404);
        const ended = { ...existing, status: "ended" };
        state.silences.set(id, ended);
        return json(ended);
      }

      // --- Logs ---
      if (request.method === "POST" && url.pathname === "/v2/logs/breakdown") {
        return json({
          object: "log_breakdown",
          aggregation: "count",
          group_by: "service",
          data: state.logBreakdown,
        });
      }

      if (request.method === "POST" && url.pathname === "/v2/logs/search") {
        const payload = body as Record<string, unknown>;
        const cursorKey = typeof payload["cursor"] === "string" ? payload["cursor"] : "__first__";
        const page = state.logSearchPages[cursorKey] ?? { data: [], next_cursor: null };
        return json({ object: "list", data: page.data, has_more: page.next_cursor !== null, next_cursor: page.next_cursor });
      }

      return json({ error: `unhandled route ${request.method} ${url.pathname}` }, 404);
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;

  return {
    state,
    baseUrl,
    stop: () => server.stop(true),
  };
}
