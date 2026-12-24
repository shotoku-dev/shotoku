/**
 * Reading the fields of a keyless call's body, so a policy can check an amount.
 * Pure.
 *
 * The danger is a body that Shotoku and the API read differently: `amount=5`
 * for the policy, `amount=1000` for the API. Languages disagree on repeated
 * keys, on their case, on separators. So a body with more than one reading
 * gives no arguments at all, and the call is refused where the policy needs them.
 */

export interface BodyReading {
  /** Top-level field names, for the audit trail. Never values. */
  readonly fields: readonly string[];
  /** The fields with their values, when there is only one way to read them. */
  readonly arguments?: Readonly<Record<string, unknown>>;
}

const UNREADABLE: BodyReading = { fields: [] };

const JSON_TYPE = /^application\/(?:[\w.-]+\+)?json$/;
const FORM_TYPE = "application/x-www-form-urlencoded";

/** Control characters, halves of surrogate pairs, and bytes that did not decode. */
const UNCLEAR = /[\p{Cc}\p{Cs}\ufffd]/u;

/** Go, .NET and others match field names whatever their case. */
const foldCase = (name: string): string => name.toUpperCase().toLowerCase();

/** PHP reads `a.b`, `a b` and `a[b` as `a_b`. */
export const canonicalName = (name: string): string =>
  foldCase(name.trim()).replace(/[^\p{L}\p{N}]+/gu, "_");

/** `amount` for `amount[value]`. */
const parentName = (name: string): string => canonicalName(name.split("[", 1)[0] ?? "");

/**
 * True when one object of this (valid) JSON text has a key twice, or a key that
 * parsers do not agree on. `JSON.parse` keeps the last of two equal keys and
 * says nothing, so the text itself is scanned.
 */
export function hasUnclearKey(json: string): boolean {
  const colon = /\s*:/y;
  const openObjects: Set<string>[] = [];

  for (let i = 0; i < json.length; i += 1) {
    const char = json[i];
    if (char === "{" || char === "[") openObjects.push(new Set());
    else if (char === "}" || char === "]") openObjects.pop();
    else if (char === '"') {
      const start = i;
      i += 1;
      while (json[i] !== '"') i += json[i] === "\\" ? 2 : 1;

      colon.lastIndex = i + 1;
      if (!colon.test(json)) continue; // A value, not a key.

      const key = foldCase(JSON.parse(json.slice(start, i + 1)) as string);
      const keys = openObjects.at(-1);
      if (UNCLEAR.test(key) || keys?.has(key)) return true;
      keys?.add(key);
    }
  }
  return false;
}

function hasUnclearName(names: readonly string[]): boolean {
  const seen = new Set(names.map(canonicalName));
  return (
    seen.size !== names.length ||
    names.some(
      (name) => UNCLEAR.test(name) || (name.includes("[") && seen.has(parentName(name))),
    )
  );
}

/** Decoded parameter names of a query string. */
export function parameterNames(search: string): readonly string[] {
  return search
    .replace(/^\?/, "")
    .split(/[&;]/)
    .filter((pair) => pair !== "")
    .map((pair) => [...new URLSearchParams(`&${pair}`).keys()][0] ?? "");
}

function readJson(text: string): BodyReading {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return UNREADABLE;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return UNREADABLE;

  const fields = Object.keys(value);
  return hasUnclearKey(text)
    ? { fields }
    : { fields, arguments: value as Readonly<Record<string, unknown>> };
}

function readForm(text: string): BodyReading {
  // JSON sent without its content type (curl's default is a form), a broken
  // escape, or plain text: names read from it could be anything, even values.
  const pairs = text.split("&").filter((pair) => pair !== "");
  if (/^\s*[{[]/.test(text) || /%(?![0-9A-Fa-f]{2})/.test(text)) return UNREADABLE;
  if (pairs.some((pair) => !pair.includes("="))) return UNREADABLE;

  // The `&` keeps a leading `?`, which URLSearchParams would drop and an API not.
  const entries = [...new URLSearchParams(`&${text}`)];
  const fields = entries.map(([name]) => name);
  // Older servers also split on `;`.
  return text.includes(";") || hasUnclearName(fields)
    ? { fields }
    : { fields, arguments: Object.fromEntries(entries) };
}

/**
 * Reads a body the way its content type says. `queryNames` matters because many
 * frameworks merge the query and the body: a field present in both has two values.
 */
export function readApiBody(
  body: Buffer,
  contentType: string | undefined,
  queryNames: readonly string[],
): BodyReading {
  const [type = "", ...parameters] = (contentType ?? "")
    .toLowerCase()
    .split(";")
    .map((part) => part.trim());
  if (parameters.some((parameter) => !/^charset="?utf-8"?$/.test(parameter))) return UNREADABLE;

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return UNREADABLE;
  }

  const reading = JSON_TYPE.test(type)
    ? readJson(text)
    : type === FORM_TYPE
      ? readForm(text)
      : UNREADABLE;

  const inQuery = new Set(queryNames.map(parentName));
  return reading.fields.some((field) => inQuery.has(parentName(field)))
    ? { fields: reading.fields }
    : reading;
}
