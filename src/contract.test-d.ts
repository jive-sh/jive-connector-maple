import type { ConnectorConnectionApi } from "jive-abstract-connector";
import type { ObservabilityComponentApi } from "jive-resource-provider-observability";
import type { ComponentApi } from "./component/_generated/component";

// Compile-time assertions: generated ComponentApi must satisfy both ObservabilityComponentApi
// and ConnectorConnectionApi (including connection.schema).
type _AssertObservability = ComponentApi extends ObservabilityComponentApi ? true : never;
type _AssertConnection = ComponentApi["connection"] extends ConnectorConnectionApi ? true : never;

export const _observabilityContractCheck: _AssertObservability = true;
export const _connectionContractCheck: _AssertConnection = true;
