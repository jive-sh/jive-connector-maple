import { Clock, Effect, Option, Result, Schema } from "effect";
import type {
  LogSeverity,
  MetricAggregation,
  MonitorChanges,
  MonitorOperator,
  MonitorQuery,
  MonitorResource,
  MonitorSeverity,
  MonitorSpec,
  MonitorState,
} from "jive-resource-provider-observability";
import { decoded, succeeded, unexpected } from "./answers";
import { MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";

const MAX_TAG_LENGTH = 32;
const MIN_WINDOW_MINUTES = 1;
const MAX_WINDOW_MINUTES = 1440;
const MAX_SILENCE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ATTR_FILTERS = 5;
const WHERE_KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const LIST_LIMIT = 100;
const MAX_LIST_PAGES = 20;

export const namespaceTag = (namespace: string): string => `ns:${namespace}`;

/** Validates that the namespace tag (`ns:<namespace>`) fits Maple's 32-character tag cap. */
export function validateNamespaceTag(namespace: string): Result.Result<string, string> {
  const tag = namespaceTag(namespace);
  if (tag.length > MAX_TAG_LENGTH) {
    return Result.fail(
      `Maple alert rule tags are limited to ${MAX_TAG_LENGTH} characters; namespace "${namespace}" produces "${tag}" (${tag.length} chars).`,
    );
  }
  return Result.succeed(tag);
}

/** Validates `windowSeconds` against Maple's integer `window_minutes` range (1..1440). */
export function validateWindowSeconds(windowSeconds: number): Result.Result<number, string> {
  if (!Number.isFinite(windowSeconds) || !Number.isInteger(windowSeconds) || windowSeconds <= 0) {
    return Result.fail("Maple monitor windowSeconds must be a positive integer number of seconds.");
  }
  if (windowSeconds % 60 !== 0) {
    return Result.fail("Maple monitor windowSeconds must be a whole multiple of 60 seconds (integer minutes).");
  }
  const minutes = windowSeconds / 60;
  if (minutes < MIN_WINDOW_MINUTES || minutes > MAX_WINDOW_MINUTES) {
    return Result.fail(
      `Maple monitor windowSeconds must be between ${MIN_WINDOW_MINUTES * 60} and ${MAX_WINDOW_MINUTES * 60} seconds (1 to 1440 minutes).`,
    );
  }
  return Result.succeed(minutes);
}

/**
 * Quotes a literal value for Maple's where-clause parser (`packages/domain/src/where-clause.ts`),
 * which uses `"([^"]*)"` or `'([^']*)'` with no backslash escape.
 */
export function quoteWhereClauseValue(value: string): Result.Result<string, string> {
  if (/[\r\n]/.test(value)) {
    return Result.fail("Filter or search values in Maple query_builder_draft cannot contain newlines.");
  }
  if (!value.includes('"')) return Result.succeed(`"${value}"`);
  if (!value.includes("'")) return Result.succeed(`'${value}'`);
  return Result.fail("Filter or search values in Maple query_builder_draft cannot contain both single and double quotes.");
}

function buildAttributeClauses(filter: Readonly<Record<string, string>> | undefined): Result.Result<Array<string>, string> {
  if (filter === undefined) return Result.succeed([]);
  const entries = Object.entries(filter);
  if (entries.length > MAX_ATTR_FILTERS) {
    return Result.fail(`Maple query_builder_draft supports at most ${MAX_ATTR_FILTERS} attribute filters.`);
  }
  const clauses: Array<string> = [];
  for (const [key, value] of entries) {
    if (!WHERE_KEY_PATTERN.test(key)) {
      return Result.fail(`Invalid monitor filter attribute key "${key}".`);
    }
    const quoted = quoteWhereClauseValue(value);
    if (Result.isFailure(quoted)) return Result.fail(quoted.failure);
    clauses.push(`attr.${key} = ${quoted.success}`);
  }
  return Result.succeed(clauses);
}

/**
 * Builds the Maple `signal_type`, `environments`, `query_builder_draft`, and `raw_query_*` wire
 * fields conforming to `@maple/query-model`'s `QueryBuilderQueryDraftSchema` and `/v2/alerts/rules`.
 */
export function buildMapleRuleQueryFields(
  namespace: string,
  query: MonitorQuery,
): Result.Result<Record<string, unknown>, string> {
  const quotedNs = quoteWhereClauseValue(namespace);
  if (Result.isFailure(quotedNs)) return Result.fail(quotedNs.failure);

  if (query.kind === "metric") {
    const attrClauses = buildAttributeClauses(query.filter);
    if (Result.isFailure(attrClauses)) return Result.fail(attrClauses.failure);
    const whereClause = [`service.name = ${quotedNs.success}`, ...attrClauses.success].join(" AND ");
    return Result.succeed({
      signal_type: "builder_query",
      environments: [],
      query_builder_draft: {
        id: "q",
        name: "A",
        dataSource: "metrics",
        metricName: query.metric,
        aggregation: query.aggregation,
        whereClause,
      },
      raw_query_sql: null,
      raw_query_reducer: null,
    });
  }

  if (query.kind === "log") {
    const attrClauses = buildAttributeClauses(query.filter);
    if (Result.isFailure(attrClauses)) return Result.fail(attrClauses.failure);
    const clauses: Array<string> = [`resource.service.namespace = ${quotedNs.success}`];
    if (query.search.trim() !== "") {
      const quotedSearch = quoteWhereClauseValue(query.search.trim());
      if (Result.isFailure(quotedSearch)) return Result.fail(quotedSearch.failure);
      clauses.push(`body contains ${quotedSearch.success}`);
    }
    if (query.severity !== undefined) {
      clauses.push(`severity = "${query.severity.toUpperCase()}"`);
    }
    clauses.push(...attrClauses.success);
    return Result.succeed({
      signal_type: "builder_query",
      environments: [],
      query_builder_draft: {
        id: "q",
        name: "A",
        dataSource: "logs",
        aggregation: "count",
        whereClause: clauses.join(" AND "),
      },
      raw_query_sql: null,
      raw_query_reducer: null,
    });
  }

  if (query.expression.trim() === "") {
    return Result.fail("Raw monitor query expression must be non-empty.");
  }
  return Result.succeed({
    signal_type: "raw_query",
    environments: [],
    query_builder_draft: null,
    raw_query_sql: query.expression,
    raw_query_reducer: "identity",
  });
}

const V2AlertRuleSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  notes: Schema.optionalKey(Schema.NullOr(Schema.String)),
  enabled: Schema.Boolean,
  severity: Schema.String,
  tags: Schema.Array(Schema.String),
  signal_type: Schema.String,
  comparator: Schema.String,
  threshold: Schema.Number,
  window_minutes: Schema.Number,
  query_builder_draft: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  raw_query_sql: Schema.optionalKey(Schema.NullOr(Schema.String)),
  last_evaluated_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
type V2AlertRule = typeof V2AlertRuleSchema.Type;

const V2AlertRuleJson = Schema.fromJsonString(V2AlertRuleSchema);
const V2AlertRuleListJson = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(V2AlertRuleSchema),
  has_more: Schema.optionalKey(Schema.Boolean),
  next_cursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));

const V2AlertIncidentListJson = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(Schema.Struct({
    id: Schema.String,
    rule_id: Schema.String,
    status: Schema.String,
    severity: Schema.String,
    first_triggered_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
    last_triggered_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  })),
}));

const V2AlertSilenceSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  ends_at: Schema.String,
  matchers: Schema.Struct({
    rule_ids: Schema.optionalKey(Schema.Array(Schema.String)),
    tags: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});
const V2AlertSilenceJson = Schema.fromJsonString(V2AlertSilenceSchema);
const V2AlertSilenceListJson = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(V2AlertSilenceSchema),
}));

const V2AlertCheckListJson = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(Schema.Struct({
    status: Schema.String,
    level: Schema.optionalKey(Schema.NullOr(Schema.String)),
    skip_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  })),
}));

const VALID_AGGREGATIONS: ReadonlySet<string> = new Set(["avg", "sum", "min", "max", "count", "p95", "p99"]);
const VALID_LOG_SEVERITIES: ReadonlySet<string> = new Set(["debug", "info", "warn", "error", "fatal"]);

function parseWhereClauseAttrs(whereClause: string): {
  readonly search: string;
  readonly severity: LogSeverity | undefined;
  readonly filter: Record<string, string>;
} {
  let search = "";
  let severity: LogSeverity | undefined;
  const filter: Record<string, string> = {};
  const parts = whereClause.split(/\s+AND\s+/i);
  for (const rawPart of parts) {
    const part = rawPart.trim();
    const containsMatch = /^body\s+contains\s+(?:"([^"]*)"|'([^']*)'|(\S+))$/i.exec(part);
    if (containsMatch !== null) {
      search = containsMatch[1] ?? containsMatch[2] ?? containsMatch[3] ?? "";
      continue;
    }
    const sevMatch = /^severity\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))$/i.exec(part);
    if (sevMatch !== null) {
      const candidate = (sevMatch[1] ?? sevMatch[2] ?? sevMatch[3] ?? "").toLowerCase();
      if (VALID_LOG_SEVERITIES.has(candidate)) severity = candidate as LogSeverity;
      continue;
    }
    const attrMatch = /^attr\.([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))$/.exec(part);
    if (attrMatch !== null && attrMatch[1] !== undefined) {
      filter[attrMatch[1]] = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
    }
  }
  return { search, severity, filter };
}

function queryOfRule(rule: V2AlertRule): MonitorQuery {
  if (rule.signal_type === "raw_query" && typeof rule.raw_query_sql === "string") {
    return { kind: "raw", expression: rule.raw_query_sql };
  }
  const draft = rule.query_builder_draft;
  if (rule.signal_type === "builder_query" && draft !== undefined && draft !== null) {
    const dataSource = draft["dataSource"];
    const whereClause = typeof draft["whereClause"] === "string" ? draft["whereClause"] : "";
    const parsedWhere = parseWhereClauseAttrs(whereClause);
    const hasFilter = Object.keys(parsedWhere.filter).length > 0;
    if (dataSource === "metrics") {
      const metric = typeof draft["metricName"] === "string" ? draft["metricName"] : "";
      const rawAgg = typeof draft["aggregation"] === "string" ? draft["aggregation"] : "avg";
      const aggregation: MetricAggregation = VALID_AGGREGATIONS.has(rawAgg) ? (rawAgg as MetricAggregation) : "avg";
      return {
        kind: "metric",
        metric,
        aggregation,
        ...(hasFilter ? { filter: parsedWhere.filter } : {}),
      };
    }
    if (dataSource === "logs") {
      return {
        kind: "log",
        search: parsedWhere.search,
        ...(parsedWhere.severity === undefined ? {} : { severity: parsedWhere.severity }),
        ...(hasFilter ? { filter: parsedWhere.filter } : {}),
      };
    }
  }
  return { kind: "raw", expression: rule.raw_query_sql ?? rule.signal_type };
}

function operatorOf(comparator: string): MonitorOperator {
  if (comparator === "gt" || comparator === "gte" || comparator === "lt" || comparator === "lte") {
    return comparator;
  }
  return "gt";
}

function severityOf(severity: string): MonitorSeverity {
  return severity === "critical" ? "critical" : "warning";
}

function toMonitorResource(input: {
  readonly namespace: string;
  readonly rule: V2AlertRule;
  readonly appUrl: string;
  readonly state?: MonitorState;
  readonly mutedUntil?: number | null;
}): MonitorResource {
  const { namespace, rule, appUrl } = input;
  const state: MonitorState = input.state ?? (rule.last_evaluated_at === null || rule.last_evaluated_at === undefined ? "noData" : "ok");
  return {
    id: `${namespace}/${rule.id}`,
    immutableId: rule.id,
    namespace,
    name: rule.name,
    query: queryOfRule(rule),
    message: rule.notes ?? "",
    threshold: rule.threshold,
    operator: operatorOf(rule.comparator),
    windowSeconds: rule.window_minutes * 60,
    severity: severityOf(rule.severity),
    enabled: rule.enabled,
    state,
    mutedUntil: input.mutedUntil ?? null,
    url: `${appUrl}/alerts/rules/${rule.id}`,
  };
}

function* fetchRuleInNamespace({
  token,
  namespace,
  monitor,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly namespace: string;
  readonly monitor: string;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<V2AlertRule | null, MapleFailure, MapleHttp> {
  if (Option.exists(maybeImmutableIds, (pinned) => !pinned.includes(monitor))) return null;
  const http = yield* MapleHttp;
  const answer = yield* http.api({ apiKey: token.apiKey, method: "GET", path: ["alerts", "rules", monitor] });
  if (answer.status === 404) return null;
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `reading Maple monitor "${monitor}"` });
  const rule = yield* decoded({ schema: V2AlertRuleJson, answer, doing: `reading Maple monitor "${monitor}"` });
  if (!rule.tags.includes(namespaceTag(namespace))) return null;
  return rule;
}

/** Creates a Maple alert rule scoped to `spec.namespace`. */
export function* create({
  token,
  spec,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly spec: MonitorSpec;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: MonitorResource } | { readonly status: "refused"; readonly reason: string },
  MapleFailure,
  MapleHttp
> {
  if (Option.isSome(maybeImmutableIds)) {
    return { status: "refused", reason: "The grant pins an existing monitor id, so a new monitor cannot be created." };
  }
  const tag = validateNamespaceTag(spec.namespace);
  if (Result.isFailure(tag)) return { status: "refused", reason: tag.failure };
  const windowMinutes = validateWindowSeconds(spec.windowSeconds);
  if (Result.isFailure(windowMinutes)) return { status: "refused", reason: windowMinutes.failure };
  const queryFields = buildMapleRuleQueryFields(spec.namespace, spec.query);
  if (Result.isFailure(queryFields)) return { status: "refused", reason: queryFields.failure };

  const http = yield* MapleHttp;
  const body = {
    name: spec.name,
    notes: spec.message,
    enabled: spec.enabled ?? true,
    severity: spec.severity ?? "warning",
    comparator: spec.operator,
    threshold: spec.threshold,
    window_minutes: windowMinutes.success,
    tags: [tag.success],
    destination_ids: [],
    ...queryFields.success,
  };
  const answer = yield* http.api({ apiKey: token.apiKey, method: "POST", path: ["alerts", "rules"], body });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `creating Maple monitor "${spec.name}"` });
  const rule = yield* decoded({ schema: V2AlertRuleJson, answer, doing: `creating Maple monitor "${spec.name}"` });
  return {
    status: "ready",
    resource: toMonitorResource({ namespace: spec.namespace, rule, appUrl: http.addresses.app }),
  };
}

/** Reads a single Maple alert rule if it exists and carries the namespace tag. */
export function* get({
  token,
  parts,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  { readonly status: "found"; readonly resource: MonitorResource } | { readonly status: "missing" },
  MapleFailure,
  MapleHttp
> {
  const namespace = parts["namespace"] ?? "";
  const monitor = parts["monitor"] ?? "";
  const http = yield* MapleHttp;
  const rule = yield* fetchRuleInNamespace({ token, namespace, monitor, maybeImmutableIds });
  if (rule === null) return { status: "missing" };
  return {
    status: "found",
    resource: toMonitorResource({ namespace, rule, appUrl: http.addresses.app }),
  };
}

/** Lists all Maple alert rules tagged with `ns:<namespace>`. */
export function* list({
  token,
  parent: { namespace },
}: {
  readonly token: MapleToken;
  readonly parent: { readonly namespace: string };
}): Effect.fn.Return<Array<MonitorResource>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const tag = namespaceTag(namespace);
  const results: Array<MonitorResource> = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query: Record<string, string> = {
      limit: String(LIST_LIMIT),
      ...(cursor !== null ? { cursor } : {}),
    };
    const answer = yield* http.api({ apiKey: token.apiKey, method: "GET", path: ["alerts", "rules"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: "listing Maple monitors" });
    const body = yield* decoded({ schema: V2AlertRuleListJson, answer, doing: "listing Maple monitors" });
    for (const rule of body.data) {
      if (rule.tags.includes(tag)) {
        results.push(toMonitorResource({ namespace, rule, appUrl: http.addresses.app }));
      }
    }
    if (!body.has_more || body.next_cursor === undefined || body.next_cursor === null || body.next_cursor === "") {
      break;
    }
    cursor = body.next_cursor;
  }
  return results;
}

/** Updates an existing Maple alert rule in `namespace`. */
export function* update({
  token,
  parts,
  changes,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly changes: MonitorChanges;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<
  | { readonly status: "ready"; readonly resource: MonitorResource }
  | { readonly status: "missing" }
  | { readonly status: "refused"; readonly reason: string },
  MapleFailure,
  MapleHttp
> {
  const namespace = parts["namespace"] ?? "";
  const monitor = parts["monitor"] ?? "";
  const existing = yield* fetchRuleInNamespace({ token, namespace, monitor, maybeImmutableIds });
  if (existing === null) return { status: "missing" };

  const patch: Record<string, unknown> = {};
  if (changes.name !== undefined) patch["name"] = changes.name;
  if (changes.message !== undefined) patch["notes"] = changes.message;
  if (changes.enabled !== undefined) patch["enabled"] = changes.enabled;
  if (changes.severity !== undefined) patch["severity"] = changes.severity;
  if (changes.operator !== undefined) patch["comparator"] = changes.operator;
  if (changes.threshold !== undefined) patch["threshold"] = changes.threshold;

  if (changes.windowSeconds !== undefined) {
    const minutes = validateWindowSeconds(changes.windowSeconds);
    if (Result.isFailure(minutes)) return { status: "refused", reason: minutes.failure };
    patch["window_minutes"] = minutes.success;
  }
  if (changes.query !== undefined) {
    const queryFields = buildMapleRuleQueryFields(namespace, changes.query);
    if (Result.isFailure(queryFields)) return { status: "refused", reason: queryFields.failure };
    Object.assign(patch, queryFields.success);
  }

  const http = yield* MapleHttp;
  const answer = yield* http.api({
    apiKey: token.apiKey,
    method: "PATCH",
    path: ["alerts", "rules", monitor],
    body: patch,
  });
  if (answer.status === 404) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `updating Maple monitor "${monitor}"` });
  const updated = yield* decoded({ schema: V2AlertRuleJson, answer, doing: `updating Maple monitor "${monitor}"` });
  return {
    status: "ready",
    resource: toMonitorResource({ namespace, rule: updated, appUrl: http.addresses.app }),
  };
}

/** Deletes a Maple alert rule in `namespace`, returning `missing` when not found. */
export function* remove({
  token,
  parts,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "removed" } | { readonly status: "missing" }, MapleFailure, MapleHttp> {
  const namespace = parts["namespace"] ?? "";
  const monitor = parts["monitor"] ?? "";
  const existing = yield* fetchRuleInNamespace({ token, namespace, monitor, maybeImmutableIds });
  if (existing === null) return { status: "missing" };

  const http = yield* MapleHttp;
  const answer = yield* http.api({ apiKey: token.apiKey, method: "DELETE", path: ["alerts", "rules", monitor] });
  if (answer.status === 404) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `deleting Maple monitor "${monitor}"` });
  return { status: "removed" };
}

/** Composes live monitor status from Maple's rule, latest incident, active silences, and latest check. */
export function* status({
  token,
  parts,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{
  readonly status: "found";
  readonly state: MonitorState;
  readonly enabled: boolean;
  readonly lastTriggeredAt: number | null;
  readonly mutedUntil: number | null;
}, MapleFailure, MapleHttp> {
  const namespace = parts["namespace"] ?? "";
  const monitor = parts["monitor"] ?? "";
  const rule = yield* fetchRuleInNamespace({ token, namespace, monitor, maybeImmutableIds });
  if (rule === null) {
    return yield* new MapleFailure({ message: `Maple monitor "${namespace}/${monitor}" was not found.` });
  }

  const http = yield* MapleHttp;
  const tag = namespaceTag(namespace);

  // Latest incident for this rule
  const incidentsAnswer = yield* http.api({
    apiKey: token.apiKey,
    method: "GET",
    path: ["alerts", "incidents"],
    query: { rule_id: monitor, limit: "1" },
  });
  if (!succeeded(incidentsAnswer)) {
    return yield* unexpected({ answer: incidentsAnswer, doing: `reading incidents for Maple monitor "${monitor}"` });
  }
  const incidents = yield* decoded({
    schema: V2AlertIncidentListJson,
    answer: incidentsAnswer,
    doing: `reading incidents for Maple monitor "${monitor}"`,
  });
  const latestIncident = incidents.data[0] ?? null;

  // Active silences covering this rule
  const silencesAnswer = yield* http.api({
    apiKey: token.apiKey,
    method: "GET",
    path: ["alerts", "silences"],
    query: { status: "active", limit: String(LIST_LIMIT) },
  });
  if (!succeeded(silencesAnswer)) {
    return yield* unexpected({ answer: silencesAnswer, doing: `reading active silences for Maple monitor "${monitor}"` });
  }
  const silences = yield* decoded({
    schema: V2AlertSilenceListJson,
    answer: silencesAnswer,
    doing: `reading active silences for Maple monitor "${monitor}"`,
  });
  let mutedUntil: number | null = null;
  for (const silence of silences.data) {
    const matchesRule = silence.matchers.rule_ids?.includes(monitor) === true;
    const matchesTag = silence.matchers.tags?.includes(tag) === true;
    if (!matchesRule && !matchesTag) continue;
    const endsAtMs = Date.parse(silence.ends_at);
    if (Number.isFinite(endsAtMs) && (mutedUntil === null || endsAtMs > mutedUntil)) {
      mutedUntil = endsAtMs;
    }
  }

  // Optional latest check for finer state when no incident is currently open
  let latestCheck: { readonly status: string; readonly level?: string | null } | null = null;
  const checksAnswer = yield* http.api({
    apiKey: token.apiKey,
    method: "GET",
    path: ["alerts", "rules", monitor, "checks"],
    query: { limit: "1" },
  });
  if (succeeded(checksAnswer)) {
    const parsedChecks = Schema.decodeUnknownResult(V2AlertCheckListJson)(checksAnswer.text);
    if (Result.isSuccess(parsedChecks) && parsedChecks.success.data[0] !== undefined) {
      latestCheck = parsedChecks.success.data[0];
    }
  }

  let state: MonitorState;
  if (latestIncident !== null && latestIncident.status === "open") {
    state = latestIncident.severity === "critical" ? "alert" : "warn";
  } else if (latestCheck !== null) {
    if (latestCheck.status === "breached") {
      const breachSeverity = latestCheck.level ?? rule.severity;
      state = breachSeverity === "critical" ? "alert" : "warn";
    } else if (latestCheck.status === "healthy") {
      state = "ok";
    } else {
      state = "noData";
    }
  } else if (rule.last_evaluated_at === null || rule.last_evaluated_at === undefined) {
    state = "noData";
  } else {
    state = "ok";
  }

  const triggeredIso = latestIncident?.last_triggered_at ?? latestIncident?.first_triggered_at ?? null;
  const parsedTriggered = triggeredIso !== null ? Date.parse(triggeredIso) : Number.NaN;
  const lastTriggeredAt = Number.isFinite(parsedTriggered) ? parsedTriggered : null;

  return {
    status: "found",
    state,
    enabled: rule.enabled,
    lastTriggeredAt,
    mutedUntil,
  };
}

/** Creates an active Maple silence targeting this alert rule. */
export function* mute({
  token,
  parts,
  until,
  reason,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly until: number;
  readonly reason: string;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{
  readonly status: "muted";
  readonly silenceId: string;
  readonly mutedUntil: number;
}, MapleFailure, MapleHttp> {
  const trimmedReason = reason.trim();
  if (trimmedReason === "") {
    return yield* new MapleFailure({ message: "Muting a Maple monitor requires a non-empty reason." });
  }
  const now = yield* Clock.currentTimeMillis;
  if (!Number.isFinite(until) || until <= now) {
    return yield* new MapleFailure({ message: "Muting a Maple monitor requires `until` to be a timestamp in the future." });
  }
  if (until - now > MAX_SILENCE_MS) {
    return yield* new MapleFailure({ message: "Maple alert silences cannot last longer than 30 days." });
  }

  const namespace = parts["namespace"] ?? "";
  const monitor = parts["monitor"] ?? "";
  const existing = yield* fetchRuleInNamespace({ token, namespace, monitor, maybeImmutableIds });
  if (existing === null) {
    return yield* new MapleFailure({ message: `Maple monitor "${namespace}/${monitor}" was not found.` });
  }

  const http = yield* MapleHttp;
  const answer = yield* http.api({
    apiKey: token.apiKey,
    method: "POST",
    path: ["alerts", "silences"],
    body: {
      reason: trimmedReason,
      matchers: { rule_ids: [monitor] },
      ends_at: new Date(until).toISOString(),
    },
  });
  if (!succeeded(answer)) {
    return yield* unexpected({ answer, doing: `muting Maple monitor "${monitor}"` });
  }
  const silence = yield* decoded({
    schema: V2AlertSilenceJson,
    answer,
    doing: `muting Maple monitor "${monitor}"`,
  });
  const parsedEnd = Date.parse(silence.ends_at);
  return {
    status: "muted",
    silenceId: silence.id,
    mutedUntil: Number.isFinite(parsedEnd) ? parsedEnd : until,
  };
}

/** Ends a specific silence or every active silence targeting this alert rule. */
export function* unmute({
  token,
  parts,
  silenceId,
  maybeImmutableIds,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly silenceId?: string;
  readonly maybeImmutableIds: Option.Option<ReadonlyArray<string>>;
}): Effect.fn.Return<{ readonly status: "unmuted" }, MapleFailure, MapleHttp> {
  const namespace = parts["namespace"] ?? "";
  const monitor = parts["monitor"] ?? "";
  const existing = yield* fetchRuleInNamespace({ token, namespace, monitor, maybeImmutableIds });
  if (existing === null) {
    return yield* new MapleFailure({ message: `Maple monitor "${namespace}/${monitor}" was not found.` });
  }

  const http = yield* MapleHttp;
  if (silenceId !== undefined) {
    const answer = yield* http.api({
      apiKey: token.apiKey,
      method: "POST",
      path: ["alerts", "silences", silenceId, "end"],
    });
    if (!succeeded(answer)) {
      return yield* unexpected({ answer, doing: `ending Maple silence "${silenceId}"` });
    }
    return { status: "unmuted" };
  }

  const silencesAnswer = yield* http.api({
    apiKey: token.apiKey,
    method: "GET",
    path: ["alerts", "silences"],
    query: { status: "active", limit: String(LIST_LIMIT) },
  });
  if (!succeeded(silencesAnswer)) {
    return yield* unexpected({ answer: silencesAnswer, doing: `listing active silences for Maple monitor "${monitor}"` });
  }
  const silences = yield* decoded({
    schema: V2AlertSilenceListJson,
    answer: silencesAnswer,
    doing: `listing active silences for Maple monitor "${monitor}"`,
  });
  for (const silence of silences.data) {
    if (silence.matchers.rule_ids?.includes(monitor) !== true) continue;
    const endAnswer = yield* http.api({
      apiKey: token.apiKey,
      method: "POST",
      path: ["alerts", "silences", silence.id, "end"],
    });
    if (!succeeded(endAnswer)) {
      return yield* unexpected({ answer: endAnswer, doing: `ending Maple silence "${silence.id}"` });
    }
  }
  return { status: "unmuted" };
}
