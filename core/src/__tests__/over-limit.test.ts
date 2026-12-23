import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { evaluatePolicy } from "../policy.js";
import { validatePolicy } from "../validation.js";
import { toMicros } from "../money.js";
import type { AuthorizeRequest, LedgerSnapshot, Policy } from "../types.js";

function policyFromYaml(raw: string): Policy {
  return validatePolicy(parse(raw));
}

/** Above €2000 a human decides; past €5000 a day nobody can. */
const SPLIT = policyFromYaml(`
currency: EUR
rules:
  - resource: bank__pay
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    overLimit:
      maxAmount: pending_approval
      maxDailyAmount: denied
`);

const pay = (amount: number): AuthorizeRequest => ({
  actor: "ap-agent",
  action: "mcp_tool",
  resource: "bank__pay",
  amount,
  currency: "EUR",
});

const spent = (amount: number): LedgerSnapshot => ({
  dailyTotals: { "ap-agent|bank__pay": toMicros(amount) },
  actorTotals: { "ap-agent": toMicros(amount) },
  windowStart: new Date(0).toISOString(),
});

describe("overLimit per limit", () => {
  it("asks a human over the per-transaction limit", () => {
    expect(evaluatePolicy(pay(2500), SPLIT, spent(0)).status).toBe("pending_approval");
  });

  it("denies outright over the daily limit", () => {
    const result = evaluatePolicy(pay(1500), SPLIT, spent(4000));
    expect(result.status).toBe("denied");
    expect(result.reasons.at(-1)).toEqual({
      type: "budget_check",
      text: "Daily total €5500 would exceed daily limit of €5000",
    });
  });

  it("denies a limit it does not name", () => {
    const policy = policyFromYaml(`
currency: EUR
rules:
  - resource: bank__pay
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    overLimit:
      maxAmount: pending_approval
`);
    expect(evaluatePolicy(pay(2500), policy, spent(0)).status).toBe("pending_approval");
    expect(evaluatePolicy(pay(1500), policy, spent(4000)).status).toBe("denied");
  });

  it("keeps the string form meaning both limits", () => {
    const policy = policyFromYaml(`
currency: EUR
rules:
  - resource: bank__pay
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    overLimit: pending_approval
`);
    expect(evaluatePolicy(pay(2500), policy, spent(0)).status).toBe("pending_approval");
    expect(evaluatePolicy(pay(1500), policy, spent(4000)).status).toBe("pending_approval");
  });

  it.each([
    ["overLimit: {}", "rules[0].overLimit must name maxAmount or maxDailyAmount"],
    ["overLimit:\n      maxAmonut: denied", 'rules[0].overLimit contains unknown field "maxAmonut"'],
    ["overLimit:\n      maxAmount: ask", "rules[0].overLimit.maxAmount must be pending_approval or denied"],
  ])("rejects %j", (field, message) => {
    expect(() =>
      policyFromYaml(
        `rules:\n  - resource: a\n    verdict: approved\n    maxAmount: 5\n    maxDailyAmount: 9\n    ${field}\n`,
      ),
    ).toThrow(message);
  });

  it("rejects an entry for a limit the rule does not have", () => {
    expect(() =>
      policyFromYaml(
        "rules:\n  - resource: a\n    verdict: approved\n    maxAmount: 5\n    overLimit:\n      maxDailyAmount: denied\n",
      ),
    ).toThrow("rules[0].overLimit.maxDailyAmount needs maxDailyAmount on the rule");
  });
});
