import type { IncomingHttpHeaders } from "node:http";

/**
 * Which headers cross the gateway on a keyless call, in both directions. Pure.
 * Header names are in lower case everywhere, as Node gives them.
 */

type Headers = Readonly<Record<string, string | string[]>>;

/** They describe one connection, so they never pass from one to the next. */
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** They make some servers serve another method or path than the one requested. */
const OVERRIDES: ReadonlySet<string> = new Set([
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
  "x-original-url",
  "x-rewrite-url",
]);

/** Many servers read `X_Api_Key` and `X-Api-Key` as one header. */
const plainName = (name: string): string => name.toLowerCase().replaceAll("_", "-");

const isHopByHop = (name: string): boolean => HOP_BY_HOP.has(name) || name.startsWith("proxy-");

/** Set by the gateway for each call, so an APIs file may not set it. */
export function isReservedHeader(header: string): boolean {
  const name = plainName(header);
  return (
    isHopByHop(name) ||
    name.startsWith("x-shotoku-") ||
    ["host", "content-length", "expect"].includes(name)
  );
}

export function overridesRequest(headers: IncomingHttpHeaders): boolean {
  return Object.keys(headers).some((name) => OVERRIDES.has(plainName(name)));
}

/** The token the caller presents, from its own header or as a bearer token. */
export function agentToken(headers: IncomingHttpHeaders): string | undefined {
  const own = headers["x-shotoku-token"];
  if (own !== undefined) return String(own);
  return /^Bearer +(\S+)$/i.exec(headers.authorization ?? "")?.[1];
}

/** Names listed in `Connection`, which are hop-by-hop for this message only. */
function namedByConnection(headers: IncomingHttpHeaders): ReadonlySet<string> {
  const names = (headers.connection ?? "").split(",").map((name) => name.trim().toLowerCase());
  return new Set(names);
}

function keep(headers: IncomingHttpHeaders, isKept: (name: string, value: string) => boolean) {
  const named = namedByConnection(headers);
  const kept: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || named.has(name) || isHopByHop(plainName(name))) continue;
    if (isKept(plainName(name), String(value))) kept[name] = value;
  }
  return kept;
}

/**
 * The caller's headers, without anything that identifies it, then the
 * configured ones. The caller's `Authorization` always goes, even when the
 * token came in the other header: only the configured credentials may be used.
 */
export function headersForApi(
  caller: IncomingHttpHeaders,
  configured: Readonly<Record<string, string>>,
  token: string,
): Headers {
  const replaced = new Set(Object.keys(configured).map(plainName));
  const kept = keep(
    caller,
    (name, value) =>
      !replaced.has(name) &&
      !isReservedHeader(name) &&
      !["authorization", "cookie", "forwarded"].includes(name) &&
      !name.startsWith("x-forwarded-") &&
      !value.includes(token),
  );
  return { ...kept, ...configured };
}

/**
 * The API's response headers, without its cookies: a session cookie opened with
 * the real key would let the agent call the API directly.
 */
export function headersForAgent(api: IncomingHttpHeaders): Headers {
  return keep(api, (name) => name !== "set-cookie");
}
