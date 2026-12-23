import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { formatMoney } from "../money.js";
import { evaluatePolicy } from "../policy.js";
import { validatePolicy } from "../validation.js";
import { authorize } from "../authorize.js";
import { getLedgerSnapshot, readDecisions } from "../ledger.js";
import type { AuthorizeRequest, LedgerSnapshot, Policy } from "../types.js";

function policyFromYaml(raw: string): Policy {
  return validatePolicy(parse(raw));
}

const emptyLedger: LedgerSnapshot = {
  dailyTotals: {},
  actorTotals: {},
  windowStart: new Date("2026-06-18T00:00:00.000Z").toISOString(),
};

describe("formatMoney", () => {
  it("keeps the dollar format when no currency is known", () => {
    expect(formatMoney(480)).toBe("$480");
    expect(formatMoney(480, "USD")).toBe("$480");
  });

  it("uses the configured currency", () => {
    expect(formatMoney(2500, "EUR")).toBe("€2500");
    expect(formatMoney(12.5, "gbp")).toBe("£12.5");
    expect(formatMoney(100, "CHF")).toBe("100 CHF");
  });
});

const EUR_POLICY = policyFromYaml(`
currency: EUR
rules:
  - resource: bank__pay
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
`);

const pay = (amount: number, currency?: string): AuthorizeRequest => ({
  actor: "ap-agent",
  action: "mcp_tool",
  resource: "bank__pay",
  amount,
  ...(currency !== undefined ? { currency } : {}),
});

describe("policy reasons in the policy currency", () => {
  it("writes limits in euros, not dollars", () => {
    const result = evaluatePolicy(pay(2500, "EUR"), EUR_POLICY, emptyLedger);
    expect(result.status).toBe("denied");
    expect(result.reasons.at(-1)?.text).toBe(
      "Amount €2500 exceeds per-transaction limit of €2000",
    );
    expect(JSON.stringify(result.reasons)).not.toContain("$");
  });

  it("writes the remaining daily budget in euros", () => {
    const result = evaluatePolicy(pay(100, "EUR"), EUR_POLICY, emptyLedger);
    expect(result.status).toBe("approved");
    expect(result.reasons.map((r) => r.text)).toContain("Daily budget remaining: €4900");
  });

  it("leaves USD policies worded exactly as before", () => {
    const usd = policyFromYaml("rules:\n  - resource: bank__pay\n    verdict: approved\n    maxAmount: 50\n");
    const result = evaluatePolicy(pay(60), usd, emptyLedger);
    expect(result.reasons.at(-1)?.text).toBe("Amount $60 exceeds per-transaction limit of $50");
  });
});

describe("an amount in another currency", () => {
  it("is never compared to the limits as if it were euros", () => {
    // 1900 GBP is more than 2000 EUR. Comparing raw numbers would approve it.
    const result = evaluatePolicy(pay(1900, "GBP"), EUR_POLICY, emptyLedger);
    expect(result.status).toBe("pending_approval");
    expect(result.reasons.at(-1)?.text).toBe(
      "Amount is in GBP but this policy's limits are in EUR; the €2000 per-transaction limit and €5000 daily limit cannot be checked",
    );
  });

  it("is refused by agent budgets, which cannot be checked either", () => {
    const policy = policyFromYaml(`
currency: EUR
budgets:
  - actor: "*"
    maxDailyAmount: 100
rules:
  - resource: bank__pay
    verdict: approved
`);
    const result = evaluatePolicy(pay(10, "GBP"), policy, emptyLedger);
    expect(result.status).toBe("denied");
    expect(result.reasons.at(-1)?.text).toContain("GBP");
  });
});

describe("authorize() and the ledger", () => {
  let policyPath: string;
  let ledgerPath: string;

  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "shotoku-currency-test-"));
    policyPath = join(dir, "policy.yaml");
    ledgerPath = join(dir, "decisions.jsonl");
  });

  it("stamps the policy currency on a request that carries an amount without one", async () => {
    await writeFile(policyPath, "currency: EUR\nrules:\n  - resource: bank__pay\n    verdict: approved\n");
    await authorize(pay(10), { policyPath, ledgerPath });

    const [entry] = await readDecisions(ledgerPath);
    expect(entry?.request.currency).toBe("EUR");
  });

  it("does not add a currency to policies that never set one", async () => {
    await writeFile(policyPath, "rules:\n  - resource: bank__pay\n    verdict: approved\n");
    await authorize(pay(10), { policyPath, ledgerPath });

    const [entry] = await readDecisions(ledgerPath);
    expect(entry?.request.currency).toBeUndefined();
  });

  it("counts only spend in the policy currency toward daily totals", async () => {
    await writeFile(policyPath, "rules:\n  - resource: bank__pay\n    verdict: approved\n");
    await authorize(pay(10, "EUR"), { policyPath, ledgerPath });
    await authorize(pay(7, "GBP"), { policyPath, ledgerPath });
    await authorize(pay(3), { policyPath, ledgerPath });

    const eur = await getLedgerSnapshot(ledgerPath, { currency: "EUR" });
    // Unstamped legacy records count as the policy currency.
    expect(eur.dailyTotals["ap-agent|bank__pay"]).toBe(13_000_000);

    const all = await getLedgerSnapshot(ledgerPath);
    expect(all.dailyTotals["ap-agent|bank__pay"]).toBe(20_000_000);
  });
});

describe("receipts", () => {
  it("carry the currency of the amount they approve", async () => {
    const { createReceipt, verifyReceipt } = await import("../receipt.js");
    const receipt = createReceipt({
      decisionId: "dec_1",
      actor: "ap-agent",
      action: "mcp_tool",
      resource: "bank__pay",
      amount: 2000,
      currency: "EUR",
      secret: "test-secret",
    });
    expect(verifyReceipt(receipt, { secret: "test-secret" }).payload?.currency).toBe("EUR");
  });
});
