import { Option } from "effect";

// RFC 9110 §5.6.7 also permits the older RFC 850 and asctime formats.
const oldDate = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/;
const asciiDate = /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( [1-9]|[12]\d|3[01]) (\d{2}:\d{2}:\d{2}) (\d{4})$/;

function canonicalDate(value: string, receivedAt: number): string {
  if (asciiDate.test(value)) {
    return value.replace(asciiDate, "$1, $3 $2 $5 $4 GMT").replace(",  ", ", 0");
  }
  if (!oldDate.test(value)) return value;
  const limit = new Date(receivedAt);
  limit.setUTCFullYear(limit.getUTCFullYear() + 50);
  const latest = limit.getUTCFullYear();
  const suffix = Number(value.replace(oldDate, "$4"));
  const year = latest - ((latest - suffix) % 100);
  const render = (fullYear: number) => value.replace(oldDate, "$1, $2 $3 " + String(fullYear) + " $5 GMT").replace(/^([A-Z][a-z]{2})[a-z]+,/, "$1,");
  const candidate = render(year);
  return Date.parse(candidate) > limit.getTime() ? render(year - 100) : candidate;
}

/** RFC 9110 §10.2.3. Only the parsed delay can leave the HTTP client. */
export function retryAfterMs(header: string, receivedAt: number): Option.Option<number> {
  const value = header.trim();
  if (/^[0-9]+$/.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isSafeInteger(delay) ? Option.some(delay) : Option.none();
  }
  // Date.parse alone also accepts bare years, decimals, partial dates and non-HTTP formats.
  const canonical = canonicalDate(value, receivedAt);
  const at = Date.parse(canonical);
  if (!Number.isFinite(at) || new Date(at).toUTCString() !== canonical) return Option.none();
  return Option.some(Math.max(0, at - receivedAt));
}
