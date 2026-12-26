import { defineConnector } from "jive-abstract-connector";
import { observability } from "jive-resource-provider-observability";
import { addressesForRegion, resolveMapleRegion, type MapleRegion } from "../regions";
import type { MapleToken } from "./maple/http/interface";
import { mapleSystem } from "./maple/system";

const PROVIDERS: readonly [typeof observability] = [observability];

export const configuredMapleRegion = (): MapleRegion => resolveMapleRegion(process.env["MAPLE_REGION"]);

const maple = mapleSystem({
  defaultRegion: configuredMapleRegion,
  addressesFor: (region) =>
    addressesForRegion(region, {
      api: process.env["MAPLE_API_URL"],
      app: process.env["MAPLE_APP_URL"],
      ingest: process.env["MAPLE_INGEST_URL"],
    }),
});

export const startMapleDevice = maple.startDevice;

/** Maple behind `defineConnector`'s grant and reach checks, which every Convex function here goes through. */
export const connector: ReturnType<typeof defineConnector<typeof PROVIDERS, MapleToken>> = defineConnector({
  providers: PROVIDERS,
  system: maple,
  requireAccountActivation: () => false,
});
