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

/** Parses a Maple region name (`"us"` or `"eu"`), `"us"` when unset or blank, returning `None` for unknown values. */
export function parseMapleRegion(maybeRaw: Option.Option<string>): Option.Option<MapleRegion> {
  const maybeNamed = Option.filter(maybeRaw, (raw) => raw.trim() !== "");
  if (Option.isNone(maybeNamed)) return Option.some(DEFAULT_MAPLE_REGION);
  const normalized = maybeNamed.value.trim().toLowerCase();
  if (normalized === "us" || normalized === "eu") return Option.some(normalized);
  return Option.none();
}

/** Resolves a configured Maple region, defaulting to `"us"` when unset or blank. */
export function resolveMapleRegion(maybeRaw: Option.Option<string>): MapleRegion {
  return Option.getOrThrowWith(
    parseMapleRegion(maybeRaw),
    () => new Error(`MAPLE_REGION must be "us" or "eu", got "${Option.getOrElse(maybeRaw, () => "")}"`),
  );
}

/** Removes any trailing slash so path joining never produces double slashes. */
const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/** Addresses used in place of a region's own (e.g. local test fakes). */
export interface MapleAddressOverrides {
  readonly maybeApi: Option.Option<string>;
  readonly maybeApp: Option.Option<string>;
  readonly maybeIngest: Option.Option<string>;
}

/** Resolves the three Maple hosts for `region`, applying the per-host overrides. */
export function addressesForRegion(region: MapleRegion, { maybeApi, maybeApp, maybeIngest }: MapleAddressOverrides): MapleAddresses {
  const base = MAPLE_REGIONS[region];
  return {
    api: stripTrailingSlash(Option.getOrElse(maybeApi, () => base.api)),
    app: stripTrailingSlash(Option.getOrElse(maybeApp, () => base.app)),
    ingest: stripTrailingSlash(Option.getOrElse(maybeIngest, () => base.ingest)),
  };
}
