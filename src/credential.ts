import { Option } from "effect";

/** One checked box on the connector's page: one resource type of one provider. */
export interface RequestedResource {
  readonly provider: string;
  readonly resourceType: string;
}

export type MapleResourceKey = "observability/metric" | "observability/monitor" | "observability/log" | "observability/dashboard";

/** Maple session permissions required for each observability resource type. */
export const PERMISSIONS_BY_RESOURCE: Readonly<Record<MapleResourceKey, ReadonlyArray<string>>> = {
  "observability/metric": ["telemetry:read", "sources:manage"],
  "observability/monitor": ["telemetry:read", "alerts:manage"],
  "observability/log": ["telemetry:read", "sources:manage"],
  "observability/dashboard": ["telemetry:read", "dashboards:edit"],
};

const ABILITIES: Readonly<Record<MapleResourceKey, string>> = {
  "observability/metric": "read metrics and create one private Maple OTLP source to ingest metrics",
  "observability/monitor": "read, create, update, delete, mute, and unmute alert rules",
  "observability/log": "read log streams and create one private Maple OTLP source to ingest logs",
  "observability/dashboard": "read, create, update, and delete saved dashboards",
};

const ORDER: ReadonlyArray<MapleResourceKey> = ["observability/metric", "observability/monitor", "observability/log", "observability/dashboard"];

/** The resource types a legacy connection stored without an explicit requested list serves. */
export const LEGACY_RESOURCES: ReadonlyArray<RequestedResource> = [
  { provider: "observability", resourceType: "metric" },
  { provider: "observability", resourceType: "monitor" },
  { provider: "observability", resourceType: "log" },
];

const keyOf = ({ provider, resourceType }: RequestedResource): string => `${provider}/${resourceType}`;

const refOf = (key: MapleResourceKey): RequestedResource => {
  const [provider = "", resourceType = ""] = key.split("/");
  return { provider, resourceType };
};

/** Whether any requested resource requires a managed Maple OTLP ingest source. */
export function needsIngestSource(requested: ReadonlyArray<RequestedResource>): boolean {
  return requested.some(({ provider, resourceType }) => provider === "observability" && (resourceType === "metric" || resourceType === "log"));
}

/**
 * The narrowest Maple permission set covering the checked resource types, plus a plain-English
 * warning of everything the signed-in session lets Jive do on the Maple organization.
 */
export function credentialFor({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }) {
  const keys = new Set(requested.map(keyOf));
  const chosen = ORDER.filter((key) => keys.has(key));
  const scopes = [...new Set(chosen.flatMap((key) => PERMISSIONS_BY_RESOURCE[key]))];
  return {
    request: { scopes, parameters: {} },
    warning:
      chosen.length === 0
        ? "This Maple sign-in lets Jive do nothing: no observability resource is checked."
        : `This Maple sign-in lets Jive ${chosen.map((key) => ABILITIES[key]).join("; ")}. Credentials stay sealed on your organization's Convex server and are never vended to CI runners.`,
  };
}

/**
 * The resource types a Maple session's permissions cover, read from `/api/auth/session` (never copied from `requested`).
 * Namespace-limited custom roles cannot access Maple telemetry REST APIs, so they cover nothing.
 */
export function resourcesCoveredBy(input: {
  readonly permissions: ReadonlyArray<string>;
  /** The namespaces a custom role is limited to; none for a role that isn't. */
  readonly maybeNamespaces: Option.Option<ReadonlyArray<string>>;
  readonly hasIngestSource: boolean;
}): ReadonlyArray<RequestedResource> {
  if (Option.isSome(input.maybeNamespaces)) return [];
  const granted = new Set(input.permissions);
  const covered: Array<RequestedResource> = [];
  for (const key of ORDER) {
    const required = PERMISSIONS_BY_RESOURCE[key];
    if (!required.every((permission) => granted.has(permission))) continue;
    if ((key === "observability/metric" || key === "observability/log") && !input.hasIngestSource) continue;
    covered.push(refOf(key));
  }
  return covered;
}
