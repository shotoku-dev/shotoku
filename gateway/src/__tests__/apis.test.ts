import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadApis } from "../apis.js";

const SECRET = "sk_live_do_not_print";
const KEY = { Authorization: `Bearer ${SECRET}` };

let path: string;

beforeEach(async () => {
  path = join(await mkdtemp(join(tmpdir(), "shotoku-gw-apis-")), "apis.json");
});

async function load(content: unknown) {
  await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
  return loadApis(path);
}

const withUrl = (url: unknown) => ({ apis: { stripe: { url, headers: KEY } } });
const withHeaders = (headers: unknown) => ({
  apis: { stripe: { url: "https://api.stripe.com", headers } },
});

describe("loadApis", () => {
  it("reads the APIs, with header names in lower case", async () => {
    const apis = await load({
      apis: {
        stripe: { url: "https://api.stripe.com", headers: KEY },
        internal: { url: "https://intra.test:8443/base/", headers: { "X-Api-Key": "k", Cookie: "s=1" } },
      },
    });

    expect(apis.get("stripe")).toEqual({
      origin: "https://api.stripe.com",
      host: "api.stripe.com",
      basePath: "",
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(apis.get("internal")).toEqual({
      origin: "https://intra.test:8443",
      host: "intra.test:8443",
      basePath: "/base",
      headers: { "x-api-key": "k", cookie: "s=1" },
    });
  });

  it.each(["http://localhost:4000", "http://127.0.0.1:4000"])("allows %s", async (url) => {
    await expect(load(withUrl(url))).resolves.toBeDefined();
  });

  it("refuses a missing file, naming it", async () => {
    await expect(loadApis(path)).rejects.toThrow(/not found.*apis\.json/i);
  });

  it.each([
    ["text that is not JSON", `{ "apis": { "stripe": ${SECRET} } }`],
    ["JSON that is not an object", "[]"],
    ["no apis", {}],
    ["an unknown field", { apis: { stripe: withUrl("https://a.test").apis.stripe }, extra: 1 }],
    ["an empty list of APIs", { apis: {} }],
    ["an API that is not an object", { apis: { stripe: "https://a.test" } }],
    ["a misspelled field", { apis: { stripe: { url: "https://a.test", header: KEY } } }],
    ["an API listed twice", `{"apis":{"a":{"url":"https://a.test","headers":{"k":"v"}},"a":{"url":"https://b.test","headers":{"k":"v"}}}}`],
    ["a name in capitals", { apis: { Stripe: { url: "https://a.test", headers: KEY } } }],
    ["a name with a slash", { apis: { "a/b": { url: "https://a.test", headers: KEY } } }],
    ["an empty name", { apis: { "": { url: "https://a.test", headers: KEY } } }],
    ["no url", withUrl(undefined)],
    ["a url that is not one", withUrl("api.stripe.com")],
    ["plain http", withUrl("http://api.stripe.com")],
    ["plain http to a name that only starts like localhost", withUrl("http://localhost.evil.test")],
    ["another scheme", withUrl("file:///etc/passwd")],
    ["credentials in the url", withUrl(`https://user:${SECRET}@a.test`)],
    ["a query in the url", withUrl(`https://a.test/?key=${SECRET}`)],
    ["a fragment in the url", withUrl("https://a.test/#x")],
    ["a base path that reads two ways", withUrl("https://a.test/v1%2Fadmin")],
    ["no headers", withHeaders(undefined)],
    ["an empty header block", withHeaders({})],
    ["headers that are not an object", withHeaders([SECRET])],
    ["a header name that is not one", withHeaders({ [`Bearer ${SECRET}`]: "x" })],
    ["a header value with a line break", withHeaders({ Authorization: `Bearer ${SECRET}\r\nX-Evil: 1` })],
    ["a header value that is not text", withHeaders({ Authorization: { value: SECRET } })],
    ["a blank header value", withHeaders({ Authorization: "  " })],
    ["the same header twice", withHeaders({ Authorization: SECRET, authorization: SECRET })],
    ["a Host header", withHeaders({ Host: "evil.test" })],
    ["a header Shotoku sets", withHeaders({ "Content-Length": "0" })],
    ["a hop-by-hop header", withHeaders({ Connection: "close" })],
    ["a Shotoku header", withHeaders({ "X-Shotoku-Token": SECRET })],
  ])("refuses %s, without printing a secret", async (_label, content) => {
    const error = await load(content).then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );
    expect(error?.name).toBe("ShotokuError");
    expect(error?.message).toContain("APIs file");
    expect(error?.message).not.toContain(SECRET);
  });
});
