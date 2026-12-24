import type { Policy, PolicyRule } from "./types.js";

/**
 * Things a policy allows that its author probably did not mean to. Warnings
 * never change a verdict; they are printed where a policy is loaded (the MCP
 * server's stderr, `shotoku status`, the dashboard, `shotoku policy check`).
 */
export interface PolicyWarning {
  readonly code: "no_approvers";
  readonly text: string;
}

function label(rule: PolicyRule, index: number): string {
  return `rules[${index}] (${rule.resource})`;
}

/** A rule that can send a request to a human, rather than deciding it alone. */
function canAskAHuman(rule: PolicyRule): boolean {
  if (rule.verdict === "pending_approval") return true;
  return (
    rule.verdict === "approved" &&
    (rule.maxAmount !== undefined || rule.maxDailyAmount !== undefined)
  );
}

export function policyWarnings(policy: Policy): PolicyWarning[] {
  const warnings: PolicyWarning[] = [];

  policy.rules.forEach((rule, index) => {
    if (canAskAHuman(rule) && rule.approvers === undefined) {
      warnings.push({
        code: "no_approvers",
        text: `${label(rule, index)} can ask a human but has no approvers: anyone who can run Shotoku can answer it`,
      });
    }
  });

  return warnings;
}
