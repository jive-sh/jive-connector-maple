import { Array as Arr, Clock, Effect, Option, Predicate, Record as Rec, Result, Schema, pipe } from "effect";
import { reachIncludes, type SystemResolveResult } from "jive-abstract-connector";
import type {
  LogSeverity,
  MonitorChanges,
  MonitorOperator,
  MonitorQuery,
  MonitorResource,
  MonitorSeverity,
  MonitorSpec,
  MonitorState,
} from "jive-resource-provider-observability";
import { PAGE_FIELDS, decoded, errorDetailOf, nextCursorOf, succeeded, unexpected } from "./answers";
import { partOf, type AnswerOf, type CallOf } from "./call";
import { mapleFailed, type MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";
import { decodeMaplePublicId } from "./publicId";

const MAX_TAG_LENGTH = 32;
const MIN_WINDOW_MINUTES = 1;
const MAX_WINDOW_MINUTES = 1440;
const MAX_SILENCE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ATTR_FILTERS = 5;
const WHERE_KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const LIST_LIMIT = 100;
const MAX_LIST_PAGES = 20;
const MANAGED_DESTINATION_NAME = "Jive monitors";

const NAMESPACE_TAG_PREFIX = "ns:";

export const namespaceTag = (namespace: string): string => `${NAMESPACE_TAG_PREFIX}${namespace}`;

/** Resolves a resource's primary namespace from its `ns:<namespace>` tags and verifies every tag satisfies `reach`. */
export function resolveNamespaceInReach({
  tags,
  reach,
  kind,
  targetId,
}: {
  readonly tags: ReadonlyArray<string>;
  readonly reach: ReadonlyArray<string>;
  readonly kind: "monitor" | "dashboard";
  readonly targetId: string;
}): Effect.Effect<string, MapleFailure> {
  const namespaces = Arr.getSomes(
    tags.map((tag) => {
      if (!tag.startsWith(NAMESPACE_TAG_PREFIX)) return Option.none();
      const namespace = tag.slice(NAMESPACE_TAG_PREFIX.length);
      return namespace !== "" ? Option.some(namespace) : Option.none();
    }),
  );
  const maybePrimary = Arr.head(namespaces);
  if (Option.isNone(maybePrimary)) {
    return Effect.fail(mapleFailed(`Maple ${kind} "${targetId}" has no namespace tag and cannot be accessed.`));
  }
  const maybeOutOfReach = Arr.findFirst(namespaces, (namespace) => !reachIncludes(reach, namespace));
  if (Option.isSome(maybeOutOfReach)) {
    return Effect.fail(mapleFailed(`the connection doesn't reach "${maybeOutOfReach.value}"`));
  }
  return Effect.succeed(maybePrimary.value);
}

/** Validates that the namespace tag (`ns:<namespace>`) fits Maple's 32-character tag cap. */
export function validateNamespaceTag(namespace: string): Result.Result<string, string> {
  const tag = namespaceTag(namespace);
  if (tag.length > MAX_TAG_LENGTH) {
    return Result.fail(`Maple alert rule tags are limited to ${MAX_TAG_LENGTH} characters; namespace "${namespace}" produces "${tag}" (${tag.length} chars).`);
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
    return Result.fail(`Maple monitor windowSeconds must be between ${MIN_WINDOW_MINUTES * 60} and ${MAX_WINDOW_MINUTES * 60} seconds (1 to 1440 minutes).`);
  }
  return Result.succeed(minutes);
}

/** Validates and trims a monitor name for Maple's trimmed `NonEmptyString` rule name schema. */
export function validateMonitorName(name: string): Result.Result<string, string> {
  const trimmed = name.trim();
  if (trimmed === "") {
    return Result.fail("Maple monitor name must be non-empty.");
  }
  return Result.succeed(trimmed);
}

/** Validates that a monitor threshold is a finite number. */
export function validateThreshold(threshold: number): Result.Result<number, string> {
  if (!Number.isFinite(threshold)) {
    return Result.fail("Maple monitor threshold must be a finite number.");
  }
  return Result.succeed(threshold);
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

function buildAttributeClauses(maybeFilter: Option.Option<Readonly<Record<string, string>>>): Result.Result<Array<string>, string> {
  const entries = Object.entries(Option.getOrElse(maybeFilter, () => ({})));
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

const encodeRuleQuery = Schema.encodeSync(
  Schema.Struct({
    signal_type: Schema.String,
    environments: Schema.Array(Schema.String),
    query_builder_draft: Schema.OptionFromNullOr(Schema.Record(Schema.String, Schema.String)),
    raw_query_sql: Schema.OptionFromNullOr(Schema.String),
    raw_query_reducer: Schema.OptionFromNullOr(Schema.String),
  }),
);

const builderQuery = (draft: Readonly<Record<string, string>>) =>
  encodeRuleQuery({
    signal_type: "builder_query",
    environments: [],
    query_builder_draft: Option.some({ id: "q", name: "A", ...draft }),
    raw_query_sql: Option.none(),
    raw_query_reducer: Option.none(),
  });

/**
 * Builds the Maple `signal_type`, `environments`, `query_builder_draft`, and `raw_query_*` wire
 * fields conforming to `@maple/query-model`'s `QueryBuilderQueryDraftSchema` and `/v2/alerts/rules`.
 */
export function buildMapleRuleQueryFields(namespace: string, query: MonitorQuery): Result.Result<Record<string, unknown>, string> {
  const quotedNs = quoteWhereClauseValue(namespace);
  if (Result.isFailure(quotedNs)) return Result.fail(quotedNs.failure);

  if (query.kind === "metric") {
    const metricName = query.metric.trim();
    if (metricName === "") {
      return Result.fail("Metric monitor query requires a non-empty metric name.");
    }
    const attrClauses = buildAttributeClauses(Option.fromUndefinedOr(query.filter));
    if (Result.isFailure(attrClauses)) return Result.fail(attrClauses.failure);
    const whereClause = [`service.name = ${quotedNs.success}`, ...attrClauses.success].join(" AND ");
    return Result.succeed(
      builderQuery({
        dataSource: "metrics",
        metricName,
        aggregation: query.aggregation,
        whereClause,
      }),
    );
  }

  if (query.kind === "log") {
    const attrClauses = buildAttributeClauses(Option.fromUndefinedOr(query.filter));
    if (Result.isFailure(attrClauses)) return Result.fail(attrClauses.failure);
    const clauses: Array<string> = [`resource.service.namespace = ${quotedNs.success}`];
    if (query.search.trim() !== "") {
      const quotedSearch = quoteWhereClauseValue(query.search.trim());
      if (Result.isFailure(quotedSearch)) return Result.fail(quotedSearch.failure);
      clauses.push(`body contains ${quotedSearch.success}`);
    }
    const maybeSeverity = Option.fromUndefinedOr(query.severity);
    if (Option.isSome(maybeSeverity)) {
      clauses.push(`severity = "${maybeSeverity.value.toUpperCase()}"`);
    }
    clauses.push(...attrClauses.success);
    return Result.succeed(
      builderQuery({
        dataSource: "logs",
        aggregation: "count",
        whereClause: clauses.join(" AND "),
      }),
    );
  }

  if (query.expression.trim() === "") {
    return Result.fail("Raw monitor query expression must be non-empty.");
  }
  return Result.succeed(
    encodeRuleQuery({
      signal_type: "raw_query",
      environments: [],
      query_builder_draft: Option.none(),
      raw_query_sql: Option.some(query.expression),
      raw_query_reducer: Option.some("identity"),
    }),
  );
}

const V2AlertRuleSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  notes: Schema.OptionFromOptionalNullOr(Schema.String),
  enabled: Schema.Boolean,
  severity: Schema.String,
  tags: Schema.Array(Schema.String),
  signal_type: Schema.String,
  comparator: Schema.String,
  threshold: Schema.Number,
  window_minutes: Schema.Number,
  query_builder_draft: Schema.OptionFromOptionalNullOr(Schema.Record(Schema.String, Schema.Unknown)),
  raw_query_sql: Schema.OptionFromOptionalNullOr(Schema.String),
  last_evaluated_at: Schema.OptionFromOptionalNullOr(Schema.String),
});
type V2AlertRule = typeof V2AlertRuleSchema.Type;

const V2AlertRuleJson = Schema.fromJsonString(V2AlertRuleSchema);
const V2AlertRuleListJson = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(V2AlertRuleSchema),
    ...PAGE_FIELDS,
  }),
);

const V2AlertIncidentSchema = Schema.Struct({
  id: Schema.String,
  rule_id: Schema.String,
  status: Schema.String,
  severity: Schema.String,
  first_triggered_at: Schema.OptionFromOptionalNullOr(Schema.String),
  last_triggered_at: Schema.OptionFromOptionalNullOr(Schema.String),
});
const V2AlertIncidentListJson = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(V2AlertIncidentSchema),
  }),
);

const V2AlertSilenceSchema = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  ends_at: Schema.String,
  matchers: Schema.Struct({
    rule_ids: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
    tags: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  }),
});
const V2AlertSilenceJson = Schema.fromJsonString(V2AlertSilenceSchema);
const V2AlertSilenceListJson = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(V2AlertSilenceSchema),
  }),
);

const V2AlertCheckSchema = Schema.Struct({
  status: Schema.String,
  level: Schema.OptionFromOptionalNullOr(Schema.String),
  skip_reason: Schema.OptionFromOptionalNullOr(Schema.String),
});
const V2AlertCheckListJson = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(V2AlertCheckSchema),
  }),
);

const V2AlertDestinationSchema = Schema.Struct({ id: Schema.NonEmptyString, enabled: Schema.Boolean });
const V2AlertDestinationJson = Schema.fromJsonString(V2AlertDestinationSchema);
const V2AlertDestinationListJson = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(V2AlertDestinationSchema), ...PAGE_FIELDS }));

const V2EscalationChainSchema = Schema.Struct({ id: Schema.NonEmptyString });
const V2EscalationChainListJson = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(V2EscalationChainSchema), ...PAGE_FIELDS }));

const SessionUserJson = Schema.fromJsonString(Schema.Struct({ userId: Schema.NonEmptyString }));

interface MapleTask {
  readonly token: MapleToken;
  readonly doing: string;
}

interface RuleRoutingInput {
  readonly token: MapleToken;
  readonly monitorName: string;
}

interface DestinationRouting {
  readonly kind: "destinations";
  readonly destinationIds: ReadonlyArray<string>;
}

interface EscalationChainRouting {
  readonly kind: "escalationChain";
  readonly escalationChainId: string;
}

type RuleRouting = DestinationRouting | EscalationChainRouting;
type AlertDestination = typeof V2AlertDestinationSchema.Type;

const AGGREGATIONS = ["avg", "sum", "min", "max", "count", "p95", "p99"] as const;
const LOG_SEVERITIES = ["debug", "info", "warn", "error", "fatal"] as const;

const FORBIDDEN_FILTER_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SEARCH_CLAUSE = /^body\s+contains\s+(?:"([^"]*)"|'([^']*)'|([^\s"']+))$/i;
const SEVERITY_CLAUSE = /^severity\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))$/i;
const ATTRIBUTE_CLAUSE = /^attr\.([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))$/;

/** The texts `pattern` captured in `clause`, without those of its alternatives that weren't there; [] when it doesn't match. */
const capturedBy = (pattern: RegExp, clause: string): ReadonlyArray<string> =>
  Option.match(Option.fromNullOr(pattern.exec(clause)), {
    onNone: () => [],
    onSome: ([_whole, ...groups]) => Arr.getSomes(groups.map((group) => Option.fromUndefinedOr(group))),
  });

// Maple treats backslashes literally. Only the matching quote closes a value.
// Keep unsupported parenthesized expressions intact so no inner filter leaks out.
function splitAndClauses(expression: string): Array<string> {
  const clauses: Array<string> = [];
  let quote = "";
  let depth = 0;
  let start = 0;
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression.charAt(index);
    if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && /\s/.test(char)) {
      while (/\s/.test(expression.charAt(index + 1))) index += 1;
      if (expression.slice(index + 1, index + 4).toUpperCase() === "AND" && /\s/.test(expression.charAt(index + 4))) {
        clauses.push(expression.slice(start, index).trim());
        index += 4;
        start = index + 1;
      }
    }
  }
  clauses.push(expression.slice(start).trim());
  return clauses;
}

export function parseWhereClause(whereClause: string): {
  readonly search: string;
  readonly maybeSeverity: Option.Option<LogSeverity>;
  readonly filter: Record<string, string>;
} {
  let search = "";
  let maybeSeverity = Option.none<LogSeverity>();
  const filter: Record<string, string> = {};
  for (const clause of splitAndClauses(whereClause)) {
    for (const value of capturedBy(SEARCH_CLAUSE, clause)) search = value;
    for (const value of capturedBy(SEVERITY_CLAUSE, clause)) {
      maybeSeverity = Option.orElse(
        Arr.findFirst(LOG_SEVERITIES, (severity) => severity === value.toLowerCase()),
        () => maybeSeverity,
      );
    }
    const attribute = capturedBy(ATTRIBUTE_CLAUSE, clause);
    const maybeAttribute = Option.all({ key: Arr.get(attribute, 0), value: Arr.get(attribute, 1) });
    if (Option.isSome(maybeAttribute) && !FORBIDDEN_FILTER_KEYS.has(maybeAttribute.value.key)) {
      filter[maybeAttribute.value.key] = maybeAttribute.value.value;
    }
  }
  return { search, maybeSeverity, filter };
}

function queryOfRule(rule: V2AlertRule): MonitorQuery {
  const { signal_type: signal, query_builder_draft: maybeDraft, raw_query_sql: maybeSql } = rule;
  if (signal === "builder_query" && Option.isSome(maybeDraft)) {
    const textIn = (name: string): Option.Option<string> => Option.filter(Rec.get(maybeDraft.value, name), Predicate.isString);
    const { search, maybeSeverity, filter } = parseWhereClause(Option.getOrElse(textIn("whereClause"), () => ""));
    const filterField = Object.keys(filter).length > 0 ? { filter } : {};
    const maybeDataSource = textIn("dataSource");
    if (Option.contains(maybeDataSource, "metrics")) {
      const maybeAggregation = Option.flatMap(textIn("aggregation"), (text) => Arr.findFirst(AGGREGATIONS, (aggregation) => aggregation === text));
      return {
        kind: "metric",
        metric: Option.getOrElse(textIn("metricName"), () => ""),
        aggregation: Option.getOrElse(maybeAggregation, () => "avg"),
        ...filterField,
      };
    }
    if (Option.contains(maybeDataSource, "logs")) {
      return {
        kind: "log",
        search,
        ...Option.match(maybeSeverity, { onNone: () => ({}), onSome: (severity) => ({ severity }) }),
        ...filterField,
      };
    }
  }
  return { kind: "raw", expression: Option.getOrElse(maybeSql, () => signal) };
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

const encodeMutedUntil = Schema.encodeSync(Schema.Struct({ mutedUntil: Schema.OptionFromNullOr(Schema.Number) }));

/** The rule as Maple's rule endpoints say it. Only `status` asks for its incidents, silences and checks. */
function toMonitorResource({ namespace, rule, appUrl }: { readonly namespace: string; readonly rule: V2AlertRule; readonly appUrl: string }): MonitorResource {
  return {
    id: `${namespace}/${rule.id}`,
    immutableId: rule.id,
    namespace,
    name: rule.name,
    query: queryOfRule(rule),
    message: Option.getOrElse(rule.notes, () => ""),
    threshold: rule.threshold,
    operator: operatorOf(rule.comparator),
    windowSeconds: rule.window_minutes * 60,
    severity: severityOf(rule.severity),
    enabled: rule.enabled,
    state: Option.isNone(rule.last_evaluated_at) ? "noData" : "ok",
    ...encodeMutedUntil({ mutedUntil: Option.none() }),
    url: `${appUrl}/alerts/rules/${decodeMaplePublicId("alrt", rule.id)}`,
  };
}

type MonitorTarget = { readonly kind: "scoped"; readonly namespace: string; readonly monitor: string } | { readonly kind: "opaque"; readonly monitor: string };

function parseMonitorTarget({
  id,
  parts,
}: {
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.Effect<MonitorTarget, MapleFailure> {
  const maybeNamespace = Rec.get(parts, "namespace");
  const maybeMonitor = Rec.get(parts, "monitor");
  if (Option.isSome(maybeNamespace) && Option.isSome(maybeMonitor)) {
    return Effect.succeed({ kind: "scoped", namespace: maybeNamespace.value, monitor: maybeMonitor.value });
  }
  if (Option.isNone(maybeNamespace) && Option.isNone(maybeMonitor) && id.trim() !== "" && !id.includes("/")) {
    return Effect.succeed({ kind: "opaque", monitor: id });
  }
  return Effect.fail(mapleFailed("The id names no monitor."));
}

function* fetchRule({
  token,
  id,
  parts,
  reach,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<Option.Option<{ readonly namespace: string; readonly monitor: string; readonly rule: V2AlertRule }>, MapleFailure, MapleHttp> {
  const target = yield* parseMonitorTarget({ id, parts });
  const http = yield* MapleHttp;
  const answer = yield* http.read({ apiKey: token.apiKey, path: ["alerts", "rules", target.monitor], query: {} });
  if (answer.status === 404) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `reading Maple monitor "${target.monitor}"` });
  const rule = yield* decoded({ schema: V2AlertRuleJson, answer, doing: `reading Maple monitor "${target.monitor}"` });
  if (target.kind === "scoped") {
    if (!rule.tags.includes(namespaceTag(target.namespace))) return Option.none();
    if (!reachIncludes(reach, target.namespace)) {
      return yield* mapleFailed(`the connection doesn't reach "${target.namespace}"`);
    }
    return Option.some({ namespace: target.namespace, monitor: target.monitor, rule });
  }
  const namespace = yield* resolveNamespaceInReach({ tags: rule.tags, reach, kind: "monitor", targetId: target.monitor });
  return Option.some({ namespace, monitor: rule.id, rule });
}

const monitorNotFound = (id: string): MapleFailure => mapleFailed(`Maple monitor "${id}" was not found.`);

function* listAlertDestinations({ token, doing }: MapleTask): Effect.fn.Return<Array<AlertDestination>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const destinations: Array<AlertDestination> = [];
  let maybeCursor = Option.none<string>();
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query = {
      limit: String(LIST_LIMIT),
      ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    };
    const answer = yield* http.read({ apiKey: token.apiKey, path: ["alerts", "destinations"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const body = yield* decoded({ schema: V2AlertDestinationListJson, answer, doing });
    destinations.push(...body.data);
    maybeCursor = nextCursorOf(body);
    if (Option.isNone(maybeCursor)) break;
  }
  return destinations;
}

function* findFirstEscalationChainId({ token, doing }: MapleTask): Effect.fn.Return<Option.Option<string>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const answer = yield* http.read({ apiKey: token.apiKey, path: ["alerts", "escalation_chains"], query: { limit: "1" } });
  if (answer.status === 404) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing });
  const body = yield* decoded({ schema: V2EscalationChainListJson, answer, doing });
  return Option.map(Arr.head(body.data), ({ id }) => id);
}

function* createDefaultEmailDestination({ token, doing }: MapleTask): Effect.fn.Return<Result.Result<string, string>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const sessionAnswer = yield* http.session({ method: "GET", path: ["session"], apiKey: token.apiKey });
  if (!succeeded(sessionAnswer)) {
    const suffix = Option.match(errorDetailOf(sessionAnswer), { onNone: () => "", onSome: (text) => `: ${text}` });
    return Result.fail(`reading the Maple session returned HTTP ${sessionAnswer.status}${suffix}`);
  }
  const maybeSession = Schema.decodeUnknownOption(SessionUserJson)(sessionAnswer.text);
  if (Option.isNone(maybeSession)) {
    return Result.fail("the Maple session did not include a userId");
  }
  const destBody = {
    type: "email",
    name: MANAGED_DESTINATION_NAME,
    member_user_ids: [maybeSession.value.userId],
    enabled: true,
  };
  const destAnswer = yield* http.send({ apiKey: token.apiKey, method: "POST", path: ["alerts", "destinations"], maybeBody: Option.some(destBody) });
  if (destAnswer.refusesSignIn) return yield* unexpected({ answer: destAnswer, doing });
  if (!succeeded(destAnswer)) {
    const suffix = Option.match(errorDetailOf(destAnswer), { onNone: () => "", onSome: (text) => `: ${text}` });
    return Result.fail(`creating a default email destination returned HTTP ${destAnswer.status}${suffix}`);
  }
  const created = yield* decoded({ schema: V2AlertDestinationJson, answer: destAnswer, doing });
  return Result.succeed(created.id);
}

/**
 * Maple rejects alert rules whose tiers have neither an alert destination nor an escalation chain
 * (`packages/backend-alerting/src/services/alerts/alert-thresholds.ts`). Resolves routing in order:
 * enabled org destinations -> first escalation chain -> first disabled destination -> reusable email destination.
 */
function* resolveRuleRouting({ token, monitorName }: RuleRoutingInput): Effect.fn.Return<Result.Result<RuleRouting, string>, MapleFailure, MapleHttp> {
  const listDoing = `creating Maple monitor "${monitorName}" (listing alert destinations)`;
  const destinations = yield* listAlertDestinations({ token, doing: listDoing });
  const enabledIds = destinations.filter((destination) => destination.enabled).map((destination) => destination.id);
  if (enabledIds.length > 0) {
    return Result.succeed({ kind: "destinations", destinationIds: enabledIds });
  }
  const chainDoing = `creating Maple monitor "${monitorName}" (listing escalation chains)`;
  const maybeChainId = yield* findFirstEscalationChainId({ token, doing: chainDoing });
  if (Option.isSome(maybeChainId)) {
    return Result.succeed({ kind: "escalationChain", escalationChainId: maybeChainId.value });
  }
  const maybeDisabled = Arr.head(destinations);
  if (Option.isSome(maybeDisabled)) {
    return Result.succeed({ kind: "destinations", destinationIds: [maybeDisabled.value.id] });
  }
  const createDoing = `creating Maple monitor "${monitorName}" (creating default alert destination)`;
  const created = yield* createDefaultEmailDestination({ token, doing: createDoing });
  if (Result.isFailure(created)) {
    return Result.fail(`Maple requires an alert destination or escalation chain (${created.failure}). Configure one in Maple and retry.`);
  }
  return Result.succeed({ kind: "destinations", destinationIds: [created.success] });
}

function routingFieldsOf(routing: RuleRouting, severity: MonitorSeverity, threshold: number): Record<string, unknown> {
  if (routing.kind === "destinations") {
    return { severity, threshold, destination_ids: routing.destinationIds };
  }
  return {
    thresholds: [{ severity, value: threshold, destination_ids: [], escalation_chain_id: routing.escalationChainId }],
  };
}

/** Resolves `<namespace>/<name-or-id>` to Maple's bare globally unique alert rule ID (no `/`). */
export function* resolve({
  token,
  parts,
}: {
  readonly token: MapleToken;
  readonly name: string;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.fn.Return<SystemResolveResult, MapleFailure, MapleHttp> {
  const namespace = yield* partOf(parts, "namespace");
  const target = yield* partOf(parts, "monitor");
  const tag = namespaceTag(namespace);
  const http = yield* MapleHttp;

  const direct = yield* http.read({ apiKey: token.apiKey, path: ["alerts", "rules", target], query: {} });
  if (succeeded(direct)) {
    const rule = yield* decoded({ schema: V2AlertRuleJson, answer: direct, doing: `resolving Maple monitor "${target}"` });
    if (rule.tags.includes(tag)) return { status: "resolved", immutableId: rule.id };
  } else if (direct.status !== 404 && direct.status !== 400) {
    return yield* unexpected({ answer: direct, doing: `resolving Maple monitor "${target}"` });
  }

  let maybeCursor = Option.none<string>();
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query = {
      limit: String(LIST_LIMIT),
      ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    };
    const answer = yield* http.read({ apiKey: token.apiKey, path: ["alerts", "rules"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: `resolving Maple monitor "${target}"` });
    const body = yield* decoded({ schema: V2AlertRuleListJson, answer, doing: `resolving Maple monitor "${target}"` });
    const maybeMatch = Arr.findFirst(body.data, (rule) => rule.tags.includes(tag) && (rule.id === target || rule.name === target));
    if (Option.isSome(maybeMatch)) {
      return { status: "resolved", immutableId: maybeMatch.value.id };
    }
    maybeCursor = nextCursorOf(body);
    if (Option.isNone(maybeCursor)) break;
  }
  return { status: "not_found" };
}

/** Creates a Maple alert rule scoped to `spec.namespace`. */
export function* create({
  token,
  spec,
}: {
  readonly token: MapleToken;
  readonly spec: MonitorSpec;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: MonitorResource } | { readonly status: "refused"; readonly reason: string },
  MapleFailure,
  MapleHttp
> {
  const name = validateMonitorName(spec.name);
  if (Result.isFailure(name)) return { status: "refused", reason: name.failure };
  const tag = validateNamespaceTag(spec.namespace);
  if (Result.isFailure(tag)) return { status: "refused", reason: tag.failure };
  const windowMinutes = validateWindowSeconds(spec.windowSeconds);
  if (Result.isFailure(windowMinutes)) return { status: "refused", reason: windowMinutes.failure };
  const threshold = validateThreshold(spec.threshold);
  if (Result.isFailure(threshold)) return { status: "refused", reason: threshold.failure };
  const queryFields = buildMapleRuleQueryFields(spec.namespace, spec.query);
  if (Result.isFailure(queryFields)) return { status: "refused", reason: queryFields.failure };

  const routing = yield* resolveRuleRouting({ token, monitorName: name.success });
  if (Result.isFailure(routing)) return { status: "refused", reason: routing.failure };

  const http = yield* MapleHttp;
  const severity: MonitorSeverity = Option.getOrElse(Option.fromUndefinedOr(spec.severity), () => "warning");
  const routingFields = routingFieldsOf(routing.success, severity, threshold.success);
  const body = {
    name: name.success,
    notes: spec.message,
    enabled: Option.getOrElse(Option.fromUndefinedOr(spec.enabled), () => true),
    comparator: spec.operator,
    window_minutes: windowMinutes.success,
    tags: [tag.success],
    ...routingFields,
    ...queryFields.success,
  };
  const answer = yield* http.send({ apiKey: token.apiKey, method: "POST", path: ["alerts", "rules"], maybeBody: Option.some(body) });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `creating Maple monitor "${name.success}"` });
  const rule = yield* decoded({ schema: V2AlertRuleJson, answer, doing: `creating Maple monitor "${name.success}"` });
  return {
    status: "ready",
    resource: toMonitorResource({ namespace: spec.namespace, rule, appUrl: http.addresses.app }),
  };
}

/** Reads a single Maple alert rule by `<namespace>/<id>` or bare `rule.id` if it exists and satisfies connection reach. */
export function* get({
  token,
  id,
  parts,
  reach,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: MonitorResource } | { readonly status: "missing" }, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const maybeFound = yield* fetchRule({ token, id, parts, reach });
  if (Option.isNone(maybeFound)) return { status: "missing" };
  return {
    status: "found",
    resource: toMonitorResource({ namespace: maybeFound.value.namespace, rule: maybeFound.value.rule, appUrl: http.addresses.app }),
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
  let maybeCursor = Option.none<string>();
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query = {
      limit: String(LIST_LIMIT),
      ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    };
    const answer = yield* http.read({ apiKey: token.apiKey, path: ["alerts", "rules"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: "listing Maple monitors" });
    const body = yield* decoded({ schema: V2AlertRuleListJson, answer, doing: "listing Maple monitors" });
    for (const rule of body.data) {
      if (rule.tags.includes(tag)) {
        results.push(toMonitorResource({ namespace, rule, appUrl: http.addresses.app }));
      }
    }
    maybeCursor = nextCursorOf(body);
    if (Option.isNone(maybeCursor)) break;
  }
  return results;
}

/** A field of a rule's change, or nothing for one that stays. */
const changed = (name: string, maybeValue: Option.Option<unknown>) => Option.match(maybeValue, { onNone: () => ({}), onSome: (value) => ({ [name]: value }) });

/** Updates an existing Maple alert rule by `<namespace>/<id>` or bare `rule.id`. */
export function* update({
  token,
  id,
  parts,
  reach,
  changes,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
  readonly changes: MonitorChanges;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: MonitorResource } | { readonly status: "missing" } | { readonly status: "refused"; readonly reason: string },
  MapleFailure,
  MapleHttp
> {
  const maybeExisting = yield* fetchRule({ token, id, parts, reach });
  if (Option.isNone(maybeExisting)) return { status: "missing" };
  const { namespace, monitor } = maybeExisting.value;

  const name = Result.transposeMapOption(Option.fromUndefinedOr(changes.name), validateMonitorName);
  if (Result.isFailure(name)) return { status: "refused", reason: name.failure };
  const threshold = Result.transposeMapOption(Option.fromUndefinedOr(changes.threshold), validateThreshold);
  if (Result.isFailure(threshold)) return { status: "refused", reason: threshold.failure };
  const windowMinutes = Result.transposeMapOption(Option.fromUndefinedOr(changes.windowSeconds), validateWindowSeconds);
  if (Result.isFailure(windowMinutes)) return { status: "refused", reason: windowMinutes.failure };
  const queryFields = Result.transposeMapOption(Option.fromUndefinedOr(changes.query), (query) => buildMapleRuleQueryFields(namespace, query));
  if (Result.isFailure(queryFields)) return { status: "refused", reason: queryFields.failure };
  const patch = {
    ...changed("name", name.success),
    ...changed("notes", Option.fromUndefinedOr(changes.message)),
    ...changed("enabled", Option.fromUndefinedOr(changes.enabled)),
    ...changed("severity", Option.fromUndefinedOr(changes.severity)),
    ...changed("comparator", Option.fromUndefinedOr(changes.operator)),
    ...changed("threshold", threshold.success),
    ...changed("window_minutes", windowMinutes.success),
    ...Option.getOrElse(queryFields.success, () => ({})),
  };

  const http = yield* MapleHttp;
  const answer = yield* http.send({
    apiKey: token.apiKey,
    method: "PATCH",
    path: ["alerts", "rules", monitor],
    maybeBody: Option.some(patch),
  });
  if (answer.status === 404) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `updating Maple monitor "${monitor}"` });
  const updated = yield* decoded({ schema: V2AlertRuleJson, answer, doing: `updating Maple monitor "${monitor}"` });
  return {
    status: "ready",
    resource: toMonitorResource({ namespace, rule: updated, appUrl: http.addresses.app }),
  };
}

/** Deletes a Maple alert rule by `<namespace>/<id>` or bare `rule.id`, returning `missing` when not found. */
export function* remove({
  token,
  id,
  parts,
  reach,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<{ readonly status: "removed" } | { readonly status: "missing" }, MapleFailure, MapleHttp> {
  const maybeExisting = yield* fetchRule({ token, id, parts, reach });
  if (Option.isNone(maybeExisting)) return { status: "missing" };
  const { monitor } = maybeExisting.value;

  const http = yield* MapleHttp;
  const answer = yield* http.send({ apiKey: token.apiKey, method: "DELETE", path: ["alerts", "rules", monitor], maybeBody: Option.none() });
  if (answer.status === 404) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `deleting Maple monitor "${monitor}"` });
  return { status: "removed" };
}

/** A rule's state: what its open incident says, or its latest check, or whether Maple ever evaluated it. */
function stateOf({
  rule,
  maybeIncident,
  maybeCheck,
}: {
  readonly rule: V2AlertRule;
  readonly maybeIncident: Option.Option<typeof V2AlertIncidentSchema.Type>;
  readonly maybeCheck: Option.Option<typeof V2AlertCheckSchema.Type>;
}): MonitorState {
  const maybeOpen = Option.filter(maybeIncident, (incident) => incident.status === "open");
  if (Option.isSome(maybeOpen)) return maybeOpen.value.severity === "critical" ? "alert" : "warn";
  if (Option.isNone(maybeCheck)) return Option.isNone(rule.last_evaluated_at) ? "noData" : "ok";
  const { status: outcome, level } = maybeCheck.value;
  if (outcome === "breached") return Option.getOrElse(level, () => rule.severity) === "critical" ? "alert" : "warn";
  return outcome === "healthy" ? "ok" : "noData";
}

const encodeLastTriggeredAt = Schema.encodeSync(Schema.Struct({ lastTriggeredAt: Schema.OptionFromNullOr(Schema.Number) }));

/** Composes live monitor status from Maple's rule, latest incident, active silences, and latest check. */
export function* status({ token, id, parts, reach }: CallOf<"monitor", "status">): Effect.fn.Return<AnswerOf<"monitor", "status">, MapleFailure, MapleHttp> {
  const maybeFound = yield* fetchRule({ token, id, parts, reach });
  if (Option.isNone(maybeFound)) return yield* monitorNotFound(id);
  const { namespace, monitor, rule } = maybeFound.value;

  const http = yield* MapleHttp;
  const tag = namespaceTag(namespace);

  // Latest incident for this rule
  const incidentsAnswer = yield* http.read({
    apiKey: token.apiKey,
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
  const maybeIncident = Arr.head(incidents.data);

  // Active silences covering this rule
  const silencesAnswer = yield* http.read({
    apiKey: token.apiKey,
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
  const ends = silences.data
    .filter(({ matchers }) => Option.exists(matchers.rule_ids, (ids) => ids.includes(monitor)) || Option.exists(matchers.tags, (tags) => tags.includes(tag)))
    .map((silence) => Date.parse(silence.ends_at))
    .filter(Number.isFinite);
  const maybeMutedUntil = ends.length === 0 ? Option.none<number>() : Option.some(Math.max(...ends));

  // Optional latest check for finer state when no incident is currently open
  const checksAnswer = yield* http.read({
    apiKey: token.apiKey,
    path: ["alerts", "rules", monitor, "checks"],
    query: { limit: "1" },
  });
  const maybeCheck = succeeded(checksAnswer)
    ? Option.flatMap(Schema.decodeUnknownOption(V2AlertCheckListJson)(checksAnswer.text), ({ data }) => Arr.head(data))
    : Option.none();

  const maybeTriggeredAt = pipe(
    maybeIncident,
    Option.flatMap((incident) => Option.orElse(incident.last_triggered_at, () => incident.first_triggered_at)),
    Option.map(Date.parse),
    Option.filter(Number.isFinite),
  );

  return {
    status: "found",
    state: stateOf({ rule, maybeIncident, maybeCheck }),
    enabled: rule.enabled,
    ...encodeLastTriggeredAt({ lastTriggeredAt: maybeTriggeredAt }),
    ...encodeMutedUntil({ mutedUntil: maybeMutedUntil }),
  };
}

/** Creates an active Maple silence targeting this alert rule. */
export function* mute({
  token,
  id,
  parts,
  reach,
  until,
  reason,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
  readonly until: number;
  readonly reason: string;
}): Effect.fn.Return<
  {
    readonly status: "muted";
    readonly silenceId: string;
    readonly mutedUntil: number;
  },
  MapleFailure,
  MapleHttp
> {
  const trimmedReason = reason.trim();
  if (trimmedReason === "") {
    return yield* mapleFailed("Muting a Maple monitor requires a non-empty reason.");
  }
  const now = yield* Clock.currentTimeMillis;
  if (!Number.isFinite(until) || until <= now) {
    return yield* mapleFailed("Muting a Maple monitor requires `until` to be a timestamp in the future.");
  }
  if (until - now > MAX_SILENCE_MS) {
    return yield* mapleFailed("Maple alert silences cannot last longer than 30 days.");
  }

  const maybeExisting = yield* fetchRule({ token, id, parts, reach });
  if (Option.isNone(maybeExisting)) return yield* monitorNotFound(id);
  const { monitor } = maybeExisting.value;

  const http = yield* MapleHttp;
  const answer = yield* http.send({
    apiKey: token.apiKey,
    method: "POST",
    path: ["alerts", "silences"],
    maybeBody: Option.some({
      reason: trimmedReason,
      matchers: { rule_ids: [monitor] },
      ends_at: new Date(until).toISOString(),
    }),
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
export function* unmute(asked: CallOf<"monitor", "unmute">): Effect.fn.Return<{ readonly status: "unmuted" }, MapleFailure, MapleHttp> {
  const { token, id, parts, reach } = asked;
  const maybeExisting = yield* fetchRule({ token, id, parts, reach });
  if (Option.isNone(maybeExisting)) return yield* monitorNotFound(id);
  const { monitor } = maybeExisting.value;

  const http = yield* MapleHttp;
  const maybeSilenceId = Option.fromUndefinedOr(asked.silenceId);
  if (Option.isSome(maybeSilenceId)) {
    const silenceId = maybeSilenceId.value;
    const answer = yield* http.send({
      apiKey: token.apiKey,
      method: "POST",
      path: ["alerts", "silences", silenceId, "end"],
      maybeBody: Option.none(),
    });
    if (!succeeded(answer)) {
      return yield* unexpected({ answer, doing: `ending Maple silence "${silenceId}"` });
    }
    return { status: "unmuted" };
  }

  const silencesAnswer = yield* http.read({
    apiKey: token.apiKey,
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
    if (!Option.exists(silence.matchers.rule_ids, (ids) => ids.includes(monitor))) continue;
    const endAnswer = yield* http.send({
      apiKey: token.apiKey,
      method: "POST",
      path: ["alerts", "silences", silence.id, "end"],
      maybeBody: Option.none(),
    });
    if (!succeeded(endAnswer)) {
      return yield* unexpected({ answer: endAnswer, doing: `ending Maple silence "${silence.id}"` });
    }
  }
  return { status: "unmuted" };
}
