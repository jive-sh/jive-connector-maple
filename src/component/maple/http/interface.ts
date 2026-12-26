import { Context, type Effect } from "effect";
import type { MapleAddresses, MapleRegion } from "../../../regions";
import type { MapleFailure } from "../failure";

/** The sealed Maple credentials stored inside this component: CLI API key plus optional managed OTLP source. */
export interface MapleToken {
  readonly region: MapleRegion;
  readonly apiKey: string;
  readonly sourceId: string | null;
  readonly sourceSecret: string | null;
}

/** A `/v2/*` REST call authenticated with the sealed Maple CLI API key. */
export interface MapleApiRequest {
  readonly apiKey: string;
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

/** A `/v2/*` form-encoded call (used for Prometheus `query_range`). */
export interface MapleFormRequest {
  readonly apiKey: string;
  readonly path: ReadonlyArray<string>;
  readonly form: Readonly<Record<string, string>>;
}

/** A `/api/auth/*` camelCase JSON call (device auth start/poll, session inspect, session revoke). */
export interface MapleAuthRequest {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly apiKey?: string;
  readonly body?: unknown;
}

/** An OTLP/HTTP JSON ingest request to `{ingestUrl}/v1/*` authenticated with the managed source secret. */
export interface MapleIngestRequest {
  readonly sourceSecret: string;
  readonly path: ReadonlyArray<string>;
  readonly body: unknown;
}

export interface MapleAnswer {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly text: string;
  /** Maple no longer takes the API key the call was made with. */
  readonly refusesSignIn: boolean;
}

/**
 * Maple's REST, CLI auth, and OTLP ingest endpoints over HTTPS (or `127.0.0.1` in local tests).
 * Redirects are never followed so credentials reach only the host the request names.
 */
export interface IMapleHttp {
  readonly addresses: MapleAddresses;
  auth(request: MapleAuthRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  api(request: MapleApiRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  apiForm(request: MapleFormRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  ingest(request: MapleIngestRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
}

export class MapleHttp extends Context.Service<MapleHttp, IMapleHttp>()("MapleHttp") {}
