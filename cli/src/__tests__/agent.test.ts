import { describe, expect, it } from "vitest";
import { formatAgentAdded, formatAgents } from "../agent.js";

describe("shotoku agent", () => {
  it("prints the token with what to do with it", () => {
    const text = formatAgentAdded("claude-code", "shk_abc");
    expect(text).toMatch(/^✓ Agent "claude-code" registered/);
    expect(text).toContain("  shk_abc\n");
    expect(text).toContain('--header "Authorization: Bearer shk_abc"');
  });

  it("lists names and dates, never a hash", () => {
    const text = formatAgents(
      [{ name: "claude-code", tokenHash: "f".repeat(64), createdAt: "2026-12-24T10:00:00.000Z" }],
      "/srv/shotoku/agents.json",
    );
    expect(text).toBe("  claude-code  since 2026-12-24");
  });

  it("says how to add the first one", () => {
    expect(formatAgents([], "/srv/shotoku/agents.json")).toContain("shotoku agent add <name>");
  });
});
