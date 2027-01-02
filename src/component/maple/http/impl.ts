import { Clock, Effect, Layer, Option, Result, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { MapleAddresses } from "../../../regions";
import { errorDetailOf } from "../answers";
import { mapleFailed, type MapleFailure } from "../failure";
import {
  MapleHttp,
  type IMapleHttp,
  type MapleAnswer,
  type MapleDeviceRequest,
  type MapleFormRequest,
  type MapleIngestRequest,
  type MapleReadRequest,
  type MapleSendRequest,
  type MapleSessionRequest,
} from "./interface";
import { retryAfterMs } from "./retryAfter";

const TIMEOUT = "20 seconds";

/** An address credentials may be sent to: HTTPS, or `127.0.0.1` where tests serve a local fake. */
export const mayReceiveToken = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1");
};

const joinPath = (base: string, segments: ReadonlyArray<string>): string => `${base}/${segments.map(encodeURIComponent).join("/")}`;

const jsonBody = (body: unknown) => HttpClientRequest.bodyText(JSON.stringify(body), "application/json");

interface NamedRequest {
  readonly request: HttpClientRequest.HttpClientRequest;
  /** The call as a failure names it, without anything a caller sent. */
  readonly named: string;
}

class MapleHttpImpl implements IMapleHttp {
  constructor(
    private readonly client: HttpClient.HttpClient,
    readonly addresses: MapleAddresses,
    private readonly secrets: ReadonlyArray<string>,
  ) {}

  *device({ path, body }: MapleDeviceRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    return yield* this.exchange({
      targetAddress: this.addresses.api,
      request: pipe(HttpClientRequest.post(joinPath(this.addresses.api, ["api", "auth", ...path])), jsonBody(body)),
      named: `POST /api/auth/${path.join("/")}`,
    });
  }

  *session({ method, path, apiKey }: MapleSessionRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    return yield* this.exchange({
      targetAddress: this.addresses.api,
      request: pipe(HttpClientRequest.make(method)(joinPath(this.addresses.api, ["api", "auth", ...path])), HttpClientRequest.bearerToken(apiKey)),
      named: `${method} /api/auth/${path.join("/")}`,
    });
  }

  *read({ apiKey, path, query }: MapleReadRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const request = pipe(
      HttpClientRequest.get(joinPath(this.addresses.api, ["v2", ...path])),
      HttpClientRequest.setUrlParams(query),
      HttpClientRequest.bearerToken(apiKey),
    );
    return yield* this.asPerson({ request, named: `GET /v2/${path.join("/")}` });
  }

  *send({ apiKey, method, path, maybeBody }: MapleSendRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const base = pipe(HttpClientRequest.make(method)(joinPath(this.addresses.api, ["v2", ...path])), HttpClientRequest.bearerToken(apiKey));
    const request = Option.match(maybeBody, { onNone: () => base, onSome: (body) => jsonBody(body)(base) });
    return yield* this.asPerson({ request, named: `${method} /v2/${path.join("/")}` });
  }

  *sendForm({ apiKey, path, form }: MapleFormRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const address = joinPath(this.addresses.api, ["v2", ...path]);
    const request = pipe(HttpClientRequest.post(address), HttpClientRequest.bearerToken(apiKey), HttpClientRequest.bodyUrlParams(form));
    return yield* this.asPerson({ request, named: `POST /v2/${path.join("/")}` });
  }

  *ingest({ sourceSecret, path, body }: MapleIngestRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const address = joinPath(this.addresses.ingest, ["v1", ...path]);
    const request = pipe(HttpClientRequest.post(address), HttpClientRequest.bearerToken(sourceSecret), jsonBody(body));
    return yield* this.exchange({
      targetAddress: this.addresses.ingest,
      request,
      named: `POST /v1/${path.join("/")}`,
    });
  }

  /** A call with the sign-in's API key, whose answer says when Maple no longer takes it. */
  private *asPerson(input: NamedRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const answer = yield* this.exchange({ ...input, targetAddress: this.addresses.api });
    return { ...answer, refusesSignIn: answer.status === 401 };
  }

  private *exchange({ targetAddress, request, named }: NamedRequest & { readonly targetAddress: string }): Effect.fn.Return<MapleAnswer, MapleFailure> {
    if (!mayReceiveToken(targetAddress)) {
      return yield* mapleFailed("Maple's address isn't HTTPS, so nothing was sent");
    }
    // A body failure or timeout cannot undo a status already received on this request.
    let maybeFailure = Option.none<MapleAnswer>();
    const exchange = Effect.gen({ self: this }, function* () {
      const response = yield* this.client.execute(
        pipe(request, HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "jive-connector-maple" })),
      );
      const receivedAt = yield* Clock.currentTimeMillis;
      const ok = response.status >= 200 && response.status < 300;
      const maybeRetryAfterMs =
        response.status === 429
          ? Option.flatMap(Option.fromUndefinedOr(response.headers["retry-after"]), (header) => retryAfterMs(header, receivedAt))
          : Option.none<number>();
      const answer: MapleAnswer = {
        status: response.status,
        maybeRetryAfterMs,
        maybeErrorDetail: Option.none(),
        text: "",
        refusesSignIn: false,
      };
      if (!ok) maybeFailure = Option.some(answer);
      const text = yield* response.text;
      if (ok) return { ...answer, text };
      return this.secrets.length > 0 ? { ...answer, maybeErrorDetail: errorDetailOf({ text }, this.secrets) } : answer;
    });
    const result = yield* Effect.result(Effect.timeout(exchange, TIMEOUT));
    if (Result.isSuccess(result)) return result.success;
    if (Option.isSome(maybeFailure)) return maybeFailure.value;
    // Drop the transport cause: an HTTP error can serialize headers and bearer credentials.
    return yield* mapleFailed(`Maple didn't answer ${named}`, Option.some("mapleUnusable"));
  }
}

export const mapleHttpLayer = (addresses: MapleAddresses, secrets: ReadonlyArray<string>): Layer.Layer<MapleHttp> =>
  pipe(
    Layer.effect(
      MapleHttp,
      Effect.map(HttpClient.HttpClient, (client) => new MapleHttpImpl(client, addresses, secrets)),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );
