import { describe, it, expect } from "vitest";
import {
  agentToken,
  headersForAgent,
  headersForApi,
  isReservedHeader,
  overridesRequest,
} from "../api-headers.js";

const TOKEN = "shk_agent";

describe("agentToken", () => {
  it("reads the bearer token, or the header of its own, which wins", () => {
    expect(agentToken({ authorization: `Bearer ${TOKEN}` })).toBe(TOKEN);
    expect(agentToken({ authorization: `bearer ${TOKEN}` })).toBe(TOKEN);
    expect(agentToken({ "x-shotoku-token": TOKEN })).toBe(TOKEN);
    expect(agentToken({ "x-shotoku-token": TOKEN, authorization: "Bearer other" })).toBe(TOKEN);
  });

  it("reads nothing from another scheme", () => {
    expect(agentToken({})).toBeUndefined();
    expect(agentToken({ authorization: `Basic ${TOKEN}` })).toBeUndefined();
    expect(agentToken({ authorization: TOKEN })).toBeUndefined();
  });
});

describe("headersForApi", () => {
  const configured = { authorization: "Bearer real", "x-api-key": "real" };

  it("keeps ordinary headers and adds the configured ones", () => {
    expect(
      headersForApi({ accept: "text/html", "idempotency-key": "k1" }, configured, TOKEN),
    ).toEqual({ accept: "text/html", "idempotency-key": "k1", ...configured });
  });

  it("replaces the caller's headers of the same name", () => {
    expect(headersForApi({ "x-api-key": "mine" }, configured, TOKEN)).toEqual(configured);
    expect(headersForApi({ x_api_key: "mine" }, configured, TOKEN)).toEqual(configured);
  });

  it.each([
    "authorization",
    "x-shotoku-token",
    "x-shotoku-actor",
    "x-shotoku-anything",
    "x_shotoku_token",
    "host",
    "cookie",
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "expect",
    "content-length",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
  ])("drops the caller's %s", (name) => {
    expect(headersForApi({ [name]: "x" }, { "x-api-key": "real" }, TOKEN)).toEqual({
      "x-api-key": "real",
    });
  });

  it("drops the headers that Connection names", () => {
    expect(
      headersForApi({ connection: "close, X-Private", "x-private": "1", accept: "*/*" }, {}, TOKEN),
    ).toEqual({ accept: "*/*" });
  });

  it("drops any other header that carries the agent's token", () => {
    expect(headersForApi({ "x-copy": `t=${TOKEN}`, accept: "*/*" }, {}, TOKEN)).toEqual({
      accept: "*/*",
    });
  });
});

describe("headersForAgent", () => {
  it("drops session cookies, which are credentials too, and hop-by-hop headers", () => {
    expect(
      headersForAgent({
        "content-type": "application/json",
        "set-cookie": ["session=1"],
        connection: "keep-alive, x-hop",
        "x-hop": "1",
        "transfer-encoding": "chunked",
        location: "https://elsewhere.test/",
      }),
    ).toEqual({ "content-type": "application/json", location: "https://elsewhere.test/" });
  });
});

describe("overridesRequest", () => {
  it.each([
    "x-http-method-override",
    "x-http-method",
    "x-method-override",
    "x_http_method_override",
    "x-original-url",
    "x-rewrite-url",
  ])("notices %s", (name) => {
    expect(overridesRequest({ [name]: "DELETE" })).toBe(true);
  });

  it("lets other headers through", () => {
    expect(overridesRequest({ accept: "*/*", "x-original-price": "5" })).toBe(false);
  });
});

describe("isReservedHeader", () => {
  it("lets a file configure credentials, cookies included, but not the transport", () => {
    expect(["Authorization", "X-Api-Key", "Cookie", "Content-Type"].some(isReservedHeader)).toBe(false);
    expect(
      ["Host", "Content-Length", "Connection", "X-Shotoku-Token"].every(isReservedHeader),
    ).toBe(true);
  });
});
