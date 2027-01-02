# jive-connector-maple

A public Jive connector for [Maple](https://maple.dev), implementing `jive-resource-provider-observability@0.4.0` on `jive-abstract-connector@0.35.0` as a Convex component for organization Convex servers.

## What it implements

`jive-connector-maple` exposes the `observability` provider's four resource types behind `jive-abstract-connector`'s ownership, reach, and credential-sealing gate:

- **Metrics (`metrics` module / `observability.metric`):**
  - `list` and `get` read the last 30 days of the [Maple metric catalog](https://maple.dev/docs/reference/api/#pagination) at `GET /v2/metrics`. A list keeps the first entry per name. Both `get` and `query` search for an exact name in the requested service. A query uses its own time range. If more pages are needed but the cursor is unusable or 20 pages have already been read, the connector returns `refused` before sending a time series or PromQL request.
  - `ingest`, `ingestBatch` via Maple OTLP/HTTP JSON (`POST /v1/metrics` authenticated with the connection's sealed managed source token; histogram samples populate unit-aware `explicitBounds` for `ms`, `s`, and default OTel bounds along with non-cumulative `bucketCounts`, `min`, and `max` so `histogram_quantile` works)
  - `query` via Maple `POST /v2/metrics/timeseries` (single-metric queries with optional single attribute grouping) and `POST /v2/metrics/prometheus/api/v1/query_range` (filtered or multi-key grouped queries scoped by `service_name`, aggregated over the step window with `*_over_time`, and using `_bucket`/`_count`/`_sum` for histograms; `service_name`/`service.name` filter keys are reserved for namespace scoping and `min`/`max` are unsupported on PromQL histogram queries)
  - `create`, `update`, `remove` return `refused` because metrics are created implicitly on ingest
- **Monitors (`monitors` module / `observability.monitor`):**
  - `create`, `get`, `list`, `update`, `remove` via Maple `/v2/alerts/rules`, namespace-scoped with `ns:<namespace>` tags (max 32 characters total) and `@maple/query-model`-conformant `query_builder_draft` (for `metric` and `log` monitors) or `raw_query_sql` (for `raw` monitors)
  - Automatic alert routing on `create` to satisfy Maple's non-empty destination/escalation-chain requirement: attaches enabled alert destinations (`GET /v2/alerts/destinations`), falls back to the first escalation chain (`GET /v2/alerts/escalation_chains`) or an existing disabled destination, or auto-provisions one reusable `"Jive monitors"` email destination (`POST /v2/alerts/destinations`) for the signed-in Maple user when none exist
  - `windowSeconds` validated as a whole number of minutes in `60..86400` (`1..1440` minutes); monitor names trimmed/validated non-empty, thresholds validated finite, and metric names validated non-empty
  - `status` composing Maple's rule, latest incident, active silences, and latest check into `ok | warn | alert | noData`
  - `mute` and `unmute` via Maple `/v2/alerts/silences` and `/v2/alerts/silences/:id/end`
  - Returns the live alert-rule web URL (`${appUrl}/alerts/rules/<uuid>`, decoded from Maple's `alrt_...` v2 public ID while keeping `id` and `immutableId` as the v2 public ID) on every read, create, and update
- **Logs (`logs` module / `observability.log`):**
  - `list`, `get` via Maple `POST /v2/logs/breakdown` and `POST /v2/logs/search`
  - `ingest` via Maple OTLP/HTTP JSON (`POST /v1/logs` with canonical OTLP severity numbers `5/9/13/17/21`)
  - `query` via Maple `POST /v2/logs/search` with text search, minimum severity, limit, and cursor pagination
  - `create`, `update`, `remove` return `refused` because log streams are created implicitly on ingest
- **Dashboards (`dashboards` module / `observability.dashboard`):**
  - `create`, `get`, `list`, `update`, `remove` via Maple `/v2/dashboards` and `/v2/dashboards/:id`, namespace-scoped with `ns:<namespace>` tags
  - Supports relative/absolute `timeRange`, `refreshIntervalSeconds`, collapsible/tabbed `sections`, metric/PromQL/custom `variables`, typed query-builder/PromQL/raw-SQL/markdown `widgets` (encoding and decoding `display_type` on `kind: "promql"` widgets, defaulting from `panelType`, and attaching `transform.reduce_to_value` for scalar `stat`/`gauge` panels so `hbar`, `stat`, `table`, and `pie` widgets render per-series values rather than summing timeseries buckets), and optimistic concurrency via `expectedVersion`
  - Returns the live dashboard web URL (`${appUrl}/dashboards/<uuid>`, decoded from Maple's `dash_...` v2 public ID while keeping `id` and `immutableId` as the v2 public ID) on every read, create, and update

## Dashboard and monitor pagination

The connector requests up to 100 items per page and reads at most 20 pages per list. Pages count toward that limit even when no items match the namespace. Under [Maple’s pagination rules](https://maple.dev/docs/reference/api/#pagination), `has_more: false` ends the list even if a cursor is present. When `has_more` is true, the connector sends `next_cursor` unchanged on the next request.

Monitor status and bulk unmute read all active silence pages within this limit. Status reports the latest end time for a silence covering the whole rule. A silence that covers only some incident groups does not count as a whole-rule mute.

Without a silence ID, unmute ends direct single-rule mutes once per ID. It refuses an incomplete scan or a matching rule ID with shared, conditional or maintenance selectors before sending any end request. Tag-only silences can still suppress notifications. If Maple rejects an end request, earlier requests may already have succeeded.

The connector returns `refused` if Maple omits `has_more`, indicates another page without a new, nonblank cursor, or reports more results after page 20. Monitor creation requires a complete list of alert destinations. If the connector cannot finish that list or establish whether a first escalation chain exists when needed, it creates neither a destination nor a rule.

Resolving a matching immutable ID in the requested namespace takes one lookup. Otherwise, the connector checks the full list before returning a match or `not_found`. If multiple IDs match in that namespace, the connector returns `refused`. Use the immutable ID to select the intended resource.

## Regional support (US & EU)

`jive-connector-maple` supports both Maple regions out of the box via `defineDeviceSignIn({ origins: ["https://app.maple.dev", "https://app.eu.maple.dev"] })`:

| Region | API Host | Dashboard Origin | OTLP Ingest Host |
| --- | --- | --- | --- |
| `us` (default) | `https://api.maple.dev` | `https://app.maple.dev` | `https://ingest.maple.dev` |
| `eu` | `https://api.eu.maple.dev` | `https://app.eu.maple.dev` | `https://ingest.eu.maple.dev` |

Set the component environment variable `MAPLE_REGION` to `"eu"` (or pass `inputs: { region: "eu" }` when starting device sign-in) to target EU hosts. The chosen region is sealed alongside the connection credentials so all subsequent API, ingest, and disconnect calls use the same region.

## Sealed credentials and managed source lifecycle

- **One-tap browser device sign-in:** Uses Maple's CLI device flow (`POST /api/auth/cli/device` and `POST /api/auth/cli/device/token`).
- **Session validation:** Before sealing, the connector reads `GET /api/auth/session` and rejects namespace-limited custom roles (`namespaces !== undefined`) or accounts lacking the required permissions for the requested resources.
- **Managed OTLP token source:** When `metric` or `log` is requested, the connector automatically creates one reusable private token source (`POST /v2/sources`, `platform: "opentelemetry"`, `allowed_signals: ["metrics", "logs"]`) and seals both the CLI API key and the source secret inside the component under `CONNECTION_KEY`.
- **Zero credentials leaked outside the org Convex server:** `connection.issue` always returns `unavailable` — CI pipelines and callers invoke observability resource actions directly through the organization's Convex server with zero GitHub Actions secrets. Both `apiKey` and `sourceSecret` are registered with `secretsOf` so `jive-abstract-connector` scrubs them from any failure message.
- **Rollback and disconnect cleanup:** During sign-in setup, the managed source's `id` is decoded before its `secret`, so any subsequent failure (including a missing/empty source secret) deletes the newly created source (`DELETE /v2/sources/:id`) before revoking the CLI session (`DELETE /api/auth/cli/session`); if not even the `id` can be read, the refusal warns that a source named `"Jive observability"` may remain. Disconnecting a connection best-effort deletes the managed source (`DELETE /v2/sources/:id`, ignoring 404) and revokes the CLI session.
- **Token lifetime:** Maple CLI API keys expire after 90 days and cannot be refreshed (`refreshable: false`); reconnect via device sign-in when expired.

## Account status

`connection.forOrganization` answers each account's `status`: `Connected` or `SignInExpired`. A sign-in expires when Maple answers a call made with the API key with HTTP 401 ([Maple's errors](https://github.com/MapleTechLabs/maple/blob/e6c38bb3266848eea48bf3e9ba321a0a92b34f84/packages/domain/src/http/v2/errors.ts)). The person signs in again to clear it. A 401 from ingest is about the source's own secret, so it changes nothing. Neither does a missing scope (403), a rate limit, an outage or a timeout. The status changes when a call finds out: nothing asks Maple on a schedule.

## Required Maple permissions

| Resource type | Required Maple permissions |
| --- | --- |
| `observability.metric` | `telemetry:read`, `sources:manage` |
| `observability.monitor` | `telemetry:read`, `alerts:manage` |
| `observability.log` | `telemetry:read`, `sources:manage` |
| `observability.dashboard` | `telemetry:read`, `dashboards:edit` |

## Component environment variables

- `CONNECTION_KEY` — AES sealing key used by `jive-abstract-connector` (required for sign-in and resource calls).
- `MAPLE_REGION` — `"us"` (default) or `"eu"`.
- `MAPLE_API_URL`, `MAPLE_APP_URL`, `MAPLE_INGEST_URL` — optional host overrides (HTTPS required; `http://127.0.0.1:<port>` permitted for local test fakes).

## Development

```bash
bun install
bun run codegen
bun run jive:cicd:build:plan
bun run jive:cicd:build
bun run jive:cicd:audit
```

The audit type-checks, tests, lints and format-checks the package with [the settings every Jive package shares](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings), which ban `null` and `undefined`: what may be absent is an `Option`. No test calls Maple itself.
