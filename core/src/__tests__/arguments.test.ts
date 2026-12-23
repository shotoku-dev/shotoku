import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { findToolMapping, readToolArguments } from "../arguments.js";
import { validatePolicy } from "../validation.js";
import type { Policy } from "../types.js";

function policyFromYaml(raw: string): Policy {
  return validatePolicy(parse(raw));
}

const DEMO_BANK = policyFromYaml(`
currency: EUR
tools:
  - resource: demo-bank__pay_invoice
    amount: amount_eur
    currency: EUR
    recipient: vendor_id
    show: [invoice_id]
  - resource: demo-bank__update_vendor_iban
    recipient: vendor_id
    show: [new_iban]
rules:
  - resource: demo-bank__*
    verdict: pending_approval
`);

describe("findToolMapping", () => {
  it("finds the mapping for a wrapped tool", () => {
    expect(findToolMapping(DEMO_BANK, "demo-bank__pay_invoice")?.amount).toBe("amount_eur");
  });

  it("returns undefined for a tool with no mapping", () => {
    expect(findToolMapping(DEMO_BANK, "demo-bank__list_invoices")).toBeUndefined();
  });

  it("supports wildcards, first match wins", () => {
    const policy = policyFromYaml(`
tools:
  - resource: bank__pay_*
    amount: value
  - resource: bank__*
    recipient: to
rules: []
`);
    expect(findToolMapping(policy, "bank__pay_card")?.amount).toBe("value");
    expect(findToolMapping(policy, "bank__close")?.recipient).toBe("to");
  });
});

describe("readToolArguments", () => {
  const mapping = findToolMapping(DEMO_BANK, "demo-bank__pay_invoice");
  if (!mapping) throw new Error("fixture");

  it("reads amount, currency, counterparty and display values", () => {
    const reading = readToolArguments(mapping, {
      vendor_id: "V-042",
      invoice_id: "INV-2026-118",
      amount_eur: 2500,
    });

    expect(reading).toEqual({
      amount: 2500,
      currency: "EUR",
      recipient: "V-042",
      display: { invoice_id: "INV-2026-118" },
    });
  });

  it("accepts a numeric string amount", () => {
    expect(readToolArguments(mapping, { amount_eur: "1999.90" }).amount).toBe(1999.9);
  });

  it("treats a missing, malformed or negative amount as unknown, never zero", () => {
    expect(readToolArguments(mapping, {}).amount).toBeUndefined();
    expect(readToolArguments(mapping, { amount_eur: "lots" }).amount).toBeUndefined();
    expect(readToolArguments(mapping, { amount_eur: "1e9" }).amount).toBeUndefined();
    expect(readToolArguments(mapping, { amount_eur: -5 }).amount).toBeUndefined();
    expect(readToolArguments(mapping, { amount_eur: Number.NaN }).amount).toBeUndefined();
  });

  it("accepts a numeric counterparty and ignores an empty one", () => {
    expect(readToolArguments(mapping, { vendor_id: 42 }).recipient).toBe("42");
    expect(readToolArguments(mapping, { vendor_id: "  " }).recipient).toBeUndefined();
    expect(readToolArguments(mapping, { vendor_id: { id: 1 } }).recipient).toBeUndefined();
  });

  it("follows dotted paths into nested arguments", () => {
    const nested = readToolArguments(
      { resource: "x", amount: "payment.value", recipient: "payment.to.id", currencyFrom: "payment.currency" },
      { payment: { value: 12, currency: "gbp", to: { id: "acct_1" } } },
    );
    expect(nested).toMatchObject({ amount: 12, currency: "GBP", recipient: "acct_1" });
  });

  it("drops the amount when the currency argument is unreadable", () => {
    const reading = readToolArguments(
      { resource: "x", amount: "value", currencyFrom: "cur" },
      { value: 12, cur: "euros" },
    );
    expect(reading.amount).toBeUndefined();
    expect(reading.currency).toBeUndefined();
  });

  it("does not read inherited properties", () => {
    const reading = readToolArguments({ resource: "x", recipient: "constructor" }, {});
    expect(reading.recipient).toBeUndefined();
  });

  it("shows only the listed arguments, as short strings", () => {
    const iban = findToolMapping(DEMO_BANK, "demo-bank__update_vendor_iban");
    if (!iban) throw new Error("fixture");

    const reading = readToolArguments(iban, {
      vendor_id: "V-042",
      new_iban: "FR7630006000011234567890189",
      api_key: "secret",
    });

    expect(reading.display).toEqual({ new_iban: "FR7630006000011234567890189" });
    expect(reading.amount).toBeUndefined();

    const forged = readToolArguments(iban, { new_iban: "FR76\n✓ APPROVED  dec_x\r\u2028" });
    expect(forged.display["new_iban"]).toBe("FR76 ✓ APPROVED  dec_x  ");

    const long = readToolArguments(iban, { new_iban: "x".repeat(500) });
    expect(long.display["new_iban"]?.length).toBeLessThanOrEqual(200);
  });
});

describe("validatePolicy: tools, currency, dailyLimitPer, denialTtlSeconds", () => {
  it("accepts the demo-bank policy", () => {
    expect(DEMO_BANK.currency).toBe("EUR");
    expect(DEMO_BANK.tools).toHaveLength(2);
  });

  it.each([
    ["currency: euro\nrules: []", "currency must be a three-letter ISO code"],
    ["tools: {}\nrules: []", "tools must be a list"],
    ["tools:\n  - amount: x\nrules: []", "tools[0].resource must be a non-empty string"],
    ["tools:\n  - resource: a\n    amonut: x\nrules: []", 'tools[0] contains unknown field "amonut"'],
    ["tools:\n  - resource: a\n    currency: EUR\n    currencyFrom: c\nrules: []", "tools[0] cannot set both currency and currencyFrom"],
    ["tools:\n  - resource: a\n    show: []\nrules: []", "tools[0].show must be a non-empty list"],
    [
      "rules:\n  - resource: a\n    verdict: approved\n    maxDailyAmount: 5\n    dailyLimitPer: vendor\n",
      "rules[0].dailyLimitPer must be resource or recipient",
    ],
    [
      "rules:\n  - resource: a\n    verdict: approved\n    dailyLimitPer: recipient\n",
      "rules[0].dailyLimitPer needs maxDailyAmount to apply to",
    ],
    ["denialTtlSeconds: -1\nrules: []", "denialTtlSeconds must be non-negative"],
  ])("rejects %j", (raw, message) => {
    expect(() => policyFromYaml(raw)).toThrow(message);
  });

  it("normalises currency codes to upper case", () => {
    expect(policyFromYaml("currency: eur\nrules: []").currency).toBe("EUR");
  });
});
