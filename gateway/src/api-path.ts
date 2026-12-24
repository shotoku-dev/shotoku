/**
 * Reading the address of a keyless call. Pure.
 *
 * The policy decides on the path as text, and the API then reads that text its
 * own way. `/v1/public/..%2Frefunds` matches a rule for `/v1/public/*` and can
 * still end up at `/v1/refunds`. So nothing is cleaned up here: a path that two
 * servers could read differently is refused, and any other is forwarded as is.
 */

export interface ApiTargetPath {
  /** The first segment: which configured API is called. */
  readonly api: string;
  /** The rest of the path, exactly as sent. May be empty. */
  readonly path: string;
  /** The query with its `?`, exactly as sent, or an empty string. */
  readonly search: string;
}

export interface PathProblem {
  readonly problem: string;
}

/**
 * RFC 3986 path characters, without `;`: some servers cut a segment there, so
 * that `..;` becomes a parent segment.
 */
const PATH = /^(?:\/(?:[A-Za-z0-9._~!$&'()*+,=:@-]|%[0-9A-Fa-f]{2})*)*$/;

/** Printable ASCII, without the space and `#`. */
const QUERY = /^[!"$-~]*$/;

const ESCAPE = /%([0-9A-Fa-f]{2})/g;

/** Characters that never need an escape, or that change the path's structure. */
const NEVER_ESCAPED = /[A-Za-z0-9._~\-/\\;\p{Cc}]/u;

/** Why this path could be read two ways, or undefined when it cannot. */
export function pathProblem(path: string): string | undefined {
  if (!PATH.test(path)) return "it contains a character that is not allowed in a path";
  if (path.includes("//")) return "it contains an empty segment";
  if (/%25[0-9A-Fa-f]{2}/.test(path)) return "it is percent-encoded twice";

  for (const [escape, hex = ""] of path.matchAll(ESCAPE)) {
    if (NEVER_ESCAPED.test(String.fromCharCode(Number.parseInt(hex, 16)))) {
      return `it contains ${escape}, which must not be percent-encoded`;
    }
  }

  try {
    const segments = decodeURIComponent(path).split("/");
    if (segments.some((segment) => /^\s*\.{1,2}\s*$/.test(segment))) {
      return "it contains a dot segment";
    }
  } catch {
    return "its percent-encoding is not valid UTF-8";
  }
  return undefined;
}

/** Splits `/stripe/v1/refunds?limit=3` without changing any part of it. */
export function parseApiTarget(target: string): ApiTargetPath | PathProblem {
  const queryStart = target.indexOf("?");
  const fullPath = queryStart === -1 ? target : target.slice(0, queryStart);
  const search = queryStart === -1 ? "" : target.slice(queryStart);

  // An absolute URL is a forward-proxy request, which this mode does not serve.
  if (!fullPath.startsWith("/")) return { problem: "it must start with /<api name>/" };
  const problem = pathProblem(fullPath);
  if (problem !== undefined) return { problem };
  if (!QUERY.test(search)) return { problem: "its query contains a character that is not allowed" };

  const nameEnd = fullPath.indexOf("/", 1);
  return {
    api: nameEnd === -1 ? fullPath.slice(1) : fullPath.slice(1, nameEnd),
    path: nameEnd === -1 ? "" : fullPath.slice(nameEnd),
    search,
  };
}
