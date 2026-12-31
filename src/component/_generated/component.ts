/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    connection: {
      activateAdditionalAccounts: FunctionReference<
        "mutation",
        "internal",
        { organization: string },
        null,
        Name
      >;
      additionalAccountsActive: FunctionReference<
        "query",
        "internal",
        { organization: string },
        boolean,
        Name
      >;
      allow: FunctionReference<
        "mutation",
        "internal",
        {
          connection: string;
          grants: Array<{
            immutableId?: string;
            instance: string;
            permission: string;
            resourceType: string;
          }>;
          holder: string;
          organization: string;
        },
        null,
        Name
      >;
      completeSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      configurePasskeySigner: FunctionReference<
        "mutation",
        "internal",
        { key: string; organization: string; signer: string },
        null,
        Name
      >;
      connect: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          method?: string;
          organization: string;
          reach: Array<string>;
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      connectShared: FunctionReference<
        "action",
        "internal",
        {
          blob: string;
          method?: string;
          owner: string;
          requested: Array<{ provider: string; resourceType: string }>;
          uses: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      disconnect: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          forgetUnreadable?: boolean;
          organization: string;
        },
        | { notEnded?: string; status: "disconnected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      exportSealed: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          keyVersion: number;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          system: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        } | null,
        Name
      >;
      forOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        Array<{
          account: { id: string; name: string };
          connection: string;
          expiresAt: number | null;
          method?: string;
          resources: Array<{ provider: string; resourceType: string }>;
          setup: Array<
            | {
                _tag: "OrganizationPasskey";
                completedAt?: number;
                instructions: string;
                rpId: string;
                signerConfigured: boolean;
                step: string;
                url?: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                completedAt?: number;
                instructions: string;
                keyTitle: string;
                sshPublicKey?: string;
                step: string;
                url?: string;
              }
          >;
          status:
            | { _tag: "Connected" }
            | { _tag: "SetupIncomplete"; missing: Array<string> }
            | { _tag: "SignInExpired" };
        }>,
        Name
      >;
      importSealed: FunctionReference<
        "action",
        "internal",
        {
          account: { id: string; name: string };
          expiresAt: number | null;
          fromSystem: string;
          keyVersion: number;
          method?: string;
          organization: string;
          reach: Array<string>;
          refreshable: boolean;
          resources: Array<{ provider: string; resourceType: string }>;
          sealed: string;
          uses?: Array<{ organization: string; reach: Array<string> }>;
        },
        | {
            account: { id: string; name: string };
            connection: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      issue: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          grant: {
            immutableId?: string;
            instance: string;
            permission: string;
            resourceType: string;
          };
          job: {
            environment: string | null;
            idToken: string | null;
            repository: { id: string; name: string; owner: string };
            step: "context" | "build" | "deploy";
          };
        },
        | {
            expiresAt: number | null;
            status: "issued";
            variables: Record<string, string>;
          }
        | { reason: string; status: "unavailable" }
        | { reason: string; status: "refused" },
        Name
      >;
      ofOrganization: FunctionReference<
        "query",
        "internal",
        { organization: string },
        | { connection: string; status: "connected" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      options: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          canonicalType?: string;
          description: string;
          deviceCodeHasUserCode?: boolean;
          id: string;
          inputs: Array<{
            description?: string;
            file?: boolean;
            input:
              { _tag: "FreeText" } | { _tag: "Choice"; options: Array<string> };
            label?: string;
            multiline?: boolean;
            name: string;
            optional?: boolean;
            secret?: boolean;
          }>;
          instructions?: string;
          label: string;
          setupSteps?: Array<
            | {
                _tag: "OrganizationPasskey";
                methods?: Array<string>;
                rpId: string;
                step: string;
              }
            | {
                _tag: "OrganizationSshKey";
                canAutomate?: boolean;
                host?: string;
                methods?: Array<string>;
                step: string;
              }
          >;
          signInHost?: string;
          steps: Array<{ kind: "device-code" | "oauth-pkce" | "done" }>;
        }>,
        Name
      >;
      pollSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          requestId: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      request: FunctionReference<
        "query",
        "internal",
        {
          method?: string;
          replacing?: { connection: string; organization: string };
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            request: {
              parameters: Record<string, string>;
              scopes: Array<string>;
            };
            status: "ready";
            warning: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      schema: FunctionReference<
        "query",
        "internal",
        {},
        Array<{
          provider: string;
          resourceTypes: Array<{
            changes: any;
            description: string;
            events?: Array<{ description: string; name: string; payload: any }>;
            idParts?: Array<string>;
            label: string;
            module: string;
            name: string;
            operations: Array<{
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              execution?: "action" | "mutation" | "query";
              idArguments: Array<{
                argument: string;
                permission: string;
                resourceType: string;
              }>;
              name: string;
              requires: string;
              returns: any;
              watchable?: boolean;
            }>;
            parent: any;
            permissionCapabilities?: Record<string, Array<string>>;
            permissions: Array<string>;
            requires: {
              create: string;
              get: string;
              list: string;
              remove: string;
              update: string;
            };
            resource: any;
            setup?: {
              args: Record<string, { fieldType: any; optional: boolean }>;
              authorizeAt?: "createdIn";
              requires: string;
              resourceArguments: Array<{
                argument: string;
                optional: boolean;
                provider: string;
                resourceType: string;
              }>;
              returns: any;
            };
            spec: any;
          }>;
        }>,
        Name
      >;
      setupSteps: FunctionReference<
        "query",
        "internal",
        {},
        Array<
          | {
              _tag: "OrganizationPasskey";
              methods?: Array<string>;
              rpId: string;
              step: string;
            }
          | {
              _tag: "OrganizationSshKey";
              canAutomate?: boolean;
              host?: string;
              methods?: Array<string>;
              step: string;
            }
        >,
        Name
      >;
      startSetupStep: FunctionReference<
        "action",
        "internal",
        {
          connection: string;
          organization: string;
          sshPublicKey?: string;
          step: string;
        },
        | {
            requestId: string;
            status: "waiting";
            step:
              | {
                  expiresAt: number;
                  kind: "device-code";
                  pollAfterMs: number;
                  userCode: string;
                  verificationUrl: string;
                  verificationUrlComplete?: string;
                }
              | {
                  authorizationUrl: string;
                  expiresAt: number;
                  kind: "oauth-pkce";
                  pollAfterMs: number;
                };
          }
        | { status: "completed" }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      status: FunctionReference<
        "query",
        "internal",
        { connection: string; organization: string },
        | {
            account: { id: string; name: string };
            expiresAt: number | null;
            status: "connected";
          }
        | { status: "missing" },
        Name
      >;
      types: FunctionReference<
        "query",
        "internal",
        {},
        Array<{ permissions: Array<string>; provider: string; type: string }>,
        Name
      >;
    };
    dashboards: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            description?: string;
            name: string;
            namespace: string;
            refreshIntervalSeconds?: number;
            sections?: Array<{
              collapsed?: boolean;
              collapsible?: boolean;
              id: string;
              tabs: Array<{ id: string; title: string }>;
              title: string;
            }>;
            tags?: Array<string>;
            timeRange?:
              | { type: "relative"; value: string }
              | { endTime: number; startTime: number; type: "absolute" };
            variables?: Array<
              | {
                  attributeKey: string;
                  defaultValue?: string;
                  includeAll?: boolean;
                  label?: string;
                  metricNames: Array<string>;
                  metricType:
                    "sum" | "gauge" | "histogram" | "exponential_histogram";
                  name: string;
                  type: "metric";
                }
              | {
                  defaultValue?: string;
                  includeAll?: boolean;
                  label?: string;
                  labelName: string;
                  match?: string;
                  name: string;
                  type: "promql";
                }
              | {
                  defaultValue?: string;
                  includeAll?: boolean;
                  label?: string;
                  name: string;
                  options: Array<{ label?: string; value: string }>;
                  type: "custom";
                }
            >;
            widgets: Array<{
              description?: string;
              id: string;
              layout: { h: number; w: number; x: number; y: number };
              panelType:
                | "line"
                | "bar"
                | "hbar"
                | "area"
                | "stat"
                | "gauge"
                | "table"
                | "list"
                | "pie"
                | "histogram"
                | "heatmap"
                | "markdown";
              query:
                | {
                    aggregation:
                      "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                    filter?: Record<string, string>;
                    groupBy?: Array<string>;
                    kind: "metric";
                    legend?: string;
                    metric: string;
                    metricType?:
                      "sum" | "gauge" | "histogram" | "exponential_histogram";
                    resultShape?: "timeseries" | "breakdown" | "list";
                    spaceAggregation?: "sum" | "avg" | "min" | "max" | "count";
                  }
                | {
                    filter?: Record<string, string>;
                    groupBy?: Array<string>;
                    kind: "log";
                    resultShape?: "timeseries" | "breakdown" | "list";
                    search: string;
                    severity?: "debug" | "info" | "warn" | "error" | "fatal";
                  }
                | {
                    displayType?: string;
                    kind: "promql";
                    legendFormat?: string;
                    minStepSeconds?: number;
                    query: string;
                  }
                | { displayType?: string; expression: string; kind: "raw" }
                | { kind: "static"; markdown: string };
              sectionId?: string;
              stacked?: boolean;
              tabId?: string;
              title: string;
              unit?: string;
            }>;
          };
        },
        | {
            resource: {
              description: string | null;
              id: string;
              immutableId: string;
              name: string;
              namespace: string;
              refreshIntervalSeconds: number | null;
              sections: Array<{
                collapsed?: boolean;
                collapsible?: boolean;
                id: string;
                tabs: Array<{ id: string; title: string }>;
                title: string;
              }>;
              tags: Array<string>;
              timeRange:
                | { type: "relative"; value: string }
                | { endTime: number; startTime: number; type: "absolute" };
              url: string | null;
              variables: Array<
                | {
                    attributeKey: string;
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    metricNames: Array<string>;
                    metricType:
                      "sum" | "gauge" | "histogram" | "exponential_histogram";
                    name: string;
                    type: "metric";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    labelName: string;
                    match?: string;
                    name: string;
                    type: "promql";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    name: string;
                    options: Array<{ label?: string; value: string }>;
                    type: "custom";
                  }
              >;
              version: number;
              widgets: Array<{
                description?: string;
                id: string;
                layout: { h: number; w: number; x: number; y: number };
                panelType:
                  | "line"
                  | "bar"
                  | "hbar"
                  | "area"
                  | "stat"
                  | "gauge"
                  | "table"
                  | "list"
                  | "pie"
                  | "histogram"
                  | "heatmap"
                  | "markdown";
                query:
                  | {
                      aggregation:
                        "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "metric";
                      legend?: string;
                      metric: string;
                      metricType?:
                        "sum" | "gauge" | "histogram" | "exponential_histogram";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      spaceAggregation?:
                        "sum" | "avg" | "min" | "max" | "count";
                    }
                  | {
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "log";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      search: string;
                      severity?: "debug" | "info" | "warn" | "error" | "fatal";
                    }
                  | {
                      displayType?: string;
                      kind: "promql";
                      legendFormat?: string;
                      minStepSeconds?: number;
                      query: string;
                    }
                  | { displayType?: string; expression: string; kind: "raw" }
                  | { kind: "static"; markdown: string };
                sectionId?: string;
                stacked?: boolean;
                tabId?: string;
                title: string;
                unit?: string;
              }>;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              description: string | null;
              id: string;
              immutableId: string;
              name: string;
              namespace: string;
              refreshIntervalSeconds: number | null;
              sections: Array<{
                collapsed?: boolean;
                collapsible?: boolean;
                id: string;
                tabs: Array<{ id: string; title: string }>;
                title: string;
              }>;
              tags: Array<string>;
              timeRange:
                | { type: "relative"; value: string }
                | { endTime: number; startTime: number; type: "absolute" };
              url: string | null;
              variables: Array<
                | {
                    attributeKey: string;
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    metricNames: Array<string>;
                    metricType:
                      "sum" | "gauge" | "histogram" | "exponential_histogram";
                    name: string;
                    type: "metric";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    labelName: string;
                    match?: string;
                    name: string;
                    type: "promql";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    name: string;
                    options: Array<{ label?: string; value: string }>;
                    type: "custom";
                  }
              >;
              version: number;
              widgets: Array<{
                description?: string;
                id: string;
                layout: { h: number; w: number; x: number; y: number };
                panelType:
                  | "line"
                  | "bar"
                  | "hbar"
                  | "area"
                  | "stat"
                  | "gauge"
                  | "table"
                  | "list"
                  | "pie"
                  | "histogram"
                  | "heatmap"
                  | "markdown";
                query:
                  | {
                      aggregation:
                        "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "metric";
                      legend?: string;
                      metric: string;
                      metricType?:
                        "sum" | "gauge" | "histogram" | "exponential_histogram";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      spaceAggregation?:
                        "sum" | "avg" | "min" | "max" | "count";
                    }
                  | {
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "log";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      search: string;
                      severity?: "debug" | "info" | "warn" | "error" | "fatal";
                    }
                  | {
                      displayType?: string;
                      kind: "promql";
                      legendFormat?: string;
                      minStepSeconds?: number;
                      query: string;
                    }
                  | { displayType?: string; expression: string; kind: "raw" }
                  | { kind: "static"; markdown: string };
                sectionId?: string;
                stacked?: boolean;
                tabId?: string;
                title: string;
                unit?: string;
              }>;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { namespace: string };
        },
        | {
            resources: Array<{
              description: string | null;
              id: string;
              immutableId: string;
              name: string;
              namespace: string;
              refreshIntervalSeconds: number | null;
              sections: Array<{
                collapsed?: boolean;
                collapsible?: boolean;
                id: string;
                tabs: Array<{ id: string; title: string }>;
                title: string;
              }>;
              tags: Array<string>;
              timeRange:
                | { type: "relative"; value: string }
                | { endTime: number; startTime: number; type: "absolute" };
              url: string | null;
              variables: Array<
                | {
                    attributeKey: string;
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    metricNames: Array<string>;
                    metricType:
                      "sum" | "gauge" | "histogram" | "exponential_histogram";
                    name: string;
                    type: "metric";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    labelName: string;
                    match?: string;
                    name: string;
                    type: "promql";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    name: string;
                    options: Array<{ label?: string; value: string }>;
                    type: "custom";
                  }
              >;
              version: number;
              widgets: Array<{
                description?: string;
                id: string;
                layout: { h: number; w: number; x: number; y: number };
                panelType:
                  | "line"
                  | "bar"
                  | "hbar"
                  | "area"
                  | "stat"
                  | "gauge"
                  | "table"
                  | "list"
                  | "pie"
                  | "histogram"
                  | "heatmap"
                  | "markdown";
                query:
                  | {
                      aggregation:
                        "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "metric";
                      legend?: string;
                      metric: string;
                      metricType?:
                        "sum" | "gauge" | "histogram" | "exponential_histogram";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      spaceAggregation?:
                        "sum" | "avg" | "min" | "max" | "count";
                    }
                  | {
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "log";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      search: string;
                      severity?: "debug" | "info" | "warn" | "error" | "fatal";
                    }
                  | {
                      displayType?: string;
                      kind: "promql";
                      legendFormat?: string;
                      minStepSeconds?: number;
                      query: string;
                    }
                  | { displayType?: string; expression: string; kind: "raw" }
                  | { kind: "static"; markdown: string };
                sectionId?: string;
                stacked?: boolean;
                tabId?: string;
                title: string;
                unit?: string;
              }>;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {
            description?: string | null;
            expectedVersion?: number;
            name?: string;
            refreshIntervalSeconds?: number | null;
            sections?: Array<{
              collapsed?: boolean;
              collapsible?: boolean;
              id: string;
              tabs: Array<{ id: string; title: string }>;
              title: string;
            }>;
            tags?: Array<string>;
            timeRange?:
              | { type: "relative"; value: string }
              | { endTime: number; startTime: number; type: "absolute" };
            variables?: Array<
              | {
                  attributeKey: string;
                  defaultValue?: string;
                  includeAll?: boolean;
                  label?: string;
                  metricNames: Array<string>;
                  metricType:
                    "sum" | "gauge" | "histogram" | "exponential_histogram";
                  name: string;
                  type: "metric";
                }
              | {
                  defaultValue?: string;
                  includeAll?: boolean;
                  label?: string;
                  labelName: string;
                  match?: string;
                  name: string;
                  type: "promql";
                }
              | {
                  defaultValue?: string;
                  includeAll?: boolean;
                  label?: string;
                  name: string;
                  options: Array<{ label?: string; value: string }>;
                  type: "custom";
                }
            >;
            widgets?: Array<{
              description?: string;
              id: string;
              layout: { h: number; w: number; x: number; y: number };
              panelType:
                | "line"
                | "bar"
                | "hbar"
                | "area"
                | "stat"
                | "gauge"
                | "table"
                | "list"
                | "pie"
                | "histogram"
                | "heatmap"
                | "markdown";
              query:
                | {
                    aggregation:
                      "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                    filter?: Record<string, string>;
                    groupBy?: Array<string>;
                    kind: "metric";
                    legend?: string;
                    metric: string;
                    metricType?:
                      "sum" | "gauge" | "histogram" | "exponential_histogram";
                    resultShape?: "timeseries" | "breakdown" | "list";
                    spaceAggregation?: "sum" | "avg" | "min" | "max" | "count";
                  }
                | {
                    filter?: Record<string, string>;
                    groupBy?: Array<string>;
                    kind: "log";
                    resultShape?: "timeseries" | "breakdown" | "list";
                    search: string;
                    severity?: "debug" | "info" | "warn" | "error" | "fatal";
                  }
                | {
                    displayType?: string;
                    kind: "promql";
                    legendFormat?: string;
                    minStepSeconds?: number;
                    query: string;
                  }
                | { displayType?: string; expression: string; kind: "raw" }
                | { kind: "static"; markdown: string };
              sectionId?: string;
              stacked?: boolean;
              tabId?: string;
              title: string;
              unit?: string;
            }>;
          };
          connection: string;
          id: string;
        },
        | {
            resource: {
              description: string | null;
              id: string;
              immutableId: string;
              name: string;
              namespace: string;
              refreshIntervalSeconds: number | null;
              sections: Array<{
                collapsed?: boolean;
                collapsible?: boolean;
                id: string;
                tabs: Array<{ id: string; title: string }>;
                title: string;
              }>;
              tags: Array<string>;
              timeRange:
                | { type: "relative"; value: string }
                | { endTime: number; startTime: number; type: "absolute" };
              url: string | null;
              variables: Array<
                | {
                    attributeKey: string;
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    metricNames: Array<string>;
                    metricType:
                      "sum" | "gauge" | "histogram" | "exponential_histogram";
                    name: string;
                    type: "metric";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    labelName: string;
                    match?: string;
                    name: string;
                    type: "promql";
                  }
                | {
                    defaultValue?: string;
                    includeAll?: boolean;
                    label?: string;
                    name: string;
                    options: Array<{ label?: string; value: string }>;
                    type: "custom";
                  }
              >;
              version: number;
              widgets: Array<{
                description?: string;
                id: string;
                layout: { h: number; w: number; x: number; y: number };
                panelType:
                  | "line"
                  | "bar"
                  | "hbar"
                  | "area"
                  | "stat"
                  | "gauge"
                  | "table"
                  | "list"
                  | "pie"
                  | "histogram"
                  | "heatmap"
                  | "markdown";
                query:
                  | {
                      aggregation:
                        "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "metric";
                      legend?: string;
                      metric: string;
                      metricType?:
                        "sum" | "gauge" | "histogram" | "exponential_histogram";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      spaceAggregation?:
                        "sum" | "avg" | "min" | "max" | "count";
                    }
                  | {
                      filter?: Record<string, string>;
                      groupBy?: Array<string>;
                      kind: "log";
                      resultShape?: "timeseries" | "breakdown" | "list";
                      search: string;
                      severity?: "debug" | "info" | "warn" | "error" | "fatal";
                    }
                  | {
                      displayType?: string;
                      kind: "promql";
                      legendFormat?: string;
                      minStepSeconds?: number;
                      query: string;
                    }
                  | { displayType?: string; expression: string; kind: "raw" }
                  | { kind: "static"; markdown: string };
                sectionId?: string;
                stacked?: boolean;
                tabId?: string;
                title: string;
                unit?: string;
              }>;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    deviceSignIn: {
      poll: FunctionReference<
        "action",
        "internal",
        {
          organization?: string;
          owner: string;
          requestId: string;
          uses: Array<{ organization: string; reach: Array<string> }>;
        },
        | { pollAfterMs: number; status: "pending" }
        | {
            account: string;
            connectionId?: string;
            previousNotEnded?: string;
            status: "connected";
          }
        | { reason: string; status: "denied" }
        | { status: "expired" }
        | { reason: string; status: "refused" },
        Name
      >;
      present: FunctionReference<
        "query",
        "internal",
        { organization: string; owner: string; requestId: string },
        {
          expiresAt: number;
          pollAfterMs: number;
          requestId: string;
          status: "started";
          userCode: string;
          verificationUrl: string;
          verificationUrlComplete?: string;
        } | null,
        Name
      >;
      start: FunctionReference<
        "action",
        "internal",
        {
          inputs?: Record<string, string>;
          method?: string;
          organization: string;
          owner: string;
          requested: Array<{ provider: string; resourceType: string }>;
        },
        | {
            expiresAt: number;
            pollAfterMs: number;
            requestId: string;
            status: "started";
            userCode: string;
            verificationUrl: string;
            verificationUrlComplete?: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
    };
    logs: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {};
        },
        | {
            resource: { id: string; namespace: string; stream: string };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: { id: string; namespace: string; stream: string };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      ingest: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          entries: Array<{
            attributes?: Record<string, string>;
            body: string;
            severity: "debug" | "info" | "warn" | "error" | "fatal";
            timestamp: number;
          }>;
          id: string;
        },
        | { count: number; status: "accepted" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { namespace: string };
        },
        | {
            resources: Array<{ id: string; namespace: string; stream: string }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      query: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          cursor?: string;
          from: number;
          id: string;
          limit?: number;
          search?: string;
          severity?: "debug" | "info" | "warn" | "error" | "fatal";
          to: number;
        },
        | {
            cursor: string | null;
            entries: Array<{
              attributes: Record<string, string>;
              body: string;
              severity: "debug" | "info" | "warn" | "error" | "fatal";
              timestamp: number;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {};
          connection: string;
          id: string;
        },
        | {
            resource: { id: string; namespace: string; stream: string };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    metrics: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {};
        },
        | {
            resource: {
              id: string;
              kind: "gauge" | "counter" | "histogram";
              name: string;
              namespace: string;
              unit: string | null;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              id: string;
              kind: "gauge" | "counter" | "histogram";
              name: string;
              namespace: string;
              unit: string | null;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      ingest: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          samples: Array<{
            attributes?: Record<string, string>;
            kind: "gauge" | "counter" | "histogram";
            timestamp: number;
            value: number;
          }>;
        },
        | { count: number; status: "accepted" }
        | { reason: string; status: "refused" },
        Name
      >;
      ingestBatch: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          metrics: Array<{
            name: string;
            samples: Array<{
              attributes?: Record<string, string>;
              kind: "gauge" | "counter" | "histogram";
              timestamp: number;
              value: number;
            }>;
            unit?: string;
          }>;
        },
        | { count: number; status: "accepted" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { namespace: string };
        },
        | {
            resources: Array<{
              id: string;
              kind: "gauge" | "counter" | "histogram";
              name: string;
              namespace: string;
              unit: string | null;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      query: FunctionReference<
        "action",
        "internal",
        {
          aggregation: "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
          caller: { holder: string; organization: string };
          connection: string;
          filter?: Record<string, string>;
          from: number;
          groupBy?: Array<string>;
          id: string;
          stepSeconds?: number;
          to: number;
        },
        | {
            series: Array<{
              attributes: Record<string, string>;
              points: Array<{ timestamp: number; value: number }>;
            }>;
            status: "queried";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {};
          connection: string;
          id: string;
        },
        | {
            resource: {
              id: string;
              kind: "gauge" | "counter" | "histogram";
              name: string;
              namespace: string;
              unit: string | null;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
    monitors: {
      create: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          spec: {
            enabled?: boolean;
            message: string;
            name: string;
            namespace: string;
            operator: "gt" | "gte" | "lt" | "lte";
            query:
              | {
                  aggregation:
                    "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                  filter?: Record<string, string>;
                  kind: "metric";
                  metric: string;
                }
              | {
                  filter?: Record<string, string>;
                  kind: "log";
                  search: string;
                  severity?: "debug" | "info" | "warn" | "error" | "fatal";
                }
              | { expression: string; kind: "raw" };
            severity?: "warning" | "critical";
            threshold: number;
            windowSeconds: number;
          };
        },
        | {
            resource: {
              enabled: boolean;
              id: string;
              immutableId: string;
              message: string;
              mutedUntil: number | null;
              name: string;
              namespace: string;
              operator: "gt" | "gte" | "lt" | "lte";
              query:
                | {
                    aggregation:
                      "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                    filter?: Record<string, string>;
                    kind: "metric";
                    metric: string;
                  }
                | {
                    filter?: Record<string, string>;
                    kind: "log";
                    search: string;
                    severity?: "debug" | "info" | "warn" | "error" | "fatal";
                  }
                | { expression: string; kind: "raw" };
              severity: "warning" | "critical";
              state: "ok" | "warn" | "alert" | "noData";
              threshold: number;
              url: string | null;
              windowSeconds: number;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" },
        Name
      >;
      get: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            resource: {
              enabled: boolean;
              id: string;
              immutableId: string;
              message: string;
              mutedUntil: number | null;
              name: string;
              namespace: string;
              operator: "gt" | "gte" | "lt" | "lte";
              query:
                | {
                    aggregation:
                      "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                    filter?: Record<string, string>;
                    kind: "metric";
                    metric: string;
                  }
                | {
                    filter?: Record<string, string>;
                    kind: "log";
                    search: string;
                    severity?: "debug" | "info" | "warn" | "error" | "fatal";
                  }
                | { expression: string; kind: "raw" };
              severity: "warning" | "critical";
              state: "ok" | "warn" | "alert" | "noData";
              threshold: number;
              url: string | null;
              windowSeconds: number;
            };
            status: "found";
          }
        | { status: "missing" }
        | { reason: string; status: "refused" },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          parent: { namespace: string };
        },
        | {
            resources: Array<{
              enabled: boolean;
              id: string;
              immutableId: string;
              message: string;
              mutedUntil: number | null;
              name: string;
              namespace: string;
              operator: "gt" | "gte" | "lt" | "lte";
              query:
                | {
                    aggregation:
                      "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                    filter?: Record<string, string>;
                    kind: "metric";
                    metric: string;
                  }
                | {
                    filter?: Record<string, string>;
                    kind: "log";
                    search: string;
                    severity?: "debug" | "info" | "warn" | "error" | "fatal";
                  }
                | { expression: string; kind: "raw" };
              severity: "warning" | "critical";
              state: "ok" | "warn" | "alert" | "noData";
              threshold: number;
              url: string | null;
              windowSeconds: number;
            }>;
            status: "listed";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      mute: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          reason: string;
          until: number;
        },
        | { mutedUntil: number; silenceId: string; status: "muted" }
        | { reason: string; status: "refused" },
        Name
      >;
      remove: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | { status: "removed" }
        | { status: "missing" }
        | { reason: string; status: "personNeeded"; url: string }
        | { reason: string; status: "refused" },
        Name
      >;
      status: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
        },
        | {
            enabled: boolean;
            lastTriggeredAt: number | null;
            mutedUntil: number | null;
            state: "ok" | "warn" | "alert" | "noData";
            status: "found";
          }
        | { reason: string; status: "refused" },
        Name
      >;
      unmute: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          connection: string;
          id: string;
          silenceId?: string;
        },
        { status: "unmuted" } | { reason: string; status: "refused" },
        Name
      >;
      update: FunctionReference<
        "action",
        "internal",
        {
          caller: { holder: string; organization: string };
          changes: {
            enabled?: boolean;
            message?: string;
            name?: string;
            operator?: "gt" | "gte" | "lt" | "lte";
            query?:
              | {
                  aggregation:
                    "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                  filter?: Record<string, string>;
                  kind: "metric";
                  metric: string;
                }
              | {
                  filter?: Record<string, string>;
                  kind: "log";
                  search: string;
                  severity?: "debug" | "info" | "warn" | "error" | "fatal";
                }
              | { expression: string; kind: "raw" };
            severity?: "warning" | "critical";
            threshold?: number;
            windowSeconds?: number;
          };
          connection: string;
          id: string;
        },
        | {
            resource: {
              enabled: boolean;
              id: string;
              immutableId: string;
              message: string;
              mutedUntil: number | null;
              name: string;
              namespace: string;
              operator: "gt" | "gte" | "lt" | "lte";
              query:
                | {
                    aggregation:
                      "avg" | "sum" | "min" | "max" | "count" | "p95" | "p99";
                    filter?: Record<string, string>;
                    kind: "metric";
                    metric: string;
                  }
                | {
                    filter?: Record<string, string>;
                    kind: "log";
                    search: string;
                    severity?: "debug" | "info" | "warn" | "error" | "fatal";
                  }
                | { expression: string; kind: "raw" };
              severity: "warning" | "critical";
              state: "ok" | "warn" | "alert" | "noData";
              threshold: number;
              url: string | null;
              windowSeconds: number;
            };
            status: "ready";
          }
        | { retryAfterSeconds: number; status: "inProgress" }
        | { reason: string; status: "personNeeded"; url: string }
        | {
            passkeyId?: string;
            reason: string;
            rpId: string;
            status: "passkeyApproval";
            url: string;
          }
        | { reason: string; status: "refused" }
        | { status: "missing" },
        Name
      >;
    };
  };
