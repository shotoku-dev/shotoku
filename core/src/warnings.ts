import type { Policy, PolicyRule } from "./types.js";
import { matchesPattern } from "./policy.js";
import { findToolMapping } from "./arguments.js";

/**
 * Things a policy allows that its author probably did not mean to. Warnings
 * never change a verdict; they are printed where a policy is loaded (the MCP
 * server's stderr, `shotoku status`, the dashboard, `shotoku policy check`).
 */
export interface PolicyWarning {
  readonly code: "no_approvers" | "no_total_budget" | "outbound_unrecorded";
  readonly text: string;
}

/** A wrapped tool the MCP server exposes, as the warnings need to see it. */
export interface UpstreamToolInfo {
  /** `<server>__<tool>`, the policy resource. */
  readonly resource: string;
  /**
   * From `outbound` in the upstreams file: true or false says it outright;
   * undefined lets the tool's name decide.
   */
  readonly outbound?: boolean;
}

export interface PolicyWarningOptions {
  readonly upstreamTools?: readonly UpstreamToolInfo[];
}

function label(rule: PolicyRule, index: number): string {
  return `rules[${index}] (${rule.resource})`;
}

/** A rule that can send a request to a human, rather than deciding it alone. */
function canAskAHuman(rule: PolicyRule): boolean {
  return rule.verdict === "pending_approval" || isSpendingRule(rule);
}

/** A rule that approves amounts: it has a limit to approve them under. */
function isSpendingRule(rule: PolicyRule): boolean {
  return (
    rule.verdict === "approved" &&
    (rule.maxAmount !== undefined || rule.maxDailyAmount !== undefined)
  );
}

/**
 * Whether some budget applies to every agent this rule can approve. A rule
 * with no `actor` applies to anyone, so only a `*` budget covers it; a rule
 * for `ap-agent` is covered by a budget whose pattern matches that name.
 */
function hasTotalBudget(rule: PolicyRule, policy: Policy): boolean {
  return (policy.budgets ?? []).some((budget) =>
    rule.actor === undefined ? budget.actor === "*" : matchesPattern(budget.actor, rule.actor),
  );
}

/**
 * Tool names that usually send data somewhere else. A guess, which is why
 * `outbound` in the upstreams file can say otherwise either way.
 */
const OUTBOUND_NAME =
  /(^|_)(send|e?mail|post|publish|upload|share|message|webhook|http|fetch|tweet|sms|notify|export)/i;

function isOutbound(tool: UpstreamToolInfo): boolean {
  if (tool.outbound !== undefined) return tool.outbound;
  const name = tool.resource.slice(tool.resource.indexOf("__") + 2);
  return OUTBOUND_NAME.test(name);
}

export function policyWarnings(
  policy: Policy,
  options: PolicyWarningOptions = {},
): PolicyWarning[] {
  const warnings: PolicyWarning[] = [];

  policy.rules.forEach((rule, index) => {
    if (canAskAHuman(rule) && rule.approvers === undefined) {
      warnings.push({
        code: "no_approvers",
        text: `${label(rule, index)} can ask a human but has no approvers: anyone who can run Shotoku can answer it`,
      });
    }
    if (isSpendingRule(rule) && !hasTotalBudget(rule, policy)) {
      warnings.push({
        code: "no_total_budget",
        text: `${label(rule, index)} approves spending, but no budget caps an agent's daily total: many payments under its limits all pass. Add a budgets entry.`,
      });
    }
  });

  for (const tool of options.upstreamTools ?? []) {
    if (!isOutbound(tool)) continue;
    if (findToolMapping(policy, tool.resource)?.show !== undefined) continue;
    warnings.push({
      code: "outbound_unrecorded",
      text: `${tool.resource} sends data out, and the ledger records only its argument names. Add a tools entry with show (e.g. show: [to]) to record where it went.`,
    });
  }

  return warnings;
}
