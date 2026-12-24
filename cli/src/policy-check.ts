import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorize,
  policyFingerprint,
  policyWarnings,
  readPolicyFile,
  type AuthorizationStatus,
  type AuthorizeRequest,
  type AuthorizeResponse,
} from "@shotoku/core";
import { formatPolicyWarnings } from "./format.js";

/**
 * `shotoku policy check` and `shotoku policy try`: see what a policy file
 * says, and what it decides, without recording anything in the ledger.
 */

const LABEL: Record<AuthorizationStatus, string> = {
  approved: "✓ APPROVED",
  denied: "✗ DENIED",
  pending_approval: "◷ PENDING APPROVAL",
};

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export interface CheckResult {
  readonly ok: boolean;
  readonly text: string;
}

export async function checkPolicy(policyPath: string): Promise<CheckResult> {
  const loaded = await readPolicyFile(policyPath);
  if (!loaded.policy) {
    return { ok: false, text: `✗ ${policyPath} is not valid\n  ${loaded.reason ?? "unknown problem"}` };
  }

  const policy = loaded.policy;
  const parts = [
    plural(policy.rules.length, "rule"),
    ...(policy.tools?.length ? [plural(policy.tools.length, "tool mapping")] : []),
    ...(policy.budgets?.length ? [plural(policy.budgets.length, "budget")] : []),
    ...(policy.roles ? [plural(Object.keys(policy.roles).length, "role")] : []),
    `currency ${policy.currency ?? "USD"}`,
    `default ${policy.defaultVerdict ?? "pending_approval"}`,
    policyFingerprint(policy).slice(0, 19),
  ];
  const warnings = formatPolicyWarnings(policyWarnings(policy));
  return {
    ok: true,
    text: [`✓ ${policyPath} is valid`, `  ${parts.join(" · ")}`, ...(warnings ? ["", warnings] : [])].join("\n"),
  };
}

export interface TryPolicyOptions {
  readonly policyPath: string;
  /** The real ledger: copied when `fromLedger`, never written. */
  readonly ledgerPath: string;
  readonly request: AuthorizeRequest;
  /** Tool arguments, read through the policy's `tools` mapping. */
  readonly arguments?: Readonly<Record<string, unknown>>;
  /** How many times to make the request, in order. */
  readonly times: number;
  /** Start from a copy of the ledger (today's totals, approvals, denials) instead of an empty one. */
  readonly fromLedger: boolean;
}

export interface TryResult {
  readonly responses: readonly AuthorizeResponse[];
  readonly text: string;
}

/**
 * Runs the real `authorize()` against a throwaway ledger in a temporary
 * directory, deleted afterwards: the same code path as a real call, and
 * nothing recorded where it counts. With `times`, each approved attempt
 * counts toward the next, so daily and per-supplier limits can be tried.
 */
export async function tryPolicy(options: TryPolicyOptions): Promise<TryResult> {
  const scratch = await mkdtemp(join(tmpdir(), "shotoku-policy-try-"));
  try {
    const ledgerPath = join(scratch, "decisions.jsonl");
    const copied = options.fromLedger && existsSync(options.ledgerPath);
    if (copied) await copyFile(options.ledgerPath, ledgerPath);

    const responses: AuthorizeResponse[] = [];
    for (let i = 0; i < options.times; i++) {
      responses.push(
        await authorize(options.request, {
          policyPath: options.policyPath,
          ledgerPath,
          ...(options.arguments !== undefined ? { arguments: options.arguments } : {}),
        }),
      );
    }

    const against = copied ? `a copy of ${options.ledgerPath}` : "an empty ledger";
    const lines = [`Trying ${options.policyPath} against ${against}. Nothing is recorded.`];
    responses.forEach((response, index) => {
      lines.push("", `${index + 1}. ${LABEL[response.status]}`);
      for (const reason of response.reasons) lines.push(`   • ${reason.text}`);
    });
    return { responses, text: lines.join("\n") };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
