import { Context, type Effect, type Option } from "effect";
import type { MapleAddresses, MapleRegion } from "../../../regions";
import type { MapleFailure } from "../failure";

/** The sealed Maple credentials stored inside this component: CLI API key plus optional managed OTLP source. */
export interface MapleToken {
  readonly region: MapleRegion;
  readonly apiKey: string;
  readonly maybeSourceId: Option.Option<string>;
  readonly maybeSourceSecret: Option.Option<string>;
}

/** A `GET /v2/*` REST call authenticated with the sealed Maple CLI API key. */
export interface MapleReadRequest {
  readonly apiKey: string;
  readonly path: ReadonlyArray<string>;
  readonly query: Readonly<Record<string, string>>;
}

/** Any other `/v2/*` REST call authenticated with the sealed Maple CLI API key. */
export interface MapleSendRequest {
  readonly apiKey: string;
  readonly method: "POST" | "PATCH" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly maybeBody: Option.Option<unknown>;
}

/** A `/v2/*` form-encoded call (used for Prometheus `query_range`). */
export interface MapleFormRequest {
  readonly apiKey: string;
  readonly path: ReadonlyArray<string>;
  readonly form: Readonly<Record<string, string>>;
}

/** A `POST /api/auth/*` camelCase JSON call of the device sign-in, made before there is an API key. */
export interface MapleDeviceRequest {
  readonly path: ReadonlyArray<string>;
  readonly body: unknown;
}

/** An `/api/auth/*` call on the session an API key is for: inspecting it, or revoking it. */
export interface MapleSessionRequest {
  readonly method: "GET" | "DELETE";
  readonly path: ReadonlyArray<string>;
  readonly apiKey: string;
}

/** An OTLP/HTTP JSON ingest request to `{ingestUrl}/v1/*` authenticated with the managed source secret. */
export interface MapleIngestRequest {
  readonly sourceSecret: string;
  readonly path: ReadonlyArray<string>;
  readonly body: unknown;
}

export interface MapleAnswer {
  readonly status: number;
  readonly maybeRetryAfterMs: Option.Option<number>;
  readonly maybeErrorDetail: Option.Option<string>;
  /** Successful responses only. Error bodies stay inside the HTTP client. */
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
  device(request: MapleDeviceRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  session(request: MapleSessionRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  read(request: MapleReadRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  send(request: MapleSendRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  sendForm(request: MapleFormRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
  ingest(request: MapleIngestRequest): Effect.fn.Return<MapleAnswer, MapleFailure>;
}

export class MapleHttp extends Context.Service<MapleHttp, IMapleHttp>()("MapleHttp") {}
