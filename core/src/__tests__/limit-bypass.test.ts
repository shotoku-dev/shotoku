import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { authorize } from "../authorize.js";
import { approve } from "../approve.js";
import { getLedgerSnapshot } from "../ledger.js";
import { applyGrant, evaluatePolicy } from "../policy.js";
import { fingerprintOf, grantSignature } from "../grant.js";
import { recipientTotalKey } from "../recipient.js";
import { toMicros } from "../money.js";
import { validatePolicy } from "../validation.js";
import type { AuthorizeRequest, LedgerSnapshot } from "../types.js";

/**
 * The daily cap could be walked past with human approvals. An amount over the
 * per-transaction limit went to a human before the daily cap was looked at,
 * and an approval was redeemed without the cap being checked again.
 */

const TOOLS = `
currency: EUR
tools:
  - resource: demo-bank__pay_invoice
    amount: amount_eur
    currency: EUR
    recipient: vendor_id
    show: [invoice_id]
`;

const FIRM_CAP = `${TOOLS}
rules:
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    overLimit:
      maxAmount: pending_approval
      maxDailyAmount: denied
defaultVerdict: denied
`;

const ASK_FOR_BOTH = `${TOOLS}
rules:
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    overLimit: pending_approval
defaultVerdict: denied
`;

let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-bypass-test-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
});

function pay(amount: number, invoice: string, vendor = "V-001") {
  const args = { vendor_id: vendor, invoice_id: invoice, amount_eur: amount };
  const request: AuthorizeRequest = {
    actor: "ap-agent",
    action: "mcp_tool",
    rail: "mcp",
    resource: "demo-bank__pay_invoice",
    fingerprint: fingerprintOf(args),
  };
  return authorize(request, { policyPath, ledgerPath, arguments: args });
}

async function paidTo(vendor: string): Promise<number> {
  const snapshot = await getLedgerSnapshot(ledgerPath);
  const micros =
    snapshot.recipientTotals?.[recipientTotalKey("ap-agent", "demo-bank__pay_invoice", vendor)] ?? 0;
  return micros / 1_000_000;
}

describe("a firm daily cap (overLimit.maxDailyAmount: denied)", () => {
  beforeEach(() => writeFile(policyPath, FIRM_CAP));

  it("refuses a second large invoice outright instead of asking", async () => {
    const first = await pay(4200, "INV-1");
    expect(first.status).toBe("pending_approval");
    await approve(first.decisionId, { ledgerPath });
    expect((await pay(4200, "INV-1")).status).toBe("approved");

    const second = await pay(4200, "INV-2");
    expect(second.status).toBe("denied");
    expect(second.explanation.summary).toBe(
      "Daily total €8400 to V-001 would exceed daily limit of €5000",
    );
    expect(await paidTo("V-001")).toBe(4200);
  });

  it("refuses to redeem an approval once the cap has been reached meanwhile", async () => {
    const big = await pay(4200, "INV-1");
    await approve(big.decisionId, { ledgerPath });

    expect((await pay(1900, "INV-2")).status).toBe("approved");

    const retry = await pay(4200, "INV-1");
    expect(retry.status).toBe("denied");
    expect(retry.explanation.summary).toBe(
      "Daily total €6100 to V-001 would exceed daily limit of €5000",
    );
    expect(await paidTo("V-001")).toBe(1900);
  });
});

describe("a daily cap that asks (overLimit: pending_approval)", () => {
  beforeEach(() => writeFile(policyPath, ASK_FOR_BOTH));

  it("asks again when the cap was reached after the human said yes", async () => {
    const big = await pay(4200, "INV-1");
    await approve(big.decisionId, { ledgerPath });
    expect((await pay(1900, "INV-2")).status).toBe("approved");

    const retry = await pay(4200, "INV-1");
    expect(retry.status).toBe("pending_approval");
    // The new question names both limits, so the human knows what they lift.
    expect(retry.reasons.map((r) => r.text)).toEqual(
      expect.arrayContaining([
        "Amount €4200 exceeds per-transaction limit of €2000",
        "Daily total €6100 to V-001 would exceed daily limit of €5000",
      ]),
    );
    expect(await paidTo("V-001")).toBe(1900);

    // Approving that question, which named the daily cap, does lift it.
    await approve(retry.decisionId, { ledgerPath });
    expect((await pay(4200, "INV-1")).status).toBe("approved");
    expect(await paidTo("V-001")).toBe(6100);
  });
});

describe("evaluatePolicy", () => {
  it("lets a firm limit win over one that asks, whatever their order", () => {
    const policy = validatePolicy(parse(FIRM_CAP));
    const snapshot: LedgerSnapshot = {
      dailyTotals: {},
      recipientTotals: {
        [recipientTotalKey("ap-agent", "demo-bank__pay_invoice", "V-001")]: toMicros(4200),
      },
      windowStart: new Date(0).toISOString(),
    };
    const result = evaluatePolicy(
      {
        actor: "ap-agent",
        action: "mcp_tool",
        resource: "demo-bank__pay_invoice",
        amount: 4200,
        currency: "EUR",
        recipient: "V-001",
      },
      policy,
      snapshot,
    );
    expect(result.status).toBe("denied");
  });

  it("names every check that sends a request to a human", () => {
    const policy = validatePolicy(parse(ASK_FOR_BOTH));
    const result = evaluatePolicy(
      {
        actor: "ap-agent",
        action: "mcp_tool",
        resource: "demo-bank__pay_invoice",
        amount: 6000,
        currency: "EUR",
        recipient: "V-001",
      },
      policy,
      { dailyTotals: {}, recipientTotals: {}, windowStart: new Date(0).toISOString() },
    );
    expect(result.status).toBe("pending_approval");
    expect(result.held).toEqual(["maxAmount", "maxDailyAmount"]);
  });
});

describe("approvals recorded before this change", () => {
  it("still redeem, lifting every check as they used to", () => {
    const request: AuthorizeRequest = { actor: "a", action: "api_call", resource: "r", amount: 10 };
    const outcome = applyGrant(
      { status: "pending_approval", reasons: [], held: ["maxAmount", "maxDailyAmount"] },
      request,
      { rules: [] },
      {
        dailyTotals: {},
        windowStart: new Date(0).toISOString(),
        openGrants: [
          {
            approvalId: "apr_1",
            decisionId: "dec_1",
            approvedAt: new Date().toISOString(),
            signature: grantSignature(request),
          },
        ],
      },
      new Date(),
    );
    expect(outcome.result.status).toBe("approved");
  });
});
