import { Option } from "effect";
import { MAPLE_REGIONS, addressesForRegion, parseMapleRegion, resolveMapleRegion, type MapleAddresses, type MapleRegion } from "../regions";

/**
 * Runtime-neutral Maple core helpers shared by the Convex adapter and the upcoming Cloudflare Dynamic Worker
 * (`jive-abstract-connector#33`). Contains zero `convex/*` imports and reads no environment variables directly.
 */

export const MAPLE_PRODUCTION_REGIONS: readonly [MapleRegion, MapleRegion] = ["us", "eu"] as const;

export interface MapleConfigEnv {
  readonly MAPLE_REGION?: string | undefined;
  readonly MAPLE_API_URL?: string | undefined;
  readonly MAPLE_APP_URL?: string | undefined;
  readonly MAPLE_INGEST_URL?: string | undefined;
}

/** Resolves the configured default Maple region from an explicit env object, defaulting to `"us"` when unset or blank. */
export const defaultMapleRegionFrom = (env: MapleConfigEnv): MapleRegion => resolveMapleRegion(Option.fromUndefinedOr(env.MAPLE_REGION));

/** Parses the configured Maple region from an explicit env object, returning `None` for unknown non-blank region names. */
export const maybeMapleRegionFrom = (env: MapleConfigEnv): Option.Option<MapleRegion> => parseMapleRegion(Option.fromUndefinedOr(env.MAPLE_REGION));

/** Resolves Maple's `api`, `app`, and `ingest` URLs for `region`, applying any explicit per-host overrides from `env`. */
export const mapleAddressesFrom = (region: MapleRegion, env: MapleConfigEnv): MapleAddresses =>
  addressesForRegion(region, {
    maybeApi: Option.fromUndefinedOr(env.MAPLE_API_URL),
    maybeApp: Option.fromUndefinedOr(env.MAPLE_APP_URL),
    maybeIngest: Option.fromUndefinedOr(env.MAPLE_INGEST_URL),
  });

/** Returns the three production hostnames (`api`, `app`, `ingest`) for a single Maple region (`"us"` or `"eu"`). */
export const mapleHostsOf = (region: MapleRegion): readonly [string, string, string] => {
  const addresses = MAPLE_REGIONS[region];
  return [new URL(addresses.api).hostname, new URL(addresses.app).hostname, new URL(addresses.ingest).hostname] as const;
};

/** Returns all six production Maple hostnames across US and EU regions, derived directly from `MAPLE_REGIONS`. */
export const allMapleProductionHosts = (): readonly [string, string, string, string, string, string] => [...mapleHostsOf("us"), ...mapleHostsOf("eu")] as const;

/** Redacts any non-empty secret substrings from a text value before surfacing diagnostics. */
export const scrubMapleSecrets = (text: string, secrets: ReadonlyArray<string>): string => {
  let scrubbed = text;
  for (const secret of secrets) {
    if (secret.length > 0) scrubbed = scrubbed.replaceAll(secret, "[REDACTED]");
  }
  return scrubbed;
};
