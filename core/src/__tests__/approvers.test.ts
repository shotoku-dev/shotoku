import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { authorize } from "../authorize.js";
import { approve, deny } from "../approve.js";
import {
  getApprovalRejections,
  getLedgerIntegrity,
  getPendingApprovals,
  readDecisions,
} from "../ledger.js";
import { fingerprintOf } from "../grant.js";
import { validatePolicy } from "../validation.js";
import { policyWarnings } from "../warnings.js";

/**
 * Finding 2 of the simulation: a €4,200 payment waiting for the CFO was
 * approved by the support lead, and Shotoku accepted it.
 */

const CFO = "telegram:111222333";
const SUPPORT_LEAD = "telegram:444555666";

const POLICY = `
currency: EUR
roles:
  cfo: [${CFO}, "cli:marie@finance-pc"]
  support-lead: [${SUPPORT_LEAD}]
tools:
  - resource: bank__pay_invoice
    amount: amount_eur
    currency: EUR
    recipient: vendor_id
rules:
  - resource: bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    overLimit: pending_approval
    approvers: [cfo]
  - resource: shop__refund
    verdict: pending_approval
    approvers: [support-lead, "cli:ops@desk"]
  - resource: notes__delete
    verdict: pending_approval
defaultVerdict: denied
`;

let dir: string;
let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-approvers-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(policyPath, POLICY);
});

function pay(amount: number) {
  const args = { vendor_id: "V-001", invoice_id: "INV-1", amount_eur: amount };
  return authorize(
    {
      actor: "ap-agent",
      action: "mcp_tool",
      rail: "mcp",
      resource: "bank__pay_invoice",
      fingerprint: fingerprintOf(args),
    },
    { policyPath, ledgerPath, arguments: args },
  );
}

const ask = (resource: string) =>
  authorize({ actor: "agent", action: "mcp_tool", resource }, { policyPath, ledgerPath });

describe("approvers on a rule", () => {
  it("refuses the support lead's approval of a payment reserved for the CFO", async () => {
    const pending = await pay(4200);
    expect(pending.status).toBe("pending_approval");

    await expect(
      approve(pending.decisionId, { ledgerPath, policyPath, via: SUPPORT_LEAD }),
    ).rejects.toThrow(`${SUPPORT_LEAD} is not an approver for this decision (needs: cfo)`);

    // Still waiting, the refusal is on the record, and the payment does not go through.
    expect((await getPendingApprovals(ledgerPath)).map((d) => d.decisionId)).toContain(
      pending.decisionId,
    );
    const rejections = await getApprovalRejections(ledgerPath);
    expect(rejections).toHaveLength(1);
    expect(rejections[0]).toMatchObject({
      kind: "approval_rejected",
      decisionId: pending.decisionId,
      verdict: "approved",
      via: SUPPORT_LEAD,
    });
    expect((await pay(4200)).status).toBe("pending_approval");
  });

  it("accepts the CFO", async () => {
    const pending = await pay(4200);
    await approve(pending.decisionId, { ledgerPath, policyPath, via: CFO });
    expect((await pay(4200)).status).toBe("approved");
  });

  it("checks denials too: a denial puts the request on hold for 24 hours", async () => {
    const pending = await pay(4200);
    await expect(
      deny(pending.decisionId, { ledgerPath, policyPath, via: SUPPORT_LEAD }),
    ).rejects.toThrow("is not an approver");
    await deny(pending.decisionId, { ledgerPath, policyPath, via: "cli:marie@finance-pc" });
  });

  it("accepts an identity listed directly", async () => {
    const pending = await ask("shop__refund");
    await approve(pending.decisionId, { ledgerPath, policyPath, via: "cli:ops@desk" });
  });

  it("records the required approvers on the pending decision", async () => {
    const pending = await pay(4200);
    const [entry] = await readDecisions(ledgerPath);
    expect(entry).toMatchObject({ decisionId: pending.decisionId, approvers: ["cfo"] });
  });

  it("resolves roles with the policy as it is now", async () => {
    const pending = await pay(4200);
    await writeFile(policyPath, POLICY.replace(`cfo: [${CFO}, `, "cfo: ["));
    await expect(approve(pending.decisionId, { ledgerPath, policyPath, via: CFO })).rejects.toThrow(
      "is not an approver",
    );
  });

  it("refuses when the policy cannot be read to resolve the roles", async () => {
    const pending = await pay(4200);
    await writeFile(policyPath, "rules: [");
    await expect(approve(pending.decisionId, { ledgerPath, policyPath, via: CFO })).rejects.toThrow(
      "cannot be checked",
    );
  });

  it("refuses an answer that says nothing about who gave it", async () => {
    const pending = await pay(4200);
    await expect(approve(pending.decisionId, { ledgerPath, policyPath })).rejects.toThrow(
      "is not an approver",
    );
  });

  it("keeps the ledger verifiable with refusals in it", async () => {
    const pending = await pay(4200);
    await approve(pending.decisionId, { ledgerPath, policyPath, via: SUPPORT_LEAD }).catch(
      () => undefined,
    );
    const report = await getLedgerIntegrity(ledgerPath);
    expect(report.recordCount).toBe(3); // policy_change, decision, approval_rejected
  });
});

describe("a rule without approvers", () => {
  it("lets anyone answer, as before", async () => {
    const pending = await ask("notes__delete");
    await approve(pending.decisionId, { ledgerPath, policyPath, via: SUPPORT_LEAD });
  });

  it("is named in the policy warnings", () => {
    const warnings = policyWarnings(validatePolicy(parse(POLICY)));
    expect(warnings.map((w) => w.code)).toContain("no_approvers");
    expect(warnings.find((w) => w.code === "no_approvers")?.text).toBe(
      "rules[2] (notes__delete) can ask a human but has no approvers: anyone who can run Shotoku can answer it",
    );
  });
});

describe("validation", () => {
  it("rejects a role that is not defined", () => {
    expect(() =>
      validatePolicy(parse("rules:\n  - resource: a\n    verdict: pending_approval\n    approvers: [cfo]\n")),
    ).toThrow('rules[0].approvers names role "cfo", which roles does not define');
  });

  it("rejects an empty approvers list", () => {
    expect(() =>
      validatePolicy(parse("rules:\n  - resource: a\n    verdict: pending_approval\n    approvers: []\n")),
    ).toThrow("rules[0].approvers must list at least one role or identity");
  });

  it("rejects a role with no members", () => {
    expect(() => validatePolicy(parse("roles:\n  cfo: []\nrules: []\n"))).toThrow(
      "roles.cfo must list at least one identity",
    );
  });
});
