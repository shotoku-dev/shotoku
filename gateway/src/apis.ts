import { readFile } from "node:fs/promises";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { ShotokuError, errorCode } from "@shotoku/core";
import { hasUnclearKey } from "./api-body.js";
import { isReservedHeader } from "./api-headers.js";
import { pathProblem } from "./api-path.js";

/**
 * The APIs whose keys the gateway holds, from the file SHOTOKU_GATEWAY_APIS
 * names. I/O module: reads that file, once, at boot.
 *
 * No message here repeats a header, or the text around a JSON error: both are
 * where the keys are.
 */

/** One API the gateway holds the key of. */
export interface ApiTarget {
  /** Scheme, host and port: `https://api.stripe.com`. */
  readonly origin: string;
  /** Host, with the port when it is not the default one. Starts the resource. */
  readonly host: string;
  /** Put in front of every path. Empty, or `/base` without a trailing slash. */
  readonly basePath: string;
  /** Lower-case names. The values are secrets: never print or return them. */
  readonly headers: Readonly<Record<string, string>>;
}

/** The same shape as an agent name, so it is always one plain path segment. */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The record's fields, if it has all of these and no other. */
function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function isValidHeader(name: string, value: unknown): value is string {
  try {
    validateHeaderName(name);
    if (typeof value !== "string" || !value.trim()) return false;
    validateHeaderValue(name, value);
    return true;
  } catch {
    return false;
  }
}

export async function loadApis(path: string): Promise<ReadonlyMap<string, ApiTarget>> {
  const invalid = (what: string): ShotokuError =>
    new ShotokuError("config_invalid", `The APIs file "${path}" is not usable: ${what}.`);

  function parseUrl(name: string, value: unknown): URL {
    let url: URL;
    try {
      url = new URL(String(value));
    } catch {
      throw invalid(`the url of "${name}" is not a URL`);
    }
    const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
    if (url.protocol !== "https:" && !local) {
      throw invalid(`the url of "${name}" must use https (http is only for localhost)`);
    }
    if (url.username || url.password || url.search || url.hash) {
      throw invalid(`the url of "${name}" must be a host and an optional path, nothing else`);
    }
    if (pathProblem(url.pathname) !== undefined) {
      throw invalid(`the path in the url of "${name}" can be read two ways`);
    }
    return url;
  }

  function parseHeaders(name: string, value: unknown): Readonly<Record<string, string>> {
    if (!isRecord(value) || Object.keys(value).length === 0) {
      throw invalid(`"${name}" needs at least one header, the one that carries its key`);
    }
    const headers: Record<string, string> = {};
    for (const [index, [header, content]] of Object.entries(value).entries()) {
      // By position, not by name: a key pasted in the wrong place is a name.
      const label = `header ${index + 1} of "${name}"`;
      if (!isValidHeader(header, content)) throw invalid(`${label} is not a valid name and value`);
      if (isReservedHeader(header)) throw invalid(`${label} is one the gateway sets itself`);
      headers[header.toLowerCase()] = content;
    }
    return headers;
  }

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw new ShotokuError(
      "config_invalid",
      errorCode(error) === "ENOENT"
        ? `APIs file not found at "${path}".`
        : `The APIs file "${path}" could not be read (${errorCode(error) ?? "unknown error"}).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid("it is not valid JSON");
  }
  // Whatever the case, so this also covers one header written two ways.
  if (hasUnclearKey(raw)) throw invalid("a name appears twice in the same block");
  if (!hasExactly(parsed, ["apis"]) || !isRecord(parsed["apis"])) {
    throw invalid('it must contain one object, "apis"');
  }

  const apis = new Map<string, ApiTarget>();
  for (const [name, entry] of Object.entries(parsed["apis"])) {
    if (!NAME.test(name)) {
      throw invalid(`"${name}" is not a valid API name (lowercase letters, digits and dashes)`);
    }
    if (!hasExactly(entry, ["url", "headers"])) {
      throw invalid(`"${name}" must have a url and headers, and nothing else`);
    }
    const url = parseUrl(name, entry["url"]);
    apis.set(name, {
      origin: url.origin,
      host: url.host,
      basePath: url.pathname.replace(/\/$/, ""),
      headers: parseHeaders(name, entry["headers"]),
    });
  }
  if (apis.size === 0) throw invalid('"apis" is empty');
  return apis;
}
