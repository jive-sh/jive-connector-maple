import { Option } from "effect";
import { connectionOptionsOf, defineConnector } from "jive-abstract-connector";
import { observability } from "jive-resource-provider-observability";
import { defaultMapleRegionFrom, mapleAddressesFrom } from "../core/maple";
import { mapleIdentity } from "../identity";
import type { MapleRegion } from "../regions";
import type { MapleToken } from "./maple/http/interface";
import { mapleSystem } from "./maple/system";

const PROVIDERS: readonly [typeof observability] = [observability];

const setting = (name: "MAPLE_REGION" | "MAPLE_API_URL" | "MAPLE_APP_URL" | "MAPLE_INGEST_URL"): Option.Option<string> =>
  Option.fromUndefinedOr(process.env[name]);

export const configuredMapleRegion = (): MapleRegion => defaultMapleRegionFrom(setting("MAPLE_REGION"));

const maple = mapleSystem({
  defaultRegion: configuredMapleRegion,
  addressesFor: (region) =>
    mapleAddressesFrom(region, {
      maybeApiUrl: setting("MAPLE_API_URL"),
      maybeAppUrl: setting("MAPLE_APP_URL"),
      maybeIngestUrl: setting("MAPLE_INGEST_URL"),
    }),
});

export const startMapleDevice = maple.startDevice;

/** Maple behind `defineConnector`'s ownership and reach checks, which every Convex function here goes through. */
export const connector: ReturnType<typeof defineConnector<typeof PROVIDERS, MapleToken>> = defineConnector({
  providers: PROVIDERS,
  system: maple,
  connectionOptions: connectionOptionsOf(mapleIdentity.signIn),
  requireAccountActivation: () => false,
});
