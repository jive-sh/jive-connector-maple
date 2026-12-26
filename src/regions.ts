import { Option } from "effect";

export type MapleRegion = "us" | "eu";

export interface MapleAddresses {
  readonly api: string;
  readonly app: string;
  readonly ingest: string;
}

export const MAPLE_REGIONS: Readonly<Record<MapleRegion, MapleAddresses>> = {
  us: {
    api: "https://api.maple.dev",
    app: "https://app.maple.dev",
    ingest: "https://ingest.maple.dev",
  },
  eu: {
    api: "https://api.eu.maple.dev",
    app: "https://app.eu.maple.dev",
    ingest: "https://ingest.eu.maple.dev",
  },
};

/** Approved Maple dashboard origins for `defineDeviceSignIn` across US and EU regions. */
export const MAPLE_ORIGINS: ReadonlyArray<string> = [
  MAPLE_REGIONS.us.app,
  MAPLE_REGIONS.eu.app,
];

export const DEFAULT_MAPLE_REGION: MapleRegion = "us";

/** Parses a Maple region name (`"us"` or `"eu"`), returning `None` for unknown values. */
export function parseMapleRegion(raw: string | undefined): Option.Option<MapleRegion> {
  if (raw === undefined || raw.trim() === "") return Option.some(DEFAULT_MAPLE_REGION);
  const normalized = raw.trim().toLowerCase();
  if (normalized === "us" || normalized === "eu") return Option.some(normalized);
  return Option.none();
}

/** Resolves a configured Maple region, defaulting to `"us"` when unset or blank. */
export function resolveMapleRegion(raw: string | undefined): MapleRegion {
  return Option.getOrThrowWith(
    parseMapleRegion(raw),
    () => new Error(`MAPLE_REGION must be "us" or "eu", got "${raw ?? ""}"`),
  );
}

/** Removes any trailing slash so path joining never produces double slashes. */
const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/** Resolves the three Maple hosts for `region`, applying optional per-host overrides (e.g. local test fakes). */
export function addressesForRegion(
  region: MapleRegion,
  overrides?: {
    readonly api?: string | undefined;
    readonly app?: string | undefined;
    readonly ingest?: string | undefined;
  },
): MapleAddresses {
  const base = MAPLE_REGIONS[region];
  return {
    api: stripTrailingSlash(overrides?.api ?? base.api),
    app: stripTrailingSlash(overrides?.app ?? base.app),
    ingest: stripTrailingSlash(overrides?.ingest ?? base.ingest),
  };
}
