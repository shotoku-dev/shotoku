import { describe, expect, it } from "vitest";
import { connectTarget } from "../connect.js";

describe("connectTarget", () => {
  it("defaults to this machine", () => {
    expect(connectTarget({ SHOTOKU_TOKEN: "shk_a" })).toEqual({
      url: new URL("http://127.0.0.1:8787/mcp"),
      token: "shk_a",
    });
  });

  it.each(["http://localhost:9000/mcp", "http://[::1]:9000/mcp", "https://shotoku.example/mcp"])(
    "accepts %s",
    (url) => expect(connectTarget({ SHOTOKU_TOKEN: "shk_a", SHOTOKU_URL: url })).toHaveProperty("url"),
  );

  /** The token would cross the network readable. */
  it.each(["http://192.168.1.9:8787/mcp", "http://127.0.0.1.evil.example/mcp", "ftp://127.0.0.1/", "nope"])(
    "refuses %s",
    (url) => expect(connectTarget({ SHOTOKU_TOKEN: "shk_a", SHOTOKU_URL: url })).toHaveProperty("problem"),
  );

  it("asks for a token", () => {
    expect(connectTarget({})).toHaveProperty("problem");
  });
});
