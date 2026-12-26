import { Effect, Layer, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type { MapleAddresses } from "../../../regions";
import { MapleFailure } from "../failure";
import {
  MapleHttp,
  type IMapleHttp,
  type MapleAnswer,
  type MapleApiRequest,
  type MapleAuthRequest,
  type MapleFormRequest,
  type MapleIngestRequest,
} from "./interface";

const TIMEOUT = "20 seconds";

/** An address credentials may be sent to: HTTPS, or `127.0.0.1` where tests serve a local fake. */
export const mayReceiveToken = (address: string): boolean => {
  if (!URL.canParse(address)) return false;
  const url = new URL(address);
  return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1");
};

const joinPath = (base: string, segments: ReadonlyArray<string>): string =>
  `${base}/${segments.map(encodeURIComponent).join("/")}`;

class MapleHttpImpl implements IMapleHttp {
  constructor(
    private readonly client: HttpClient.HttpClient,
    readonly addresses: MapleAddresses,
  ) {}

  *auth({ method, path, apiKey, body }: MapleAuthRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const address = joinPath(this.addresses.api, ["api", "auth", ...path]);
    const base = HttpClientRequest.make(method)(address);
    const withAuth = apiKey === undefined ? base : pipe(base, HttpClientRequest.bearerToken(apiKey));
    const request = body === undefined
      ? withAuth
      : pipe(withAuth, HttpClientRequest.bodyText(JSON.stringify(body), "application/json"));
    return yield* this.send({
      targetAddress: this.addresses.api,
      request,
      named: `${method} /api/auth/${path.join("/")}`,
    });
  }

  *api({ apiKey, method, path, query, body }: MapleApiRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const address = joinPath(this.addresses.api, ["v2", ...path]);
    const base = pipe(
      HttpClientRequest.make(method)(address),
      HttpClientRequest.setUrlParams(query ?? {}),
      HttpClientRequest.bearerToken(apiKey),
    );
    const request = body === undefined
      ? base
      : pipe(base, HttpClientRequest.bodyText(JSON.stringify(body), "application/json"));
    return yield* this.asPerson({ request, named: `${method} /v2/${path.join("/")}` });
  }

  *apiForm({ apiKey, path, form }: MapleFormRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const address = joinPath(this.addresses.api, ["v2", ...path]);
    const request = pipe(
      HttpClientRequest.post(address),
      HttpClientRequest.bearerToken(apiKey),
      HttpClientRequest.bodyUrlParams(form),
    );
    return yield* this.asPerson({ request, named: `POST /v2/${path.join("/")}` });
  }

  *ingest({ sourceSecret, path, body }: MapleIngestRequest): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const address = joinPath(this.addresses.ingest, ["v1", ...path]);
    const request = pipe(
      HttpClientRequest.post(address),
      HttpClientRequest.bearerToken(sourceSecret),
      HttpClientRequest.bodyText(JSON.stringify(body), "application/json"),
    );
    return yield* this.send({
      targetAddress: this.addresses.ingest,
      request,
      named: `POST /v1/${path.join("/")}`,
    });
  }

  /** A call with the sign-in's API key, whose answer says when Maple no longer takes it. */
  private *asPerson(input: { readonly request: HttpClientRequest.HttpClientRequest; readonly named: string }): Effect.fn.Return<MapleAnswer, MapleFailure> {
    const answer = yield* this.send({ ...input, targetAddress: this.addresses.api });
    return { ...answer, refusesSignIn: answer.status === 401 };
  }

  private *send({
    targetAddress,
    request,
    named,
  }: {
    readonly targetAddress: string;
    readonly request: HttpClientRequest.HttpClientRequest;
    readonly named: string;
  }): Effect.fn.Return<MapleAnswer, MapleFailure> {
    if (!mayReceiveToken(targetAddress)) {
      return yield* new MapleFailure({ message: "Maple's address isn't HTTPS, so nothing was sent" });
    }
    const exchange = Effect.gen({ self: this }, function* () {
      const response = yield* this.client.execute(pipe(
        request,
        HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "jive-connector-maple" }),
      ));
      return {
        status: response.status,
        retryAfter: response.headers["retry-after"] ?? null,
        text: yield* response.text,
        refusesSignIn: false,
      };
    });
    return yield* pipe(
      exchange,
      Effect.timeout(TIMEOUT),
      // Drop the transport cause: an HTTP error can serialize headers and bearer credentials.
      Effect.mapError(() => new MapleFailure({ message: `Maple didn't answer ${named}`, code: "mapleUnusable" })),
    );
  }
}

export const mapleHttpLayer = (addresses: MapleAddresses): Layer.Layer<MapleHttp> =>
  pipe(
    Layer.effect(MapleHttp, Effect.map(HttpClient.HttpClient, (client) => new MapleHttpImpl(client, addresses))),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );
