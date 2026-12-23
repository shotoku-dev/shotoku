import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { evaluatePolicy } from "../policy.js";
import { validatePolicy } from "../validation.js";
import { authorize } from "../authorize.js";
import { getLedgerSnapshot } from "../ledger.js";
import { recipientTotalKey } from "../recipient.js";
import { toMicros } from "../money.js";
import type { AuthorizeRequest, LedgerSnapshot, Policy } from "../types.js";

function policyFromYaml(raw: string): Policy {
  return validatePolicy(parse(raw));
}

const PER_VENDOR = policyFromYaml(`
currency: EUR
rules:
  - resource: bank__pay
    verdict: approved
    maxDailyAmount: 5000
    dailyLimitPer: recipient
`);

const pay = (amount: number, recipient?: string): AuthorizeRequest => ({
  actor: "ap-agent",
  action: "mcp_tool",
  resource: "bank__pay",
  amount,
  currency: "EUR",
  ...(recipient !== undefined ? { recipient } : {}),
});

function ledgerWith(spent: Record<string, number>): LedgerSnapshot {
  const recipientTotals: Record<string, number> = {};
  for (const [vendor, amount] of Object.entries(spent)) {
    recipientTotals[recipientTotalKey("ap-agent", "bank__pay", vendor)] = toMicros(amount);
  }
  const total = Object.values(spent).reduce((a, b) => a + b, 0);
  return {
    dailyTotals: { "ap-agent|bank__pay": toMicros(total) },
    actorTotals: { "ap-agent": toMicros(total) },
    recipientTotals,
    windowStart: new Date("2026-06-18T00:00:00.000Z").toISOString(),
  };
}

describe("dailyLimitPer: recipient", () => {
  it("caps each counterparty separately", () => {
    const ledger = ledgerWith({ "V-001": 4500 });

    // V-001 has 500 left; V-002 has its own 5000, though the tool total is 4500.
    expect(evaluatePolicy(pay(600, "V-001"), PER_VENDOR, ledger).status).toBe("denied");
    expect(evaluatePolicy(pay(4900, "V-002"), PER_VENDOR, ledger).status).toBe("approved");
  });

  it("names the counterparty in its reasons", () => {
    const ledger = ledgerWith({ "V-001": 4500 });

    expect(evaluatePolicy(pay(600, "V-001"), PER_VENDOR, ledger).reasons.at(-1)?.text).toBe(
      "Daily total €5100 to V-001 would exceed daily limit of €5000",
    );
    expect(
      evaluatePolicy(pay(100, "V-001"), PER_VENDOR, ledger).reasons.map((r) => r.text),
    ).toContain("Daily budget remaining for V-001: €400");
  });

  it("holds a request with no counterparty for a human", () => {
    const result = evaluatePolicy(pay(10), PER_VENDOR, ledgerWith({}));
    expect(result.status).toBe("pending_approval");
    expect(result.reasons.at(-1)?.text).toBe(
      "Counterparty unknown; the €5000 daily limit per counterparty cannot be checked",
    );
  });

  it("holds a request when the snapshot has no per-counterparty totals", () => {
    const result = evaluatePolicy(
      pay(10, "V-001"),
      PER_VENDOR,
      { dailyTotals: {}, windowStart: new Date(0).toISOString() },
    );
    expect(result.status).toBe("pending_approval");
  });

  it("keeps the per-resource default when dailyLimitPer is omitted", () => {
    const perTool = policyFromYaml(`
currency: EUR
rules:
  - resource: bank__pay
    verdict: approved
    maxDailyAmount: 5000
`);
    expect(evaluatePolicy(pay(600, "V-002"), perTool, ledgerWith({ "V-001": 4500 })).status).toBe(
      "denied",
    );
  });
});

describe("getLedgerSnapshot recipient totals", () => {
  let policyPath: string;
  let ledgerPath: string;

  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "shotoku-recipient-test-"));
    policyPath = join(dir, "policy.yaml");
    ledgerPath = join(dir, "decisions.jsonl");
    await writeFile(policyPath, "currency: EUR\nrules:\n  - resource: bank__pay\n    verdict: approved\n");
  });

  it("sums approved spend per actor, resource and counterparty", async () => {
    for (const [amount, vendor] of [[100, "V-001"], [50, "V-001"], [70, "V-002"]] as const) {
      await authorize(pay(amount, vendor), { policyPath, ledgerPath });
    }
    await authorize(pay(5), { policyPath, ledgerPath });

    const snapshot = await getLedgerSnapshot(ledgerPath);
    expect(snapshot.recipientTotals?.[recipientTotalKey("ap-agent", "bank__pay", "V-001")]).toBe(
      toMicros(150),
    );
    expect(snapshot.recipientTotals?.[recipientTotalKey("ap-agent", "bank__pay", "V-002")]).toBe(
      toMicros(70),
    );
  });

  it("does not confuse actors or resources that contain separators", () => {
    expect(recipientTotalKey("a|b", "c", "d")).not.toBe(recipientTotalKey("a", "b|c", "d"));
  });
});
