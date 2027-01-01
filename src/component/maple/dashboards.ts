import { Array as Arr, Effect, Option, Predicate, Record as Rec, Result, Schema } from "effect";
import { reachIncludes, type SystemResolveResult } from "jive-abstract-connector";
import type {
  DashboardChanges,
  DashboardMetricType,
  DashboardPanelType,
  DashboardQueryResultShape,
  DashboardResource,
  DashboardSection,
  DashboardSpaceAggregation,
  DashboardSpec,
  DashboardTimeRange,
  DashboardVariable,
  DashboardWidget,
  DashboardWidgetQuery,
  LogSeverity,
  MetricAggregation,
} from "jive-resource-provider-observability";
import { PAGE_FIELDS, decoded, nextCursorOf, succeeded, unexpected } from "./answers";
import { partOf } from "./call";
import { mapleFailed, type MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";
import { namespaceTag, quoteWhereClauseValue, resolveNamespaceInReach, validateNamespaceTag } from "./monitors";
import { decodeMaplePublicId } from "./publicId";

const LIST_LIMIT = 100;
const MAX_LIST_PAGES = 20;
const MAX_ATTR_FILTERS = 10;
const WHERE_KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const AGGREGATIONS: ReadonlyArray<MetricAggregation> = ["avg", "sum", "min", "max", "count", "p95", "p99"];
const LOG_SEVERITIES: ReadonlyArray<LogSeverity> = ["debug", "info", "warn", "error", "fatal"];
const METRIC_TYPES: ReadonlyArray<DashboardMetricType> = ["sum", "gauge", "histogram", "exponential_histogram"];
const SPACE_AGGREGATIONS: ReadonlyArray<DashboardSpaceAggregation> = ["sum", "avg", "min", "max", "count"];
const RESULT_SHAPES: ReadonlyArray<DashboardQueryResultShape> = ["timeseries", "breakdown", "list"];
const BREAKDOWN_PANELS: ReadonlyArray<DashboardPanelType> = ["pie", "hbar", "heatmap"];
const CHART_ID_PANELS: ReadonlyArray<DashboardPanelType> = ["line", "bar", "area", "pie", "histogram", "heatmap", "hbar"];
const BODY_CONTAINS_CLAUSE = /^body\s+contains\s+([\s\S]+)$/i;
const SEVERITY_CLAUSE = /^severity\s*=\s*([\s\S]+)$/i;
const ATTRIBUTE_CLAUSE = /^attr\.([A-Za-z0-9_.-]+)\s*=\s*([\s\S]+)$/;
const FORBIDDEN_FILTER_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export interface ParsedWhereClause {
  readonly maybeSearch: Option.Option<string>;
  readonly maybeSeverity: Option.Option<LogSeverity>;
  readonly filter: Record<string, string>;
}

const encodeNullableDescription = Schema.encodeSync(Schema.Struct({ description: Schema.OptionFromNullOr(Schema.String) }));
const encodeNullableRefresh = Schema.encodeSync(Schema.Struct({ refreshIntervalSeconds: Schema.OptionFromNullOr(Schema.Number) }));
const encodeWireNullableDescription = Schema.encodeSync(Schema.Struct({ description: Schema.OptionFromNullOr(Schema.String) }));
const encodeWireNullableRefresh = Schema.encodeSync(Schema.Struct({ refresh_interval_seconds: Schema.OptionFromNullOr(Schema.Number) }));

const V2TimeRangeSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("relative"),
    value: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("absolute"),
    start_time: Schema.String,
    end_time: Schema.String,
  }),
]);

const V2SectionTabSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
});

const V2SectionSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  collapsed: Schema.OptionFromOptionalKey(Schema.Boolean),
  collapsible: Schema.OptionFromOptionalKey(Schema.Boolean),
  tabs: Schema.Array(V2SectionTabSchema),
});

const V2VariableSchema = Schema.Struct({
  type: Schema.String,
  name: Schema.String,
  label: Schema.OptionFromOptionalKey(Schema.String),
  include_all: Schema.OptionFromOptionalKey(Schema.Boolean),
  default_value: Schema.OptionFromOptionalKey(Schema.String),
  source: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  options: Schema.OptionFromOptionalKey(
    Schema.Array(
      Schema.Struct({
        value: Schema.String,
        label: Schema.OptionFromOptionalKey(Schema.String),
      }),
    ),
  ),
});

const V2WidgetLayoutSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  w: Schema.Number,
  h: Schema.Number,
});

const V2WidgetSchema = Schema.Struct({
  id: Schema.String,
  visualization: Schema.String,
  data_source: Schema.Record(Schema.String, Schema.Unknown),
  display: Schema.Record(Schema.String, Schema.Unknown),
  layout: V2WidgetLayoutSchema,
  section_id: Schema.OptionFromOptionalKey(Schema.String),
  tab_id: Schema.OptionFromOptionalKey(Schema.String),
});

const V2DashboardSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.OptionFromOptionalNullOr(Schema.String),
  tags: Schema.Array(Schema.String),
  time_range: V2TimeRangeSchema,
  refresh_interval_seconds: Schema.OptionFromOptionalNullOr(Schema.Number),
  sections: Schema.Array(V2SectionSchema),
  variables: Schema.Array(V2VariableSchema),
  widgets: Schema.Array(V2WidgetSchema),
  version: Schema.Number,
});
type V2Dashboard = typeof V2DashboardSchema.Type;

const V2DashboardJson = Schema.fromJsonString(V2DashboardSchema);
const V2DashboardListJson = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(V2DashboardSchema),
    ...PAGE_FIELDS,
  }),
);

function buildAttributeClauses(maybeFilter: Option.Option<Readonly<Record<string, string>>>): Result.Result<Array<string>, string> {
  const entries = Object.entries(Option.getOrElse(maybeFilter, () => ({})));
  if (entries.length > MAX_ATTR_FILTERS) {
    return Result.fail(`Maple dashboard widgets support at most ${MAX_ATTR_FILTERS} attribute filters.`);
  }
  const clauses: Array<string> = [];
  for (const [key, value] of entries) {
    if (!WHERE_KEY_PATTERN.test(key)) {
      return Result.fail(`Invalid dashboard filter attribute key "${key}".`);
    }
    const quoted = quoteWhereClauseValue(value);
    if (Result.isFailure(quoted)) return Result.fail(quoted.failure);
    clauses.push(`attr.${key} = ${quoted.success}`);
  }
  return Result.succeed(clauses);
}

function splitAndClauses(whereClause: string): Array<string> {
  const clauses: Array<string> = [];
  let quote: "none" | '"' | "'" = "none";
  let start = 0;
  let index = 0;

  while (index < whereClause.length) {
    const ch = whereClause.charAt(index);
    if (quote !== "none") {
      if (ch === "\\" && index + 1 < whereClause.length) {
        const next = whereClause.charAt(index + 1);
        if (next === quote || next === "\\") {
          index += 2;
          continue;
        }
      }
      if (ch === quote) {
        quote = "none";
      }
      index += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      index += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      let wsEnd = index + 1;
      while (wsEnd < whereClause.length && /\s/.test(whereClause.charAt(wsEnd))) {
        wsEnd += 1;
      }
      const afterAnd = wsEnd + 3;
      const isAndWord = afterAnd < whereClause.length && whereClause.slice(wsEnd, afterAnd).toUpperCase() === "AND";
      if (isAndWord && /\s/.test(whereClause.charAt(afterAnd))) {
        const part = whereClause.slice(start, index).trim();
        if (part !== "") clauses.push(part);
        let nextStart = afterAnd + 1;
        while (nextStart < whereClause.length && /\s/.test(whereClause.charAt(nextStart))) {
          nextStart += 1;
        }
        start = nextStart;
        index = nextStart;
        continue;
      }
      index = wsEnd;
      continue;
    }

    index += 1;
  }

  const tail = whereClause.slice(start).trim();
  if (tail !== "") clauses.push(tail);
  return clauses;
}

function parseClauseValue(raw: string): Option.Option<string> {
  const trimmed = raw.trim();
  if (trimmed === "") return Option.none();
  const first = trimmed.charAt(0);
  if (first === '"' || first === "'") {
    let result = "";
    for (let index = 1; index < trimmed.length; index += 1) {
      const ch = trimmed.charAt(index);
      if (ch === "\\" && index + 1 < trimmed.length) {
        const next = trimmed.charAt(index + 1);
        if (next === first || next === "\\") {
          result += next;
          index += 1;
          continue;
        }
      }
      if (ch === first) {
        return index === trimmed.length - 1 ? Option.some(result) : Option.none();
      }
      result += ch;
    }
    return Option.none();
  }
  return /^[^\s"']+$/.test(trimmed) ? Option.some(trimmed) : Option.none();
}

const captureGroup = (pattern: RegExp, clause: string, groupIndex: number): Option.Option<string> =>
  Option.flatMap(Option.fromNullOr(pattern.exec(clause)), (match) => Option.flatMap(Arr.get(match, groupIndex), Option.fromUndefinedOr));

const parseLogSeverity = (value: string): Option.Option<LogSeverity> => {
  const normalized = value.trim().toLowerCase();
  return Arr.findFirst(LOG_SEVERITIES, (severity) => severity === normalized);
};

/**
 * Quote-aware inverse of `quoteWhereClauseValue` and `buildAttributeClauses` for Maple dashboard `where_clause` strings.
 * Strips namespace clauses (`service.name`, `resource.service.namespace`) and ignores unrecognized or malformed fragments.
 */
export function parseWhereClause(whereClause: string): ParsedWhereClause {
  let maybeSearch = Option.none<string>();
  let maybeSeverity = Option.none<LogSeverity>();
  const filter: Record<string, string> = {};

  for (const clause of splitAndClauses(whereClause)) {
    const maybeBodyValue = Option.flatMap(captureGroup(BODY_CONTAINS_CLAUSE, clause, 1), parseClauseValue);
    if (Option.isSome(maybeBodyValue)) {
      maybeSearch = maybeBodyValue;
      continue;
    }

    const maybeSeverityValue = Option.flatMap(Option.flatMap(captureGroup(SEVERITY_CLAUSE, clause, 1), parseClauseValue), parseLogSeverity);
    if (Option.isSome(maybeSeverityValue)) {
      maybeSeverity = maybeSeverityValue;
      continue;
    }

    const maybeAttrMatch = Option.fromNullOr(ATTRIBUTE_CLAUSE.exec(clause));
    if (Option.isSome(maybeAttrMatch)) {
      const maybeKey = Option.flatMap(Arr.get(maybeAttrMatch.value, 1), Option.fromUndefinedOr);
      const maybeValue = Option.flatMap(Option.flatMap(Arr.get(maybeAttrMatch.value, 2), Option.fromUndefinedOr), parseClauseValue);
      if (Option.isSome(maybeKey) && Option.isSome(maybeValue) && !FORBIDDEN_FILTER_KEYS.has(maybeKey.value)) {
        filter[maybeKey.value] = maybeValue.value;
      }
    }
  }

  return { maybeSearch, maybeSeverity, filter };
}

/** Converts a provider `DashboardTimeRange` to Maple's v2 `time_range` wire shape. */
export function encodeTimeRange(range: DashboardTimeRange): Record<string, unknown> {
  if (range.type === "relative") {
    return { type: "relative", value: range.value };
  }
  return {
    type: "absolute",
    start_time: new Date(range.startTime).toISOString(),
    end_time: new Date(range.endTime).toISOString(),
  };
}

function decodeTimeRange(range: typeof V2TimeRangeSchema.Type): DashboardTimeRange {
  if (range.type === "relative") {
    return { type: "relative", value: range.value };
  }
  const startTime = Date.parse(range.start_time);
  const endTime = Date.parse(range.end_time);
  return {
    type: "absolute",
    startTime: Number.isFinite(startTime) ? startTime : 0,
    endTime: Number.isFinite(endTime) ? endTime : 0,
  };
}

/** Maps a provider `DashboardPanelType` to Maple's PromQL/raw-SQL `display_type` wire value, matching `@maple/widgets`. */
export function promqlDisplayTypeFor(panelType: DashboardPanelType): Option.Option<string> {
  switch (panelType) {
    case "line":
    case "bar":
    case "area":
    case "hbar":
    case "pie":
    case "table":
    case "histogram":
    case "heatmap":
    case "stat":
      return Option.some(panelType);
    case "gauge":
      return Option.some("stat");
    case "list":
    case "markdown":
      return Option.none();
  }
}

/** Maps a provider `DashboardPanelType` to Maple's persisted `visualization` and optional `chart_id`. */
export function panelTypeToMaple(panelType: DashboardPanelType): { readonly visualization: string; readonly maybeChartId: Option.Option<string> } {
  const visualization = panelType === "line" || panelType === "bar" || panelType === "area" ? "chart" : panelType;
  const maybeChartId = CHART_ID_PANELS.includes(panelType) ? Option.some(`query-builder-${panelType}`) : Option.none();
  return { visualization, maybeChartId };
}

function mapleToPanelType(visualization: string, maybeChartId: Option.Option<string>): DashboardPanelType {
  if (visualization === "chart") {
    if (Option.exists(maybeChartId, (id) => id.endsWith("-bar"))) return "bar";
    if (Option.exists(maybeChartId, (id) => id.endsWith("-area"))) return "area";
    return "line";
  }
  const direct: ReadonlyArray<DashboardPanelType> = ["hbar", "stat", "gauge", "table", "list", "pie", "histogram", "heatmap", "markdown"];
  return Option.getOrElse(
    Arr.findFirst(direct, (candidate) => candidate === visualization),
    () => "line",
  );
}

/** Encodes a provider `DashboardWidget` into Maple's `/v2/dashboards` v3 wire widget format. */
export function encodeDashboardWidget(namespace: string, widget: DashboardWidget): Result.Result<Record<string, unknown>, string> {
  const quotedNs = quoteWhereClauseValue(namespace);
  if (Result.isFailure(quotedNs)) return Result.fail(quotedNs.failure);

  const { visualization, maybeChartId } = panelTypeToMaple(widget.panelType);
  const baseDisplay: Record<string, unknown> = {
    title: widget.title,
    ...Option.match(Option.fromUndefinedOr(widget.description), { onNone: () => ({}), onSome: (description) => ({ description }) }),
    ...Option.match(maybeChartId, { onNone: () => ({}), onSome: (chart_id) => ({ chart_id }) }),
    ...Option.match(Option.fromUndefinedOr(widget.unit), { onNone: () => ({}), onSome: (unit) => ({ unit }) }),
    ...Option.match(Option.fromUndefinedOr(widget.stacked), { onNone: () => ({}), onSome: (stacked) => ({ stacked }) }),
  };

  let dataSource: Record<string, unknown>;
  let display = baseDisplay;

  if (widget.query.kind === "metric") {
    const attrClauses = buildAttributeClauses(Option.fromUndefinedOr(widget.query.filter));
    if (Result.isFailure(attrClauses)) return Result.fail(attrClauses.failure);
    const whereClause = [`service.name = ${quotedNs.success}`, ...attrClauses.success].join(" AND ");
    const resultShape = Option.getOrElse(Option.fromUndefinedOr(widget.query.resultShape), () =>
      BREAKDOWN_PANELS.includes(widget.panelType) ? "breakdown" : "timeseries",
    );
    const maybeGroupBy = Option.filter(Option.fromUndefinedOr(widget.query.groupBy), (keys) => keys.length > 0);
    const queryDraft: Record<string, unknown> = {
      id: "q",
      name: "A",
      data_source: "metrics",
      metric_name: widget.query.metric,
      aggregation: widget.query.aggregation,
      where_clause: whereClause,
      ...Option.match(Option.fromUndefinedOr(widget.query.metricType), { onNone: () => ({}), onSome: (metric_type) => ({ metric_type }) }),
      ...Option.match(Option.fromUndefinedOr(widget.query.spaceAggregation), {
        onNone: () => ({}),
        onSome: (space_aggregation) => ({ space_aggregation }),
      }),
      ...Option.match(maybeGroupBy, { onNone: () => ({}), onSome: (group_by) => ({ group_by }) }),
      ...Option.match(Option.fromUndefinedOr(widget.query.legend), { onNone: () => ({}), onSome: (legend) => ({ legend }) }),
    };
    dataSource = { kind: "query", result_shape: resultShape, queries: [queryDraft] };
  } else if (widget.query.kind === "log") {
    const attrClauses = buildAttributeClauses(Option.fromUndefinedOr(widget.query.filter));
    if (Result.isFailure(attrClauses)) return Result.fail(attrClauses.failure);
    const clauses: Array<string> = [`resource.service.namespace = ${quotedNs.success}`];
    if (widget.query.search.trim() !== "") {
      const quotedSearch = quoteWhereClauseValue(widget.query.search.trim());
      if (Result.isFailure(quotedSearch)) return Result.fail(quotedSearch.failure);
      clauses.push(`body contains ${quotedSearch.success}`);
    }
    const maybeSeverity = Option.fromUndefinedOr(widget.query.severity);
    if (Option.isSome(maybeSeverity)) {
      clauses.push(`severity = "${maybeSeverity.value.toUpperCase()}"`);
    }
    clauses.push(...attrClauses.success);
    const resultShape = Option.getOrElse(Option.fromUndefinedOr(widget.query.resultShape), () => "timeseries");
    const maybeGroupBy = Option.filter(Option.fromUndefinedOr(widget.query.groupBy), (keys) => keys.length > 0);
    dataSource = {
      kind: "query",
      result_shape: resultShape,
      queries: [
        {
          id: "q",
          name: "A",
          data_source: "logs",
          aggregation: "count",
          where_clause: clauses.join(" AND "),
          ...Option.match(maybeGroupBy, { onNone: () => ({}), onSome: (group_by) => ({ group_by }) }),
        },
      ],
    };
  } else if (widget.query.kind === "promql") {
    if (widget.query.query.trim() === "") {
      return Result.fail(`PromQL widget "${widget.id}" requires a non-empty query.`);
    }
    const maybeExplicitDisplayType = Option.filter(
      Option.map(Option.fromUndefinedOr(widget.query.displayType), (value) => value.trim()),
      (value) => value !== "",
    );
    const maybeDisplayType = Option.orElse(maybeExplicitDisplayType, () => promqlDisplayTypeFor(widget.panelType));
    const isScalar =
      widget.panelType === "stat" || widget.panelType === "gauge" || Option.exists(maybeDisplayType, (type) => type === "stat" || type === "gauge");
    dataSource = {
      kind: "promql",
      query: widget.query.query,
      ...Option.match(Option.fromUndefinedOr(widget.query.legendFormat), { onNone: () => ({}), onSome: (legend_format) => ({ legend_format }) }),
      ...Option.match(Option.fromUndefinedOr(widget.query.minStepSeconds), { onNone: () => ({}), onSome: (min_step_seconds) => ({ min_step_seconds }) }),
      ...Option.match(maybeDisplayType, { onNone: () => ({}), onSome: (display_type) => ({ display_type }) }),
      ...(isScalar ? { transform: { reduce_to_value: { field: "value", aggregate: "first" } } } : {}),
    };
  } else if (widget.query.kind === "raw") {
    if (widget.query.expression.trim() === "") {
      return Result.fail(`Raw SQL widget "${widget.id}" requires a non-empty expression.`);
    }
    dataSource = {
      kind: "raw_sql",
      sql: widget.query.expression,
      ...Option.match(Option.fromUndefinedOr(widget.query.displayType), { onNone: () => ({}), onSome: (display_type) => ({ display_type }) }),
    };
  } else {
    dataSource = { kind: "static" };
    display = { ...baseDisplay, markdown: { content: widget.query.markdown } };
  }

  return Result.succeed({
    id: widget.id,
    visualization,
    data_source: dataSource,
    display,
    layout: {
      x: widget.layout.x,
      y: widget.layout.y,
      w: widget.layout.w,
      h: widget.layout.h,
    },
    ...Option.match(Option.fromUndefinedOr(widget.sectionId), { onNone: () => ({}), onSome: (section_id) => ({ section_id }) }),
    ...Option.match(Option.fromUndefinedOr(widget.tabId), { onNone: () => ({}), onSome: (tab_id) => ({ tab_id }) }),
  });
}

/** Encodes a provider `DashboardVariable` into Maple's `/v2/dashboards` wire variable format. */
export function encodeDashboardVariable(variable: DashboardVariable): Record<string, unknown> {
  const base = {
    name: variable.name,
    ...Option.match(Option.fromUndefinedOr(variable.label), { onNone: () => ({}), onSome: (label) => ({ label }) }),
    ...Option.match(Option.fromUndefinedOr(variable.includeAll), { onNone: () => ({}), onSome: (include_all) => ({ include_all }) }),
    ...Option.match(Option.fromUndefinedOr(variable.defaultValue), { onNone: () => ({}), onSome: (default_value) => ({ default_value }) }),
  };
  if (variable.type === "metric") {
    return {
      ...base,
      type: "query",
      source: {
        kind: "metric",
        metric_type: variable.metricType,
        metric_names: variable.metricNames,
        scope: "metric",
        attribute_key: variable.attributeKey,
      },
    };
  }
  if (variable.type === "promql") {
    return {
      ...base,
      type: "query",
      source: {
        kind: "promql",
        label: variable.labelName,
        ...Option.match(Option.fromUndefinedOr(variable.match), { onNone: () => ({}), onSome: (match) => ({ match }) }),
      },
    };
  }
  return {
    ...base,
    type: "custom",
    options: variable.options.map((opt) => ({
      value: opt.value,
      ...Option.match(Option.fromUndefinedOr(opt.label), { onNone: () => ({}), onSome: (label) => ({ label }) }),
    })),
  };
}

function encodeSection(section: DashboardSection): Record<string, unknown> {
  return {
    id: section.id,
    title: section.title,
    ...Option.match(Option.fromUndefinedOr(section.collapsed), { onNone: () => ({}), onSome: (collapsed) => ({ collapsed }) }),
    ...Option.match(Option.fromUndefinedOr(section.collapsible), { onNone: () => ({}), onSome: (collapsible) => ({ collapsible }) }),
    tabs: section.tabs.map((tab) => ({ id: tab.id, title: tab.title })),
  };
}

const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeUnknownRecord = Schema.decodeUnknownOption(UnknownRecordSchema);
const decodeUnknownArray = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

const textField = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<string> => Option.filter(Rec.get(record, key), Predicate.isString);
const numberField = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<number> => Option.filter(Rec.get(record, key), Predicate.isNumber);
const boolField = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<boolean> => Option.filter(Rec.get(record, key), Predicate.isBoolean);
const stringArrayField = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<Array<string>> =>
  Option.flatMap(Rec.get(record, key), (value) => (Array.isArray(value) && value.every(Predicate.isString) ? Option.some([...value]) : Option.none()));
const recordField = (record: Readonly<Record<string, unknown>>, key: string): Option.Option<Readonly<Record<string, unknown>>> =>
  Option.flatMap(Rec.get(record, key), decodeUnknownRecord);

function decodeWidgetQuery(widget: typeof V2WidgetSchema.Type): DashboardWidgetQuery {
  const ds = widget.data_source;
  const kind = Option.getOrElse(textField(ds, "kind"), () => "");
  if (kind === "promql") {
    return {
      kind: "promql",
      query: Option.getOrElse(textField(ds, "query"), () => ""),
      ...Option.match(textField(ds, "legend_format"), { onNone: () => ({}), onSome: (legendFormat) => ({ legendFormat }) }),
      ...Option.match(numberField(ds, "min_step_seconds"), { onNone: () => ({}), onSome: (minStepSeconds) => ({ minStepSeconds }) }),
      ...Option.match(textField(ds, "display_type"), { onNone: () => ({}), onSome: (displayType) => ({ displayType }) }),
    };
  }
  if (kind === "raw_sql") {
    return {
      kind: "raw",
      expression: Option.getOrElse(textField(ds, "sql"), () => ""),
      ...Option.match(textField(ds, "display_type"), { onNone: () => ({}), onSome: (displayType) => ({ displayType }) }),
    };
  }
  if (kind === "static") {
    const markdown = Option.getOrElse(
      Option.flatMap(recordField(widget.display, "markdown"), (md) => textField(md, "content")),
      () => "",
    );
    return { kind: "static", markdown };
  }
  if (kind === "query") {
    const maybeQueries = Option.flatMap(Rec.get(ds, "queries"), decodeUnknownArray);
    const maybeFirst = Option.flatMap(maybeQueries, (queries) => Option.flatMap(Arr.head(queries), decodeUnknownRecord));
    const maybeResultShape = Option.flatMap(textField(ds, "result_shape"), (text) => Arr.findFirst(RESULT_SHAPES, (shape) => shape === text));
    if (Option.isSome(maybeFirst)) {
      const draft = maybeFirst.value;
      const source = Option.getOrElse(textField(draft, "data_source"), () => "");
      const maybeGroupBy = stringArrayField(draft, "group_by");
      const parsedWhere = parseWhereClause(Option.getOrElse(textField(draft, "where_clause"), () => ""));
      const filterField = Object.keys(parsedWhere.filter).length > 0 ? { filter: parsedWhere.filter } : {};
      if (source === "metrics") {
        const aggregation = Option.getOrElse(
          Option.flatMap(textField(draft, "aggregation"), (text) => Arr.findFirst(AGGREGATIONS, (agg) => agg === text)),
          () => "avg" as const,
        );
        const maybeMetricType = Option.flatMap(textField(draft, "metric_type"), (text) => Arr.findFirst(METRIC_TYPES, (mt) => mt === text));
        const maybeSpaceAggregation = Option.flatMap(textField(draft, "space_aggregation"), (text) => Arr.findFirst(SPACE_AGGREGATIONS, (sa) => sa === text));
        return {
          kind: "metric",
          metric: Option.getOrElse(textField(draft, "metric_name"), () => ""),
          aggregation,
          ...Option.match(maybeMetricType, { onNone: () => ({}), onSome: (metricType) => ({ metricType }) }),
          ...Option.match(maybeSpaceAggregation, { onNone: () => ({}), onSome: (spaceAggregation) => ({ spaceAggregation }) }),
          ...filterField,
          ...Option.match(maybeGroupBy, { onNone: () => ({}), onSome: (groupBy) => ({ groupBy }) }),
          ...Option.match(textField(draft, "legend"), { onNone: () => ({}), onSome: (legend) => ({ legend }) }),
          ...Option.match(maybeResultShape, { onNone: () => ({}), onSome: (resultShape) => ({ resultShape }) }),
        };
      }
      if (source === "logs") {
        return {
          kind: "log",
          search: Option.getOrElse(parsedWhere.maybeSearch, () => ""),
          ...Option.match(parsedWhere.maybeSeverity, { onNone: () => ({}), onSome: (severity) => ({ severity }) }),
          ...filterField,
          ...Option.match(maybeGroupBy, { onNone: () => ({}), onSome: (groupBy) => ({ groupBy }) }),
          ...Option.match(maybeResultShape, { onNone: () => ({}), onSome: (resultShape) => ({ resultShape }) }),
        };
      }
    }
  }
  return { kind: "raw", expression: kind };
}

function decodeVariable(raw: typeof V2VariableSchema.Type): Option.Option<DashboardVariable> {
  const base = {
    name: raw.name,
    ...Option.match(raw.label, { onNone: () => ({}), onSome: (label) => ({ label }) }),
    ...Option.match(raw.include_all, { onNone: () => ({}), onSome: (includeAll) => ({ includeAll }) }),
    ...Option.match(raw.default_value, { onNone: () => ({}), onSome: (defaultValue) => ({ defaultValue }) }),
  };
  if (raw.type === "custom") {
    const options = Option.getOrElse(raw.options, () => []).map((opt) => ({
      value: opt.value,
      ...Option.match(opt.label, { onNone: () => ({}), onSome: (label) => ({ label }) }),
    }));
    return Option.some({ ...base, type: "custom", options });
  }
  if (raw.type === "query" && Option.isSome(raw.source)) {
    const src = raw.source.value;
    const kind = Option.getOrElse(textField(src, "kind"), () => "");
    if (kind === "metric") {
      const maybeMetricType = Option.flatMap(textField(src, "metric_type"), (text) => Arr.findFirst(METRIC_TYPES, (mt) => mt === text));
      const maybeMetricNames = stringArrayField(src, "metric_names");
      const maybeAttrKey = textField(src, "attribute_key");
      if (Option.isSome(maybeMetricType) && Option.isSome(maybeMetricNames) && Option.isSome(maybeAttrKey)) {
        return Option.some({
          ...base,
          type: "metric",
          metricType: maybeMetricType.value,
          metricNames: maybeMetricNames.value,
          attributeKey: maybeAttrKey.value,
        });
      }
    }
    if (kind === "promql") {
      const maybeLabel = textField(src, "label");
      if (Option.isSome(maybeLabel)) {
        return Option.some({
          ...base,
          type: "promql",
          labelName: maybeLabel.value,
          ...Option.match(textField(src, "match"), { onNone: () => ({}), onSome: (match) => ({ match }) }),
        });
      }
    }
  }
  return Option.none();
}

function toDashboardResource({
  namespace,
  dashboard,
  appUrl,
}: {
  readonly namespace: string;
  readonly dashboard: V2Dashboard;
  readonly appUrl: string;
}): DashboardResource {
  const sections: Array<DashboardSection> = dashboard.sections.map((section) => ({
    id: section.id,
    title: section.title,
    ...Option.match(section.collapsed, { onNone: () => ({}), onSome: (collapsed) => ({ collapsed }) }),
    ...Option.match(section.collapsible, { onNone: () => ({}), onSome: (collapsible) => ({ collapsible }) }),
    tabs: section.tabs.map((tab) => ({ id: tab.id, title: tab.title })),
  }));
  const variables: Array<DashboardVariable> = Arr.getSomes(dashboard.variables.map(decodeVariable));
  const widgets: Array<DashboardWidget> = dashboard.widgets.map((widget) => ({
    id: widget.id,
    title: Option.getOrElse(textField(widget.display, "title"), () => widget.id),
    ...Option.match(textField(widget.display, "description"), { onNone: () => ({}), onSome: (description) => ({ description }) }),
    panelType: mapleToPanelType(widget.visualization, textField(widget.display, "chart_id")),
    ...Option.match(textField(widget.display, "unit"), { onNone: () => ({}), onSome: (unit) => ({ unit }) }),
    ...Option.match(boolField(widget.display, "stacked"), { onNone: () => ({}), onSome: (stacked) => ({ stacked }) }),
    ...Option.match(widget.section_id, { onNone: () => ({}), onSome: (sectionId) => ({ sectionId }) }),
    ...Option.match(widget.tab_id, { onNone: () => ({}), onSome: (tabId) => ({ tabId }) }),
    layout: {
      x: widget.layout.x,
      y: widget.layout.y,
      w: widget.layout.w,
      h: widget.layout.h,
    },
    query: decodeWidgetQuery(widget),
  }));

  return {
    id: `${namespace}/${dashboard.id}`,
    immutableId: dashboard.id,
    namespace,
    name: dashboard.name,
    ...encodeNullableDescription({ description: dashboard.description }),
    tags: [...dashboard.tags],
    timeRange: decodeTimeRange(dashboard.time_range),
    ...encodeNullableRefresh({ refreshIntervalSeconds: dashboard.refresh_interval_seconds }),
    sections,
    variables,
    widgets,
    version: dashboard.version,
    url: `${appUrl}/dashboards/${decodeMaplePublicId("dash", dashboard.id)}`,
  };
}

function mergeNamespaceTags(namespace: string, maybeExtra: Option.Option<ReadonlyArray<string>>): Result.Result<Array<string>, string> {
  const nsTag = validateNamespaceTag(namespace);
  if (Result.isFailure(nsTag)) return Result.fail(nsTag.failure);
  const extras = Option.getOrElse(maybeExtra, () => []);
  return Result.succeed(Arr.dedupe([nsTag.success, ...extras.filter((tag) => tag.trim() !== "")]));
}

function encodeWidgets(namespace: string, widgets: ReadonlyArray<DashboardWidget>): Result.Result<Array<Record<string, unknown>>, string> {
  const encoded: Array<Record<string, unknown>> = [];
  for (const widget of widgets) {
    const built = encodeDashboardWidget(namespace, widget);
    if (Result.isFailure(built)) return Result.fail(built.failure);
    encoded.push(built.success);
  }
  return Result.succeed(encoded);
}

interface ScopedDashboardTarget {
  readonly kind: "scoped";
  readonly namespace: string;
  readonly dashboard: string;
}

interface OpaqueDashboardTarget {
  readonly kind: "opaque";
  readonly dashboard: string;
}

type DashboardTarget = ScopedDashboardTarget | OpaqueDashboardTarget;

function parseDashboardTarget({
  id,
  parts,
}: {
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.Effect<DashboardTarget, MapleFailure> {
  const maybeNamespace = Rec.get(parts, "namespace");
  const maybeDashboard = Rec.get(parts, "dashboard");
  if (Option.isSome(maybeNamespace) && Option.isSome(maybeDashboard)) {
    return Effect.succeed({ kind: "scoped", namespace: maybeNamespace.value, dashboard: maybeDashboard.value });
  }
  if (Option.isNone(maybeNamespace) && Option.isNone(maybeDashboard) && id.trim() !== "" && !id.includes("/")) {
    return Effect.succeed({ kind: "opaque", dashboard: id });
  }
  return Effect.fail(mapleFailed("The id names no dashboard."));
}

function* fetchDashboard({
  token,
  id,
  parts,
  reach,
}: {
  readonly token: MapleToken;
  readonly id: string;
  readonly parts: Readonly<Record<string, string>>;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<Option.Option<{ readonly namespace: string; readonly dashboard: string; readonly found: V2Dashboard }>, MapleFailure, MapleHttp> {
  const target = yield* parseDashboardTarget({ id, parts });
  const http = yield* MapleHttp;
  const answer = yield* http.read({ apiKey: token.apiKey, path: ["dashboards", target.dashboard], query: {} });
  if (answer.status === 404) return Option.none();
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `reading Maple dashboard "${target.dashboard}"` });
  const parsed = yield* decoded({ schema: V2DashboardJson, answer, doing: `reading Maple dashboard "${target.dashboard}"` });
  if (target.kind === "scoped") {
    if (!parsed.tags.includes(namespaceTag(target.namespace))) return Option.none();
    if (!reachIncludes(reach, target.namespace)) {
      return yield* mapleFailed(`the connection doesn't reach "${target.namespace}"`);
    }
    return Option.some({ namespace: target.namespace, dashboard: target.dashboard, found: parsed });
  }
  const namespace = yield* resolveNamespaceInReach({ tags: parsed.tags, reach, kind: "dashboard", targetId: target.dashboard });
  return Option.some({ namespace, dashboard: parsed.id, found: parsed });
}

/** Resolves `<namespace>/<name-or-id>` to Maple's bare globally unique dashboard ID (no `/`). */
export function* resolve({
  token,
  parts,
}: {
  readonly token: MapleToken;
  readonly name: string;
  readonly parts: Readonly<Record<string, string>>;
}): Effect.fn.Return<SystemResolveResult, MapleFailure, MapleHttp> {
  const namespace = yield* partOf(parts, "namespace");
  const target = yield* partOf(parts, "dashboard");
  const tag = namespaceTag(namespace);
  const http = yield* MapleHttp;

  const direct = yield* http.read({ apiKey: token.apiKey, path: ["dashboards", target], query: {} });
  if (succeeded(direct)) {
    const dashboard = yield* decoded({ schema: V2DashboardJson, answer: direct, doing: `resolving Maple dashboard "${target}"` });
    if (dashboard.tags.includes(tag)) return { status: "resolved", immutableId: dashboard.id };
  } else if (direct.status !== 404 && direct.status !== 400) {
    return yield* unexpected({ answer: direct, doing: `resolving Maple dashboard "${target}"` });
  }

  let maybeCursor = Option.none<string>();
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query = {
      limit: String(LIST_LIMIT),
      ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    };
    const answer = yield* http.read({ apiKey: token.apiKey, path: ["dashboards"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: `resolving Maple dashboard "${target}"` });
    const body = yield* decoded({ schema: V2DashboardListJson, answer, doing: `resolving Maple dashboard "${target}"` });
    const maybeMatch = Arr.findFirst(body.data, (dashboard) => dashboard.tags.includes(tag) && (dashboard.id === target || dashboard.name === target));
    if (Option.isSome(maybeMatch)) {
      return { status: "resolved", immutableId: maybeMatch.value.id };
    }
    maybeCursor = nextCursorOf(body);
    if (Option.isNone(maybeCursor)) break;
  }
  return { status: "not_found" };
}

/** Creates a Maple dashboard scoped to `spec.namespace`. */
export function* create({
  token,
  spec,
}: {
  readonly token: MapleToken;
  readonly spec: DashboardSpec;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: DashboardResource } | { readonly status: "refused"; readonly reason: string },
  MapleFailure,
  MapleHttp
> {
  if (spec.name.trim() === "") {
    return { status: "refused", reason: "Maple dashboard name must be non-empty." };
  }
  const tags = mergeNamespaceTags(spec.namespace, Option.fromUndefinedOr(spec.tags));
  if (Result.isFailure(tags)) return { status: "refused", reason: tags.failure };
  const widgets = encodeWidgets(spec.namespace, spec.widgets);
  if (Result.isFailure(widgets)) return { status: "refused", reason: widgets.failure };

  const body: Record<string, unknown> = {
    name: spec.name,
    tags: tags.success,
    widgets: widgets.success,
    ...Option.match(Option.fromUndefinedOr(spec.description), { onNone: () => ({}), onSome: (description) => ({ description }) }),
    ...Option.match(Option.fromUndefinedOr(spec.timeRange), { onNone: () => ({}), onSome: (range) => ({ time_range: encodeTimeRange(range) }) }),
    ...Option.match(Option.fromUndefinedOr(spec.refreshIntervalSeconds), {
      onNone: () => ({}),
      onSome: (refresh_interval_seconds) => ({ refresh_interval_seconds }),
    }),
    ...Option.match(Option.fromUndefinedOr(spec.sections), { onNone: () => ({}), onSome: (sections) => ({ sections: sections.map(encodeSection) }) }),
    ...Option.match(Option.fromUndefinedOr(spec.variables), {
      onNone: () => ({}),
      onSome: (variables) => ({ variables: variables.map(encodeDashboardVariable) }),
    }),
  };

  const http = yield* MapleHttp;
  const answer = yield* http.send({ apiKey: token.apiKey, method: "POST", path: ["dashboards"], maybeBody: Option.some(body) });
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `creating Maple dashboard "${spec.name}"` });
  const created = yield* decoded({ schema: V2DashboardJson, answer, doing: `creating Maple dashboard "${spec.name}"` });
  return {
    status: "ready",
    resource: toDashboardResource({ namespace: spec.namespace, dashboard: created, appUrl: http.addresses.app }),
  };
}

/** Reads a single Maple dashboard by `<namespace>/<id>` or bare `dashboard.id` if it exists and satisfies connection reach. */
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
}): Effect.fn.Return<{ readonly status: "found"; readonly resource: DashboardResource } | { readonly status: "missing" }, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const maybeFound = yield* fetchDashboard({ token, id, parts, reach });
  if (Option.isNone(maybeFound)) return { status: "missing" };
  return {
    status: "found",
    resource: toDashboardResource({ namespace: maybeFound.value.namespace, dashboard: maybeFound.value.found, appUrl: http.addresses.app }),
  };
}

/** Lists all Maple dashboards tagged with `ns:<namespace>`. */
export function* list({
  token,
  parent: { namespace },
}: {
  readonly token: MapleToken;
  readonly parent: { readonly namespace: string };
}): Effect.fn.Return<Array<DashboardResource>, MapleFailure, MapleHttp> {
  const http = yield* MapleHttp;
  const tag = namespaceTag(namespace);
  const results: Array<DashboardResource> = [];
  let maybeCursor = Option.none<string>();
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query = {
      limit: String(LIST_LIMIT),
      ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    };
    const answer = yield* http.read({ apiKey: token.apiKey, path: ["dashboards"], query });
    if (!succeeded(answer)) return yield* unexpected({ answer, doing: "listing Maple dashboards" });
    const body = yield* decoded({ schema: V2DashboardListJson, answer, doing: "listing Maple dashboards" });
    for (const dashboard of body.data) {
      if (dashboard.tags.includes(tag)) {
        results.push(toDashboardResource({ namespace, dashboard, appUrl: http.addresses.app }));
      }
    }
    maybeCursor = nextCursorOf(body);
    if (Option.isNone(maybeCursor)) break;
  }
  return results;
}

/** Updates an existing Maple dashboard by `<namespace>/<id>` or bare `dashboard.id`, keeping its namespace tag and supporting optimistic concurrency. */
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
  readonly changes: DashboardChanges;
}): Effect.fn.Return<
  { readonly status: "ready"; readonly resource: DashboardResource } | { readonly status: "missing" } | { readonly status: "refused"; readonly reason: string },
  MapleFailure,
  MapleHttp
> {
  const maybeExisting = yield* fetchDashboard({ token, id, parts, reach });
  if (Option.isNone(maybeExisting)) return { status: "missing" };
  const { namespace, dashboard } = maybeExisting.value;

  if (Option.exists(Option.fromUndefinedOr(changes.name), (name) => name.trim() === "")) {
    return { status: "refused", reason: "Maple dashboard name must be non-empty." };
  }
  const maybeTags = Result.transposeMapOption(Option.fromUndefinedOr(changes.tags), (extra) => mergeNamespaceTags(namespace, Option.some(extra)));
  if (Result.isFailure(maybeTags)) return { status: "refused", reason: maybeTags.failure };
  const maybeWidgets = Result.transposeMapOption(Option.fromUndefinedOr(changes.widgets), (widgets) => encodeWidgets(namespace, widgets));
  if (Result.isFailure(maybeWidgets)) return { status: "refused", reason: maybeWidgets.failure };

  const patch: Record<string, unknown> = {
    ...Option.match(Option.fromUndefinedOr(changes.name), { onNone: () => ({}), onSome: (name) => ({ name }) }),
    ...Option.match(Option.fromUndefinedOr(changes.description), {
      onNone: () => ({}),
      onSome: (description) => encodeWireNullableDescription({ description: Option.fromNullOr(description) }),
    }),
    ...Option.match(maybeTags.success, { onNone: () => ({}), onSome: (tags) => ({ tags }) }),
    ...Option.match(Option.fromUndefinedOr(changes.timeRange), { onNone: () => ({}), onSome: (range) => ({ time_range: encodeTimeRange(range) }) }),
    ...Option.match(Option.fromUndefinedOr(changes.refreshIntervalSeconds), {
      onNone: () => ({}),
      onSome: (seconds) => encodeWireNullableRefresh({ refresh_interval_seconds: Option.fromNullOr(seconds) }),
    }),
    ...Option.match(Option.fromUndefinedOr(changes.sections), { onNone: () => ({}), onSome: (sections) => ({ sections: sections.map(encodeSection) }) }),
    ...Option.match(Option.fromUndefinedOr(changes.variables), {
      onNone: () => ({}),
      onSome: (variables) => ({ variables: variables.map(encodeDashboardVariable) }),
    }),
    ...Option.match(maybeWidgets.success, { onNone: () => ({}), onSome: (widgets) => ({ widgets }) }),
    ...Option.match(Option.fromUndefinedOr(changes.expectedVersion), { onNone: () => ({}), onSome: (expected_version) => ({ expected_version }) }),
  };

  const http = yield* MapleHttp;
  const answer = yield* http.send({
    apiKey: token.apiKey,
    method: "PATCH",
    path: ["dashboards", dashboard],
    maybeBody: Option.some(patch),
  });
  if (answer.status === 404) return { status: "missing" };
  if (answer.status === 409) {
    return { status: "refused", reason: "The Maple dashboard version changed concurrently; reload and retry." };
  }
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `updating Maple dashboard "${dashboard}"` });
  const updated = yield* decoded({ schema: V2DashboardJson, answer, doing: `updating Maple dashboard "${dashboard}"` });
  return {
    status: "ready",
    resource: toDashboardResource({ namespace, dashboard: updated, appUrl: http.addresses.app }),
  };
}

/** Deletes a Maple dashboard by `<namespace>/<id>` or bare `dashboard.id`, returning `missing` when not found. */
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
  const maybeExisting = yield* fetchDashboard({ token, id, parts, reach });
  if (Option.isNone(maybeExisting)) return { status: "missing" };
  const { dashboard } = maybeExisting.value;

  const http = yield* MapleHttp;
  const answer = yield* http.send({ apiKey: token.apiKey, method: "DELETE", path: ["dashboards", dashboard], maybeBody: Option.none() });
  if (answer.status === 404) return { status: "missing" };
  if (!succeeded(answer)) return yield* unexpected({ answer, doing: `deleting Maple dashboard "${dashboard}"` });
  return { status: "removed" };
}
