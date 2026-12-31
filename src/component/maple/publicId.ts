import { Option } from "effect";

/**
 * Decodes Maple's v2 Stripe-style public object IDs (`<prefix>_<base58>`) back to the raw internal
 * IDs expected by Maple's web UI routes (`/dashboards/:dashboardId`, `/alerts/rules/:ruleId`).
 *
 * Matches `MapleTechLabs/maple` `packages/domain/src/http/v2/public-id.ts`:
 * - Bitcoin base58 alphabet (no `0`, `O`, `I`, `l`)
 * - 1-byte mode header: `0x01` + 16 UUID bytes -> lowercase hyphenated UUID; `0x02` + UTF-8 bytes -> UTF-8 string
 * - 2048-character upper bound on the base58 body length
 */

/** Prefix values used by Maple's v2 public-ID codec for resources with web UI URLs. */
export type MaplePublicIdPrefix = "dash" | "alrt";

/** Upper bound on the base58 body length accepted by Maple's `decodePublicId`. */
export const MAX_PUBLIC_ID_BODY_LENGTH = 2048;

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_CHUNK_SIZE = 9;
const BASE58_CHUNK_RADIX = 58n ** BigInt(BASE58_CHUNK_SIZE);
const MODE_UUID = 0x01;
const MODE_UTF8 = 0x02;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function base58Decode(input: string): Option.Option<Uint8Array> {
  if (input.length === 0) return Option.some(new Uint8Array(0));

  let zeros = 0;
  while (zeros < input.length && input.charAt(zeros) === "1") zeros += 1;

  let acc = 0n;
  for (let i = zeros; i < input.length; i += BASE58_CHUNK_SIZE) {
    const end = Math.min(i + BASE58_CHUNK_SIZE, input.length);
    let chunk = 0;
    for (let k = i; k < end; k += 1) {
      const digit = ALPHABET.indexOf(input.charAt(k));
      if (digit === -1) return Option.none();
      chunk = chunk * 58 + digit;
    }
    const len = end - i;
    const radix = len === BASE58_CHUNK_SIZE ? BASE58_CHUNK_RADIX : 58n ** BigInt(len);
    acc = acc * radix + BigInt(chunk);
  }

  if (acc === 0n) return Option.some(new Uint8Array(zeros));

  const hex = acc.toString(16);
  const padded = hex.length % 2 === 1 ? `0${hex}` : hex;
  const byteLen = padded.length / 2;
  const out = new Uint8Array(zeros + byteLen);
  for (let i = 0; i < byteLen; i += 1) {
    out[zeros + i] = Number.parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return Option.some(out);
}

function bytesToUuid(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function decodeStrictUtf8(bytes: Uint8Array): Option.Option<string> {
  try {
    return Option.some(UTF8_DECODER.decode(bytes));
  } catch {
    return Option.none();
  }
}

function parseMaplePublicId(prefix: MaplePublicIdPrefix, publicId: string): Option.Option<string> {
  const expectedPrefix = `${prefix}_`;
  if (!publicId.startsWith(expectedPrefix)) return Option.none();
  const body = publicId.slice(expectedPrefix.length);
  if (body.length === 0 || body.length > MAX_PUBLIC_ID_BODY_LENGTH) return Option.none();

  const maybeBytes = base58Decode(body);
  if (Option.isNone(maybeBytes) || maybeBytes.value.length < 2) return Option.none();

  const bytes = maybeBytes.value;
  const maybeMode = Option.fromUndefinedOr(bytes.at(0));
  if (Option.isNone(maybeMode)) return Option.none();

  const idBytes = bytes.subarray(1);
  if (maybeMode.value === MODE_UUID) {
    return idBytes.length === 16 ? Option.some(bytesToUuid(idBytes)) : Option.none();
  }
  if (maybeMode.value === MODE_UTF8) {
    return decodeStrictUtf8(idBytes);
  }
  return Option.none();
}

/**
 * Decodes a Maple v2 public ID (`<prefix>_<base58>`) back to the raw internal ID for Maple web UI
 * URLs, falling back to `publicId` unchanged when unprefixed or invalid.
 */
export function decodeMaplePublicId(prefix: MaplePublicIdPrefix, publicId: string): string {
  return Option.getOrElse(parseMaplePublicId(prefix, publicId), () => publicId);
}
