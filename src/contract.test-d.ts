import type { ConnectorComponentApi, ConnectorConnectionApi } from "jive-abstract-connector";
import type { observability } from "jive-resource-provider-observability";
import type { ComponentApi } from "./component/_generated/component";

// Compile-time assertions: generated ComponentApi must satisfy both ConnectorComponentApi
// for observability and ConnectorConnectionApi (including connection.schema).
type _AssertObservability = ComponentApi extends ConnectorComponentApi<readonly [typeof observability]> ? true : never;
type _AssertConnection = ComponentApi["connection"] extends ConnectorConnectionApi ? true : never;

export const _observabilityContractCheck: _AssertObservability = true;
export const _connectionContractCheck: _AssertConnection = true;
