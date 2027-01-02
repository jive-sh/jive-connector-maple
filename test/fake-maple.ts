/** Maple as this connector sees it, served on this machine. Every organization, token and name here is invented. */
import { Array as Arr, Option, Record as Rec, Schema, pipe } from "effect";

/** An object from its JSON, where a field can be null. */
export const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

export type Json = Readonly<Record<string, unknown>>;

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
}

export type Poll = { readonly kind: "pending" | "slowDown" | "denied" | "expired" } | { readonly kind: "complete"; readonly token: string };

export const API_KEY = "maple_ak_live_token_999";
export const APP = "https://app.maple.dev";
/** The first source's secret: each has its own. */
export const SOURCE_SECRET = "maple_src_secret_src_1";

const FormBody = "application/x-www-form-urlencoded";
/** A list's only page. */
const page = (data: unknown): Response => Response.json({ object: "list", data, has_more: false, ...wire('{"next_cursor":null}') });
const notFound = (): Response => Response.json({ error: "not_found" }, { status: 404 });

const CreateRuleBody = Schema.Struct({
  severity: Schema.OptionFromOptionalKey(Schema.String),
  threshold: Schema.OptionFromOptionalKey(Schema.Number),
  destination_ids: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  thresholds: Schema.OptionFromOptionalKey(
    Schema.Array(
      Schema.Struct({
        severity: Schema.String,
        value: Schema.Number,
        destination_ids: Schema.Array(Schema.String),
        escalation_chain_id: Schema.OptionFromOptionalNullOr(Schema.String),
      }),
    ),
  ),
});
const decodeCreateRuleBody = Schema.decodeUnknownOption(CreateRuleBody);

/** What an earlier request sent, read as the object it is. */
export const bodyOf = ({ headers, rawBody }: Seen): Json =>
  Option.exists(Rec.get(headers, "content-type"), (type) => type.includes(FormBody)) ? Object.fromEntries(new URLSearchParams(rawBody)) : wire(rawBody);

export class FakeMaple {
  seen: Array<Seen> = [];
  /** Answers given in place of the usual one, by method and path: "GET /v2/metrics". */
  answers = new Map<string, (request: Seen) => Response>();
  /** What every call made with the sign-in's API key is answered with, however good the key. */
  maybeEveryCall = Option.none<() => Response>();
  verificationOrigin = APP;
  /** What each poll is answered with, the last for every later one. */
  polls: ReadonlyArray<Poll> = [{ kind: "complete", token: API_KEY }];
  session: Json = {
    orgId: "org_maple_1",
    userId: "user_maple_1",
    roles: ["admin"],
    authMode: "cli",
    permissions: ["telemetry:read", "sources:manage", "alerts:manage", "dashboards:edit"],
  };
  organization: Json = { id: "org_maple_1", name: "Acme Observability", slug: "acme-obs" };
  sources: ReadonlyArray<string> = [];
  metrics: ReadonlyArray<{ readonly name: string; readonly type: string; readonly service_name: string; readonly unit: string }> = [];
  rules = new Map<string, Json>();
  destinations: ReadonlyArray<Json> = [{ id: "dest_1", object: "alert_destination", name: "Primary Alerts", type: "email", enabled: true }];
  escalationChains: ReadonlyArray<Json> = [];
  dashboards = new Map<string, Json>();
  incidents: ReadonlyArray<Json> = [];
  checks: ReadonlyArray<Json> = [];
  silences = new Map<string, Json>();
  private made = 0;

  private readonly server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname, searchParams } = new URL(request.url);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      const seen: Seen = { method: request.method, path: pathname, query: Object.fromEntries(searchParams), headers, rawBody: await request.text() };
      this.seen.push(seen);
      const maybeOwn = Option.fromUndefinedOr(this.answers.get(`${seen.method} ${seen.path}`));
      if (Option.isSome(maybeOwn)) return maybeOwn.value(seen);
      if (Option.isSome(this.maybeEveryCall) && pathname.startsWith("/v2/")) return this.maybeEveryCall.value();
      return this.answer(seen);
    },
  });

  readonly address = this.server.url.origin;

  /** The requests with that method and path, in order. */
  sent(method: string, path: string): ReadonlyArray<Seen> {
    return this.seen.filter((request) => request.method === method && request.path === path);
  }

  /** The bodies of the requests with that method and path, in order. */
  bodies(method: string, path: string): ReadonlyArray<Json> {
    return this.sent(method, path).map(bodyOf);
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private poll(): Response {
    const next = Option.getOrThrow(Arr.head(this.polls));
    if (this.polls.length > 1) this.polls = this.polls.slice(1);
    switch (next.kind) {
      case "slowDown":
        return Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "5" } });
      case "pending":
        return Response.json({ status: "pending", interval: 2 });
      case "complete":
        return Response.json({ status: "complete", token: next.token, orgId: "org_maple_1", userId: "user_maple_1" });
      default:
        return Response.json({ status: next.kind });
    }
  }

  private answer(request: Seen): Response {
    const { method, path, query } = request;
    switch (`${method} ${path}`) {
      case "POST /api/auth/cli/device":
        return Response.json({
          deviceCode: "dev_code_abc123",
          userCode: "MAPLE-4242",
          expiresIn: 600,
          interval: 2,
          verificationUri: `${this.verificationOrigin}/cli/device`,
          verificationUriComplete: `${this.verificationOrigin}/cli/device?code=MAPLE-4242`,
        });
      case "POST /api/auth/cli/device/token":
        return this.poll();
      case "GET /api/auth/session":
        return Response.json(this.session);
      case "DELETE /api/auth/cli/session":
        return Response.json({ revoked: true });
      case "GET /v2/organization":
        return Response.json({ object: "organization", ...this.organization });
      case "POST /v2/sources": {
        const id = this.newId("src");
        this.sources = [...this.sources, id];
        return Response.json({ object: "source", kind: "token", ...bodyOf(request), id, secret: `maple_src_secret_${id}` });
      }
      case "POST /v1/metrics":
      case "POST /v1/logs":
        return Response.json({});
      case "GET /v2/metrics":
        return page(
          this.metrics.filter(
            ({ name, service_name }) =>
              Option.contains(Rec.get(query, "service_name"), service_name) &&
              Option.match(Rec.get(query, "search"), { onNone: () => true, onSome: (part) => name.includes(part) }),
          ),
        );
      case "POST /v2/metrics/timeseries":
        return Response.json({ object: "metric_timeseries", series: [] });
      case "POST /v2/metrics/prometheus/api/v1/query_range":
        return Response.json({ status: "success", data: { resultType: "matrix", result: [] } });
      case "POST /v2/logs/breakdown":
      case "POST /v2/logs/search":
        return page([]);
      case "GET /v2/alerts/destinations":
        return page(this.destinations);
      case "POST /v2/alerts/destinations": {
        const body = bodyOf(request);
        const id = this.newId("dest");
        const created: Json = { object: "alert_destination", enabled: true, ...body, id };
        this.destinations = [...this.destinations, created];
        return Response.json(created);
      }
      case "GET /v2/alerts/escalation_chains":
        return page(this.escalationChains);
      case "GET /v2/alerts/rules":
        return page([...this.rules.values()]);
      case "POST /v2/alerts/rules":
        return this.createAlertRule(request);
      case "GET /v2/alerts/incidents":
        return page(this.incidents.filter((incident) => Option.contains(Rec.get(query, "rule_id"), incident["rule_id"])));
      case "GET /v2/alerts/silences":
        return page(
          [...this.silences.values()]
            .filter(({ status }) => Option.contains(Rec.get(query, "status"), status))
            .map((row) => ({ ...wire('{"maintenance_window_id":null}'), ...row })),
        );
      case "POST /v2/alerts/silences":
        return this.keep(this.silences, { object: "alert_silence", ...bodyOf(request), status: "active", id: this.newId("sil") });
      case "GET /v2/dashboards":
        return page([...this.dashboards.values()]);
      case "POST /v2/dashboards": {
        const body = bodyOf(request);
        return this.keep(this.dashboards, {
          object: "dashboard",
          ...wire('{"description":null,"refresh_interval_seconds":null}'),
          tags: [],
          time_range: { type: "relative", value: "24h" },
          sections: [],
          variables: [],
          widgets: [],
          ...body,
          id: this.newId("dash"),
          version: 1,
        });
      }
      default:
        return this.answerOnOne(request);
    }
  }

  /** A request on one source, rule or silence, whose id is in the path. */
  private answerOnOne(request: Seen): Response {
    const { method, path } = request;
    const segments = path.split("/").slice(2).map(decodeURIComponent);
    const segment = (index: number): string => Option.getOrElse(Arr.get(segments, index), () => "");
    if (method === "DELETE" && segment(0) === "sources") return Response.json({ deleted: true });
    if (segment(0) === "dashboards") {
      return pipe(
        Option.fromUndefinedOr(this.dashboards.get(segment(1))),
        Option.match({
          onNone: notFound,
          onSome: (one) => {
            if (method === "GET") return Response.json(one);
            if (method === "DELETE") {
              this.dashboards.delete(segment(1));
              return Response.json({ id: segment(1), object: "dashboard", deleted: true });
            }
            if (method === "PATCH") {
              const patch = bodyOf(request);
              const currentVersion = typeof one["version"] === "number" ? one["version"] : 1;
              const expected = patch["expected_version"];
              if (typeof expected === "number" && expected !== currentVersion) {
                return Response.json({ error: { code: "dashboard_concurrency_conflict" } }, { status: 409 });
              }
              const nextPatch = Object.fromEntries(Object.entries(patch).filter(([key]) => key !== "expected_version"));
              return this.keep(this.dashboards, { ...one, ...nextPatch, version: currentVersion + 1 });
            }
            return notFound();
          },
        }),
      );
    }
    if (segment(0) !== "alerts") return notFound();
    if (method === "GET" && segment(1) === "rules" && segment(3) === "checks") return page(this.checks);
    const kept = segment(1) === "rules" ? this.rules : this.silences;
    return pipe(
      Option.fromUndefinedOr(kept.get(segment(2))),
      Option.match({
        onNone: notFound,
        onSome: (one) => {
          if (method === "GET") return Response.json(one);
          if (method === "DELETE") {
            kept.delete(segment(2));
            return Response.json({ deleted: true });
          }
          return this.keep(kept, method === "PATCH" ? { ...one, ...bodyOf(request) } : { ...one, status: "ended" });
        },
      }),
    );
  }

  private createAlertRule(request: Seen): Response {
    const body = bodyOf(request);
    const maybeParsed = decodeCreateRuleBody(body);
    if (Option.isNone(maybeParsed)) {
      return Response.json(
        {
          error: {
            _tag: "@maple/http/v2/InvalidRequestError",
            type: "invalid_request_error",
            code: "parameter_invalid",
            title: "Invalid request",
            message: "The request did not match the endpoint schema.",
          },
        },
        { status: 400 },
      );
    }
    const parsed = maybeParsed.value;
    const maybeTiers = parsed.thresholds;
    const hasRouting = Option.match(maybeTiers, {
      onSome: (tiers) =>
        tiers.length > 0 &&
        tiers.every((tier) => tier.destination_ids.length > 0 || Option.exists(tier.escalation_chain_id, (chainId) => chainId.trim() !== "")),
      onNone: () => Option.exists(parsed.destination_ids, (ids) => ids.length > 0),
    });
    if (!hasRouting) {
      return Response.json(
        {
          error: {
            _tag: "@maple/http/errors/AlertValidationError",
            type: "invalid_request_error",
            code: "alert_invalid",
            title: "Invalid alert request",
            message: "Invalid alert rule: at least one destination or an escalation chain must be selected",
          },
        },
        { status: 400 },
      );
    }
    const maybeFirstTier = Option.flatMap(maybeTiers, (tiers) => Arr.head(tiers));
    const legacy = Option.match(maybeFirstTier, {
      onNone: () => ({}),
      onSome: (tier) => ({ severity: tier.severity, threshold: tier.value, destination_ids: tier.destination_ids }),
    });
    return this.keep(this.rules, { object: "alert_rule", ...wire('{"last_evaluated_at":null}'), ...body, ...legacy, id: this.newId("alrt") });
  }

  private newId(kind: string): string {
    this.made += 1;
    return `${kind}_${this.made}`;
  }

  private keep(kept: Map<string, Json>, one: Json): Response {
    kept.set(String(one["id"]), one);
    return Response.json(one);
  }
}
