import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { policyWarnings } from "../warnings.js";
import { validatePolicy } from "../validation.js";

const policy = (yaml: string) => validatePolicy(parse(yaml));

/**
 * Finding 3: 20 payments of €2,000 to 10 suppliers in a minute were all
 * approved. Each was under the per-invoice and per-supplier limits; nothing
 * capped the agent's total, and nothing told the author.
 */
describe("a spending rule without a total budget", () => {
  const SPENDING = `
rules:
  - resource: bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    approvers: ["cli:cfo@desk"]
`;

  it("is reported", () => {
    expect(policyWarnings(policy(SPENDING))).toEqual([
      {
        code: "no_total_budget",
        text: "rules[0] (bank__pay_invoice) approves spending, but no budget caps an agent's daily total: many payments under its limits all pass. Add a budgets entry.",
      },
    ]);
  });

  it("is covered by a budget for every agent", () => {
    const covered = `${SPENDING}budgets:\n  - actor: "*"\n    maxDailyAmount: 20000\n`;
    expect(policyWarnings(policy(covered))).toEqual([]);
  });

  it("is covered by a budget matching the rule's own agent", () => {
    const scoped = SPENDING.replace("verdict: approved", "actor: ap-agent\n    verdict: approved");
    expect(
      policyWarnings(policy(`${scoped}budgets:\n  - actor: "ap-*"\n    maxDailyAmount: 20000\n`)),
    ).toEqual([]);
  });

  it("is not covered by a budget for another agent", () => {
    const other = `${SPENDING}budgets:\n  - actor: support-agent\n    maxDailyAmount: 500\n`;
    expect(policyWarnings(policy(other)).map((w) => w.code)).toEqual(["no_total_budget"]);
  });

  it("does not concern rules that move no money", () => {
    expect(
      policyWarnings(policy("rules:\n  - resource: notes__get_*\n    verdict: approved\n")),
    ).toEqual([]);
  });
});

/**
 * Finding 7: an email to an outside address was allowed, and the ledger kept
 * the argument names (to, subject, body), not who it went to.
 */
describe("a tool that sends data out", () => {
  const NONE = "rules:\n  - resource: mail__*\n    verdict: approved\n";

  it("is reported when nothing records its arguments", () => {
    expect(
      policyWarnings(policy(NONE), { upstreamTools: [{ resource: "mail__send_email" }] }),
    ).toEqual([
      {
        code: "outbound_unrecorded",
        text: "mail__send_email sends data out, and the ledger records only its argument names. Add a tools entry with show (e.g. show: [to]) to record where it went.",
      },
    ]);
  });

  it("is quiet once a mapping shows an argument", () => {
    const shown = `${NONE}tools:\n  - resource: mail__send_email\n    show: [to]\n`;
    expect(
      policyWarnings(policy(shown), { upstreamTools: [{ resource: "mail__send_email" }] }),
    ).toEqual([]);
  });

  it("is found by name, or by an explicit marker", () => {
    const tools = [
      { resource: "crm__export_contacts", outbound: true },
      { resource: "notes__search" },
      { resource: "chat__post_message" },
      { resource: "web__fetch_url" },
    ];
    expect(
      policyWarnings(policy(NONE), { upstreamTools: tools }).map((w) => w.text.split(" ")[0]),
    ).toEqual(["crm__export_contacts", "chat__post_message", "web__fetch_url"]);
  });

  it("can be marked as not sending anything", () => {
    expect(
      policyWarnings(policy(NONE), {
        upstreamTools: [{ resource: "chat__post_message", outbound: false }],
      }),
    ).toEqual([]);
  });
});
