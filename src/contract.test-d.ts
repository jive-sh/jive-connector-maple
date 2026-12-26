import type { ConnectorConnectionApi } from "jive-abstract-connector";
import type { ObservabilityComponentApi } from "jive-resource-provider-observability";
import type { ComponentApi } from "./component/_generated/component";

// Compile-time assertions: generated ComponentApi must satisfy both ObservabilityComponentApi
// and ConnectorConnectionApi (including connection.schema).
type _AssertObservability<Name extends string | undefined = string | undefined> =
  ComponentApi<Name> extends ObservabilityComponentApi<Name> ? true : never;
type _AssertConnection<Name extends string | undefined = string | undefined> =
  ComponentApi<Name>["connection"] extends ConnectorConnectionApi<Name> ? true : never;

export const _observabilityContractCheck: _AssertObservability = true;
export const _connectionContractCheck: _AssertConnection = true;
