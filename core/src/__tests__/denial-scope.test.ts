import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../authorize.js";
import { approve, deny } from "../approve.js";
import { applyDenial } from "../policy.js";
import { denialScope, fingerprintOf, grantSignature } from "../grant.js";
import type { AuthorizeRequest, LedgerSnapshot } from "../types.js";

/**
 * Finding 1 of the simulation: a refund of €149 denied by the support lead,
 * then €148 became a new question and €100 was approved at once, for the same
 * order and customer. A "no" covered only the identical request.
 */

const POLICY = `
currency: EUR
tools:
  - resource: shop__refund
    amount: amount_eur
    currency: EUR
    recipient: customer_id
    show: [order_id]
rules:
  - resource: shop__refund
    verdict: approved
    maxAmount: 120
    overLimit: pending_approval
defaultVerdict: denied
`;

let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-denial-scope-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(policyPath, POLICY);
});

function refund(amount: number, customer = "C-1042", order = "ORD-77") {
  const args = { customer_id: customer, order_id: order, amount_eur: amount };
  return authorize(
    {
      actor: "support-agent",
      action: "mcp_tool",
      rail: "mcp",
      resource: "shop__refund",
      fingerprint: fingerprintOf(args),
    },
    { policyPath, ledgerPath, arguments: args },
  );
}

async function denyFirstRefund() {
  const first = await refund(149);
  expect(first.status).toBe("pending_approval");
  await deny(first.decisionId, { ledgerPath, via: "cli:lead@shop" });
  return first;
}

describe("after a human denial", () => {
  it("refuses the identical request outright, as before", async () => {
    await denyFirstRefund();
    expect((await refund(149)).status).toBe("denied");
  });

  it("sends a slightly smaller amount to a human", async () => {
    const first = await denyFirstRefund();
    const smaller = await refund(148);
    expect(smaller.status).toBe("pending_approval");
    expect(smaller.reasons.map((r) => r.text)).toContain(
      `A human denied a request from this agent to C-1042 with this tool (${first.decisionId}); until it expires, every such request needs a human`,
    );
  });

  it("sends an amount under the limit to a human instead of approving it", async () => {
    await denyFirstRefund();
    const under = await refund(100);
    expect(under.status).toBe("pending_approval");
    expect(under.explanation.summary).toMatch(/^A human denied a request from this agent to C-1042/);
  });

  it("holds the same customer under another order too", async () => {
    await denyFirstRefund();
    expect((await refund(100, "C-1042", "ORD-78")).status).toBe("pending_approval");
  });

  it("leaves another customer alone", async () => {
    await denyFirstRefund();
    expect((await refund(100, "C-2000")).status).toBe("approved");
  });

  it("lets a human approve one of the held requests", async () => {
    await denyFirstRefund();
    const held = await refund(100);
    await approve(held.decisionId, { ledgerPath, via: "cli:lead@shop" });
    expect((await refund(100)).status).toBe("approved");
    // The approval was for that request only; the hold is still on.
    expect((await refund(90)).status).toBe("pending_approval");
  });

  it("is off with denialTtlSeconds: 0", async () => {
    await writeFile(policyPath, `denialTtlSeconds: 0\n${POLICY}`);
    await denyFirstRefund();
    expect((await refund(100)).status).toBe("approved");
  });
});

describe("applyDenial", () => {
  const request: AuthorizeRequest = {
    actor: "support-agent",
    action: "mcp_tool",
    rail: "mcp",
    resource: "shop__refund",
    amount: 149,
    recipient: "C-1042",
  };
  const deniedAt = new Date("2026-12-24T09:00:00.000Z");
  const snapshot: LedgerSnapshot = {
    dailyTotals: {},
    windowStart: deniedAt.toISOString(),
    openDenials: [
      {
        approvalId: "apr_1",
        decisionId: "dec_1",
        deniedAt: deniedAt.toISOString(),
        signature: grantSignature(request),
        scope: denialScope(request),
      },
    ],
  };
  const smaller: AuthorizeRequest = { ...request, amount: 100 };

  it("holds an approved request in the scope while the denial lasts", () => {
    const result = applyDenial(
      { status: "approved", reasons: [] },
      smaller,
      { rules: [] },
      snapshot,
      new Date(deniedAt.getTime() + 60_000),
    );
    expect(result.status).toBe("pending_approval");
    expect(result.held).toEqual(["denial"]);
  });

  it("adds the hold to a request already waiting for another check", () => {
    const result = applyDenial(
      { status: "pending_approval", reasons: [], held: ["maxAmount"] },
      { ...request, amount: 148 },
      { rules: [] },
      snapshot,
      new Date(deniedAt.getTime() + 60_000),
    );
    expect(result.held).toEqual(["maxAmount", "denial"]);
  });

  it("never turns a denial into a question", () => {
    const result = applyDenial(
      { status: "denied", reasons: [] },
      smaller,
      { rules: [] },
      snapshot,
      new Date(deniedAt.getTime() + 60_000),
    );
    expect(result.status).toBe("denied");
  });

  it("lets go once the denial has expired", () => {
    const result = applyDenial(
      { status: "approved", reasons: [] },
      smaller,
      { rules: [] },
      snapshot,
      new Date(deniedAt.getTime() + 86_400_000 + 1),
    );
    expect(result.status).toBe("approved");
  });

  it("scopes to the agent and tool when there is no recipient", () => {
    const anonymous: AuthorizeRequest = { actor: "a", action: "mcp_tool", resource: "fs__delete" };
    expect(denialScope({ ...anonymous, fingerprint: "x" })).toBe(
      denialScope({ ...anonymous, fingerprint: "y" }),
    );
    expect(denialScope(anonymous)).not.toBe(denialScope({ ...anonymous, actor: "b" }));
  });
});
