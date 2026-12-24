import { describe, it, expect } from "vitest";
import { parseApiTarget, pathProblem } from "../api-path.js";

describe("pathProblem", () => {
  it.each([
    "/v1/refunds",
    "/v1/refunds/",
    "/v1/models/gemini:generate",
    "/v1/customers/a%40b.com",
    "/v1/files/caf%C3%A9%20menu",
    "/v1/...",
    "/v1/100%25",
    "",
  ])("accepts %j", (path) => {
    expect(pathProblem(path)).toBeUndefined();
  });

  it.each([
    ["an empty segment", "/v1//refunds"],
    ["a leading empty segment", "//evil.test/v1"],
    ["a backslash", "/v1\\refunds"],
    ["a dot segment", "/v1/./refunds"],
    ["a parent segment", "/v1/public/../refunds"],
    ["a trailing parent segment", "/v1/public/.."],
    ["a parent segment padded with a space", "/v1/public/..%20/refunds"],
    ["a matrix parameter, which hides a parent segment", "/v1/public/..;/refunds"],
    ["an encoded semicolon", "/v1/public/..%3B/refunds"],
    ["an encoded slash", "/v1/public%2Frefunds"],
    ["an encoded slash, lower case", "/v1/public%2frefunds"],
    ["an encoded backslash", "/v1/public%5Crefunds"],
    ["an encoded dot", "/v1/public/%2E%2E/refunds"],
    ["an encoded letter", "/v1/%72efunds"],
    ["an encoded digit", "/v%31/refunds"],
    ["an encoded dash", "/v1/pay%2Dout"],
    ["an encoded tilde", "/v1/%7Eme"],
    ["a double encoding", "/v1/public/%252E%252E/refunds"],
    ["an encoded NUL", "/v1/refunds%00.json"],
    ["an encoded newline", "/v1/refunds%0A"],
    ["an encoded DEL", "/v1/refunds%7F"],
    ["an incomplete escape", "/v1/refunds%2"],
    ["an escape that is not hexadecimal", "/v1/%zz"],
    ["an overlong UTF-8 dot", "/v1/%C0%AE%C0%AE/refunds"],
    ["a truncated UTF-8 sequence", "/v1/%C3"],
    ["a raw control character", "/v1/refunds\u0001"],
    ["a raw newline", "/v1/refunds\n"],
    ["a raw space", "/v1/re funds"],
    ["a fragment", "/v1/refunds#x"],
    ["a character outside ASCII", "/v1/café"],
    ["no leading slash", "v1/refunds"],
  ])("refuses %s", (_label, path) => {
    expect(pathProblem(path)).toEqual(expect.any(String));
  });

  it("stays fast on a very long path", () => {
    const started = performance.now();
    pathProblem(`${"/a".repeat(200_000)}\\`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("parseApiTarget", () => {
  it("splits the API name, the path and the query, and changes none of them", () => {
    expect(parseApiTarget("/stripe/v1/refunds?expand[]=charge&a=%2F..")).toEqual({
      api: "stripe",
      path: "/v1/refunds",
      search: "?expand[]=charge&a=%2F..",
    });
    expect(parseApiTarget("/stripe")).toEqual({ api: "stripe", path: "", search: "" });
    expect(parseApiTarget("/stripe/?")).toEqual({ api: "stripe", path: "/", search: "?" });
  });

  it.each([
    ["a proxy-style absolute URL", "http://api.stripe.com/v1/refunds"],
    ["an absolute URL naming this gateway", "http://127.0.0.1:8788/stripe/v1/refunds"],
    ["a network-path reference", "//api.stripe.com/v1/refunds"],
    ["the asterisk form", "*"],
    ["an empty target", ""],
    ["a dot segment before the API name", "/x/../stripe/v1/refunds"],
    ["a fragment in the query", "/stripe/v1/refunds?a=1#b"],
    ["a control character in the query", "/stripe/v1/refunds?a=\u0001"],
    ["a character outside ASCII in the query", "/stripe/v1/refunds?a=é"],
  ])("refuses %s", (_label, target) => {
    expect(parseApiTarget(target)).toEqual({ problem: expect.any(String) });
  });
});
