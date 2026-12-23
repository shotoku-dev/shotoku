import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../authorize.js";
import { approve, deny } from "../approve.js";
import { readDecisions } from "../ledger.js";
import { fingerprintOf } from "../grant.js";
import type { AuthorizeRequest } from "../types.js";

/**
 * The accounts-payable demo: a custom MCP server `demo-bank` wrapped by
 * Shotoku. This is the policy the demo could not express.
 */
const DEMO_BANK_POLICY = `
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
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    overLimit: pending_approval
  - resource: demo-bank__update_vendor_iban
    verdict: pending_approval
defaultVerdict: denied
`;

let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-demo-bank-test-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(policyPath, DEMO_BANK_POLICY);
});

/** What the MCP wrapper sends: no amount of its own, just the arguments. */
function toolCall(tool: string, args: Record<string, unknown>) {
  const request: AuthorizeRequest = {
    actor: "ap-agent",
    action: "mcp_tool",
    rail: "mcp",
    resource: `demo-bank__${tool}`,
    fingerprint: fingerprintOf(args),
    context: { server: "demo-bank", tool, argumentKeys: Object.keys(args) },
  };
  return authorize(request, { policyPath, ledgerPath, arguments: args });
}

const invoice = (vendor: string, amount: number, id = "INV-1") => ({
  vendor_id: vendor,
  invoice_id: id,
  amount_eur: amount,
});

describe("demo-bank pay_invoice", () => {
  it("auto-approves up to €2000 and records amount, currency and counterparty", async () => {
    const response = await toolCall("pay_invoice", invoice("V-001", 2000));
    expect(response.status).toBe("approved");

    const [entry] = await readDecisions(ledgerPath);
    expect(entry?.request).toMatchObject({ amount: 2000, currency: "EUR", recipient: "V-001" });
    expect(entry?.request.context).toMatchObject({
      amountSource: "argument:amount_eur",
      display: { invoice_id: "INV-1" },
    });
  });

  it("asks a human above €2000", async () => {
    const response = await toolCall("pay_invoice", invoice("V-001", 2500));
    expect(response.status).toBe("pending_approval");
    expect(response.explanation.summary).toBe(
      "Amount €2500 exceeds per-transaction limit of €2000",
    );
  });

  it("caps each vendor at €5000 per 24 hours", async () => {
    for (const id of ["A", "B"]) {
      expect((await toolCall("pay_invoice", invoice("V-001", 2000, id))).status).toBe("approved");
    }
    // V-001 is at €4000: another €1500 would be €5500.
    expect((await toolCall("pay_invoice", invoice("V-001", 1500, "C"))).status).toBe(
      "pending_approval",
    );
    // V-002 has its own €5000.
    expect((await toolCall("pay_invoice", invoice("V-002", 1500, "D"))).status).toBe("approved");
  });

  it("holds a call whose amount argument is missing", async () => {
    const response = await toolCall("pay_invoice", { vendor_id: "V-001", invoice_id: "X" });
    expect(response.status).toBe("pending_approval");
  });

  it("lets a human approve an over-limit invoice, once", async () => {
    const args = invoice("V-001", 2500);
    const first = await toolCall("pay_invoice", args);
    await approve(first.decisionId, { ledgerPath });

    expect((await toolCall("pay_invoice", args)).status).toBe("approved");
    expect((await toolCall("pay_invoice", args)).status).toBe("pending_approval");
  });
});

describe("demo-bank update_vendor_iban", () => {
  const change = { vendor_id: "V-042", new_iban: "FR7630006000011234567890189" };

  it("always asks a human, and records the new IBAN for display", async () => {
    const response = await toolCall("update_vendor_iban", change);
    expect(response.status).toBe("pending_approval");

    const [entry] = await readDecisions(ledgerPath);
    expect(entry?.request.recipient).toBe("V-042");
    expect(entry?.request.context?.["display"]).toEqual({
      new_iban: "FR7630006000011234567890189",
    });
  });

  it("stays denied after a human says no", async () => {
    const first = await toolCall("update_vendor_iban", change);
    await deny(first.decisionId, { ledgerPath });

    expect((await toolCall("update_vendor_iban", change)).status).toBe("denied");
  });
});

describe("demo-bank unlisted tools", () => {
  it("are denied", async () => {
    expect((await toolCall("delete_vendor", { vendor_id: "V-001" })).status).toBe("denied");
  });
});

describe("tools mapping precedence", () => {
  it("overrides an amount the caller supplied", async () => {
    const args = invoice("V-001", 2500);
    const response = await authorize(
      {
        actor: "ap-agent",
        action: "mcp_tool",
        rail: "mcp",
        resource: "demo-bank__pay_invoice",
        amount: 1,
        fingerprint: fingerprintOf(args),
        context: { amountSource: "pricer" },
      },
      { policyPath, ledgerPath, arguments: args },
    );
    expect(response.status).toBe("pending_approval");
    const [entry] = await readDecisions(ledgerPath);
    expect(entry?.request.amount).toBe(2500);
    expect(entry?.request.context?.["amountSource"]).toBe("argument:amount_eur");
  });

  it("does nothing without arguments", async () => {
    const response = await authorize(
      { actor: "ap-agent", action: "mcp_tool", resource: "demo-bank__pay_invoice", amount: 10 },
      { policyPath, ledgerPath },
    );
    // No arguments, no mapping: no counterparty, so the per-vendor cap holds it.
    expect(response.status).toBe("pending_approval");
    expect(response.explanation.summary).toBe(
      "Counterparty unknown; the €5000 daily limit per counterparty cannot be checked",
    );
  });
});
