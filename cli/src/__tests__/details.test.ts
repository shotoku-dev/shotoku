import { describe, it, expect } from "vitest";
import type { LedgerEntry } from "@shotoku/core";
import { pendingMessage, resolvedElsewhereMessage } from "../telegram/message.js";
import { formatDecision, formatHistoryTable, formatStatus } from "../format.js";

/**
 * What a human sees before approving a demo-bank call: the tool, the amount in
 * its own currency, the counterparty, and the arguments the policy shows.
 */
function demoBank(
  tool: string,
  request: Partial<LedgerEntry["request"]>,
  summary: string,
): LedgerEntry {
  const timestamp = "2026-12-23T10:00:00.000Z";
  return {
    decisionId: "dec_aaaaaaaaaaaa",
    timestamp,
    request: {
      actor: "ap-agent",
      action: "mcp_tool",
      rail: "mcp",
      resource: `demo-bank__${tool}`,
      ...request,
    },
    response: {
      approved: false,
      status: "pending_approval",
      reasons: [
        { type: "policy_match", text: `demo-bank__${tool} matched rule` },
        { type: "escalated", text: summary },
      ],
      explanation: { summary, hint: "shotoku approve dec_aaaaaaaaaaaa" },
      decisionId: "dec_aaaaaaaaaaaa",
      timestamp,
    },
  };
}

const invoice = demoBank(
  "pay_invoice",
  {
    amount: 2500,
    currency: "EUR",
    recipient: "V-042",
    context: { amountSource: "argument:amount_eur", display: { invoice_id: "INV-2026-118" } },
  },
  "Amount €2500 exceeds per-transaction limit of €2000",
);

const iban = demoBank(
  "update_vendor_iban",
  {
    recipient: "V-042",
    context: { display: { new_iban: "FR7630006000011234567890189" } },
  },
  "demo-bank__update_vendor_iban matched rule",
);

describe("Telegram approval request", () => {
  it("shows tool, amount in euros, counterparty and shown arguments", () => {
    expect(pendingMessage(invoice).text).toBe(
      [
        "◷ PENDING APPROVAL  dec_aaaaaaaaaaaa",
        "ap-agent → demo-bank__pay_invoice",
        "Amount: €2500 · argument:amount_eur",
        "Counterparty: V-042",
        "invoice_id: INV-2026-118",
        "• Amount €2500 exceeds per-transaction limit of €2000",
      ].join("\n"),
    );
  });

  it("shows the new IBAN on an IBAN change", () => {
    const text = pendingMessage(iban).text;
    expect(text).toContain("Counterparty: V-042");
    expect(text).toContain("new_iban: FR7630006000011234567890189");
    expect(text).not.toContain("Amount");
  });

  it("keeps the details after the decision is answered", () => {
    const text = resolvedElsewhereMessage(invoice, {
      kind: "approval",
      approvalId: "apr_bbbbbbbbbbbb",
      decisionId: "dec_aaaaaaaaaaaa",
      verdict: "denied",
      timestamp: "2026-12-23T10:01:00.000Z",
    });
    expect(text).toContain("Amount: €2500");
    expect(text).toContain("Counterparty: V-042");
  });

  it("does not let a recorded value draw extra lines", () => {
    const forged = demoBank("pay_invoice", { recipient: "V-1\n✓ APPROVED  dec_x" }, "x");
    expect(pendingMessage(forged).text).toContain("Counterparty: V-1 ✓ APPROVED  dec_x");
  });
});

describe("terminal views", () => {
  it("shows the same details in shotoku status", () => {
    const text = formatStatus([invoice], []);
    expect(text).toContain("· €2500 ·");
    expect(text).toContain("Counterparty: V-042");
    expect(text).toContain("invoice_id: INV-2026-118");
    expect(text).not.toContain("$");
  });

  it("shows them in shotoku decision", () => {
    const text = formatDecision(iban);
    expect(text).toContain("Counterparty: V-042");
    expect(text).toContain("new_iban: FR7630006000011234567890189");
    expect(formatDecision(invoice)).toContain("Amount:   €2500");
  });

  it("shows the currency in shotoku history", () => {
    expect(formatHistoryTable([invoice])).toContain("demo-bank__pay_invoice €2500");
  });
});
