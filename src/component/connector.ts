import { Option } from "effect";
import { connectionOptionsOf, defineConnector } from "jive-abstract-connector";
import { observability } from "jive-resource-provider-observability";
import { mapleIdentity } from "../identity";
import { addressesForRegion, resolveMapleRegion, type MapleRegion } from "../regions";
import type { MapleToken } from "./maple/http/interface";
import { mapleSystem } from "./maple/system";

const PROVIDERS: readonly [typeof observability] = [observability];

const setting = (name: "MAPLE_REGION" | "MAPLE_API_URL" | "MAPLE_APP_URL" | "MAPLE_INGEST_URL"): Option.Option<string> =>
  Option.fromUndefinedOr(process.env[name]);

export const configuredMapleRegion = (): MapleRegion => resolveMapleRegion(setting("MAPLE_REGION"));

const maple = mapleSystem({
  defaultRegion: configuredMapleRegion,
  addressesFor: (region) =>
    addressesForRegion(region, {
      maybeApi: setting("MAPLE_API_URL"),
      maybeApp: setting("MAPLE_APP_URL"),
      maybeIngest: setting("MAPLE_INGEST_URL"),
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
