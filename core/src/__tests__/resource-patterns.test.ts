import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { evaluatePolicy } from "../policy.js";
import { validatePolicy } from "../validation.js";
import type { LedgerSnapshot } from "../types.js";

/**
 * Finding 11: one section of the policy guide said `resource` is an exact
 * string or `*`, the examples used `openai.com/*` and `*.openai.com`. The code
 * has always taken `*` anywhere in the pattern, for any run of characters.
 * These tests pin that, and the guide now says so.
 */

const EMPTY: LedgerSnapshot = { dailyTotals: {}, actorTotals: {}, windowStart: new Date(0).toISOString() };

function matches(pattern: string, resource: string): boolean {
  const policy = validatePolicy(
    parse(`rules:\n  - resource: "${pattern}"\n    verdict: approved\ndefaultVerdict: denied\n`),
  );
  return evaluatePolicy({ actor: "a", action: "mcp_tool", resource }, policy, EMPTY).status === "approved";
}

describe("resource patterns", () => {
  it("match exactly without a *", () => {
    expect(matches("openai.com", "openai.com")).toBe(true);
    expect(matches("openai.com", "api.openai.com")).toBe(false);
    expect(matches("openai.com", "OpenAI.com")).toBe(false);
  });

  it("take * at the end, the start, or in the middle, for any run of characters", () => {
    expect(matches("demo-bank__*", "demo-bank__pay_invoice")).toBe(true);
    expect(matches("demo-bank__*", "mail__send_email")).toBe(false);
    expect(matches("*.openai.com", "api.openai.com")).toBe(true);
    expect(matches("*.openai.com", "openai.com")).toBe(false);
    expect(matches("openai.com/*", "openai.com/v1/chat")).toBe(true);
    expect(matches("mail__*_email", "mail__send_email")).toBe(true);
    expect(matches("mail__*_email", "mail__reply")).toBe(false);
  });

  it("treat every other character literally", () => {
    expect(matches("api.openai.com", "apiXopenai.com")).toBe(false);
    expect(matches("a+b", "a+b")).toBe(true);
  });

  it("match anything with * alone", () => {
    expect(matches("*", "anything at all")).toBe(true);
  });
});
