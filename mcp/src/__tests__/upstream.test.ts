import { describe, it, expect } from "vitest";
import { outboundMarker, parseUpstreamConfigs } from "../upstream.js";

/**
 * The upstreams file is the one thing a new user writes by hand, so it is the
 * one most likely to be wrong. It used to fail in two unhelpful ways: a stray
 * comma threw before the server could answer its host, which the host reports
 * only as "server failed to start"; and every other mistake was skipped in
 * silence, leaving "wrapping is on but empty" indistinguishable from
 * "wrapping is off".
 */
describe("parseUpstreamConfigs", () => {
  it("reads a host-shaped config", () => {
    const result = parseUpstreamConfigs(
      JSON.stringify({
        mcpServers: {
          obsidian: { command: "obsidian-mcp", args: ["--vault", "/notes"] },
          reddit: { command: "npx", args: ["-y", "reddit-mcp-buddy"] },
        },
      }),
    );

    expect(result.problems).toEqual([]);
    expect(result.configs.map((c) => c.name)).toEqual(["obsidian", "reddit"]);
    expect(result.configs[0]!.args).toEqual(["--vault", "/notes"]);
  });

  it("keeps env for servers that need credentials", () => {
    const result = parseUpstreamConfigs(
      JSON.stringify({
        mcpServers: { obsidian: { command: "x", env: { KEY: "secret" } } },
      }),
    );

    expect(result.configs[0]!.env).toEqual({ KEY: "secret" });
  });

  it("reads which pricer prices a server's tools", () => {
    const result = parseUpstreamConfigs(
      JSON.stringify({
        mcpServers: { paypal: { command: "npx", args: ["-y", "@paypal/mcp"], pricing: "paypal" } },
      }),
    );

    expect(result.problems).toEqual([]);
    expect(result.configs[0]!.pricing).toBe("paypal");
  });

  it("names an unknown pricer and wraps the server unpriced", () => {
    const result = parseUpstreamConfigs(
      JSON.stringify({ mcpServers: { stripe: { command: "x", pricing: "stripe" } } }),
    );

    expect(result.configs[0]!.pricing).toBeUndefined();
    expect(result.problems[0]).toMatch(/pricing "stripe"/);
  });

  it("names the syntax error instead of throwing", () => {
    const result = parseUpstreamConfigs('{ "mcpServers": { "a": {} }, }');

    expect(result.configs).toEqual([]);
    expect(result.problems[0]).toMatch(/not valid JSON/);
  });

  it("says so when the shape is wrong", () => {
    const result = parseUpstreamConfigs(JSON.stringify({ servers: {} }));

    expect(result.problems[0]).toMatch(/mcpServers/);
  });

  it("names the server that is missing a command", () => {
    const result = parseUpstreamConfigs(
      JSON.stringify({ mcpServers: { broken: { args: ["x"] }, fine: { command: "y" } } }),
    );

    expect(result.configs.map((c) => c.name)).toEqual(["fine"]);
    expect(result.problems[0]).toMatch(/"broken".*command/);
  });

  it("distinguishes an empty list from a broken one", () => {
    const result = parseUpstreamConfigs(JSON.stringify({ mcpServers: {} }));

    expect(result.configs).toEqual([]);
    expect(result.problems[0]).toMatch(/empty/);
  });

  it("does not throw on anything", () => {
    for (const raw of ["", "null", "[]", "42", '"text"', "{}"]) {
      expect(() => parseUpstreamConfigs(raw), raw).not.toThrow();
    }
  });
});

describe("outbound markers", () => {
  it("reads outbound as true, false or a list of tools", () => {
    const result = parseUpstreamConfigs(
      JSON.stringify({
        mcpServers: {
          crm: { command: "x", outbound: true },
          chat: { command: "y", outbound: ["post_message"] },
          notes: { command: "z", outbound: false },
        },
      }),
    );
    expect(result.problems).toEqual([]);
    expect(result.configs.map((c) => c.outbound)).toEqual([true, ["post_message"], false]);
  });

  it("names an outbound value it cannot read", () => {
    const result = parseUpstreamConfigs(
      JSON.stringify({ mcpServers: { crm: { command: "x", outbound: "yes" } } }),
    );
    expect(result.problems).toEqual([
      'server "crm": outbound must be true, false or a list of tool names; ignored',
    ]);
  });
});

describe("outboundMarker", () => {
  it("says what the config says about one tool", () => {
    expect(outboundMarker({ name: "crm", command: "x", outbound: true }, "export")).toBe(true);
    expect(outboundMarker({ name: "c", command: "x", outbound: ["post"] }, "post")).toBe(true);
    expect(outboundMarker({ name: "c", command: "x", outbound: ["post"] }, "read")).toBeUndefined();
    expect(outboundMarker({ name: "n", command: "x", outbound: false }, "post")).toBe(false);
    expect(outboundMarker({ name: "n", command: "x" }, "post")).toBeUndefined();
  });
});

