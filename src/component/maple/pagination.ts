import { Array as Arr, Effect, Option, type Schema } from "effect";
import type { SystemResolveResult } from "jive-abstract-connector";
import { decoded, succeeded, unexpected, type PAGE_FIELDS } from "./answers";
import { mapleFailed, type MapleFailure } from "./failure";
import { MapleHttp, type MapleToken } from "./http/interface";

export const LIST_LIMIT = 100;
const MAX_LIST_PAGES = 20;

interface MapleList<A> {
  readonly token: MapleToken;
  readonly path: ReadonlyArray<string>;
  readonly schema: Schema.Decoder<Schema.Struct.Type<typeof PAGE_FIELDS> & { readonly data: ReadonlyArray<A> }>;
  readonly doing: string;
}

interface CatalogWindow {
  readonly start_time: string;
  readonly end_time: string;
  readonly service_name: string;
}

type ListMode =
  | { readonly mode: "all" | "firstOrMissing" }
  | { readonly mode: "activeSilences"; readonly filters: { readonly status: "active" } }
  | { readonly mode: "catalog"; readonly filters: CatalogWindow }
  | { readonly mode: "exact"; readonly filters: CatalogWindow & { readonly search: string } };

interface ListRequest<A, B> extends MapleList<A> {
  readonly select: (data: ReadonlyArray<A>) => ReadonlyArray<B>;
}

/** Keep only the requested rows as we go. A partial list cannot establish absence or uniqueness. */
export function* readList<A, B>(request: ListRequest<A, B> & ListMode): Effect.fn.Return<Array<B>, MapleFailure, MapleHttp> {
  const { token, path, schema, doing, select, mode } = request;
  const filters = "filters" in request ? request.filters : {};
  const http = yield* MapleHttp;
  const firstOrMissing = mode === "firstOrMissing";
  const incomplete = (reason: string) => mapleFailed(`Could not finish ${doing} because Maple ${reason}. Retry the request.`);
  const results: Array<B> = [];
  const seen = new Set<string>();
  let maybeCursor = Option.none<string>();
  for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
    const query = {
      ...filters,
      limit: firstOrMissing ? "1" : String(LIST_LIMIT),
      ...Option.match(maybeCursor, { onNone: () => ({}), onSome: (cursor) => ({ cursor }) }),
    };
    const answer = yield* http.read({ apiKey: token.apiKey, path, query });
    if (firstOrMissing && page === 1 && answer.status === 404) return [];
    if (!succeeded(answer)) return yield* unexpected({ answer, doing });
    const body = yield* decoded({ schema, answer, doing });
    for (const item of select(body.data)) results.push(item);
    if (mode === "exact" && results.length > 0) return results;

    // Maple's stop signal is has_more, even if a cursor remains. https://maple.dev/docs/reference/api/#pagination
    if (Option.contains(body.has_more, false)) return results;
    if (Option.isNone(body.has_more)) {
      return yield* Effect.fail(incomplete("did not say whether the list was complete"));
    }
    maybeCursor = Option.filter(body.next_cursor, (cursor) => cursor.trim() !== "");
    if (Option.isNone(maybeCursor)) {
      return yield* Effect.fail(incomplete("indicated more results without a usable cursor"));
    }
    if (seen.has(maybeCursor.value)) {
      return yield* Effect.fail(incomplete("repeated a cursor"));
    }
    if (firstOrMissing && results.length > 0) return results;
    seen.add(maybeCursor.value);
  }
  return yield* Effect.fail(mapleFailed(`Could not finish ${doing} because the list exceeds ${MAX_LIST_PAGES} pages. Contact the connector maintainer.`));
}

interface NamedResource {
  readonly id: string;
  readonly name: string;
  readonly tags: ReadonlyArray<string>;
}

interface NameLookup extends MapleList<NamedResource> {
  readonly tag: string;
  readonly target: string;
}

export function* resolveFromList({ tag, target, ...list }: NameLookup): Effect.fn.Return<SystemResolveResult, MapleFailure, MapleHttp> {
  const ids = yield* readList({
    ...list,
    mode: "all",
    select: (data) => data.filter((row) => row.tags.includes(tag) && (row.id === target || row.name === target)).map((row) => row.id),
  });
  const maybeId = Arr.head(ids);
  if (Option.isNone(maybeId)) return { status: "not_found" };
  if (ids.some((id) => id !== maybeId.value)) {
    return yield* Effect.fail(mapleFailed(`Could not finish ${list.doing} because multiple resources match in this namespace. Use the immutable ID.`));
  }
  return { status: "resolved", immutableId: maybeId.value };
}
