import { currentTime, type Clock } from "./clock.js";
import { randomBytes } from "node:crypto";
import type { ApprovalEntry, LedgerEntry } from "./types.js";
import {
  appendApproval,
  appendApprovalRejection,
  getApprovalForDecision,
  getDecisionById,
  withLedgerLock,
} from "./ledger.js";
import { readPolicyFile } from "./authorize.js";
import { ShotokuError } from "./errors.js";

function approvalId(): string {
  return `apr_${randomBytes(6).toString("hex")}`;
}

function attemptId(): string {
  return `atr_${randomBytes(6).toString("hex")}`;
}

export interface ApproveOptions {
  readonly ledgerPath: string;
  /**
   * Who is answering, as the channel knows them; recorded on the approval
   * (see `ApprovalEntry.via`) and checked against the decision's approvers.
   */
  readonly via?: string;
  /**
   * The policy, to resolve the roles a decision's approvers name. Needed only
   * for decisions that name a role; without it, such a decision cannot be
   * answered.
   */
  readonly policyPath?: string;
  /** The current time, as for `authorize()`. Defaults to `SHOTOKU_CLOCK_FILE`, else system time. */
  readonly clock?: Clock;
}

/**
 * Why `via` may not answer this decision, or undefined when it may. Fails
 * closed: an unreadable policy, a role it no longer defines, or an answer
 * with no identity all refuse.
 */
async function approverProblem(
  decision: LedgerEntry,
  options: ApproveOptions,
): Promise<string | undefined> {
  const approvers = decision.approvers;
  if (approvers === undefined) return undefined;

  const needs = approvers.join(", ");
  let roles: Readonly<Record<string, readonly string[]>> = {};
  if (approvers.some((approver) => !approver.includes(":"))) {
    const loaded = options.policyPath ? await readPolicyFile(options.policyPath) : undefined;
    if (!loaded?.policy) {
      return `The approvers of this decision (${needs}) cannot be checked: ${
        loaded?.reason ?? "no policy file was given to resolve its roles"
      }`;
    }
    roles = loaded.policy.roles ?? {};
  }

  const allowed = new Set(
    approvers.flatMap((approver) =>
      approver.includes(":") ? [approver] : Object.hasOwn(roles, approver) ? [...roles[approver]!] : [],
    ),
  );
  const who = options.via ?? "An answer with no identity";
  return options.via !== undefined && allowed.has(options.via)
    ? undefined
    : `${who} is not an approver for this decision (needs: ${needs})`;
}

async function resolve(
  decisionId: string,
  verdict: "approved" | "denied",
  options: ApproveOptions,
): Promise<ApprovalEntry> {
  return withLedgerLock(options.ledgerPath, async () => {
    const decision = await getDecisionById(options.ledgerPath, decisionId);
    if (!decision) {
      throw new Error(`Decision "${decisionId}" not found.`);
    }

    if (decision.response.status !== "pending_approval") {
      throw new Error(
        `Decision "${decisionId}" is not pending approval (status: ${decision.response.status}).`,
      );
    }

    const existing = await getApprovalForDecision(options.ledgerPath, decisionId);
    if (existing) {
      throw new Error(
        `Decision "${decisionId}" was already ${existing.verdict} as ${existing.approvalId}.`,
      );
    }

    const problem = await approverProblem(decision, options);
    if (problem !== undefined) {
      // On the record, so an attempt to answer for someone else is audited.
      await appendApprovalRejection(
        {
          kind: "approval_rejected",
          attemptId: attemptId(),
          decisionId,
          verdict,
          ...(options.via ? { via: options.via } : {}),
          reason: problem,
          timestamp: currentTime(options.clock).toISOString(),
        },
        options.ledgerPath,
      );
      throw new ShotokuError("approval_forbidden", problem);
    }

    const entry: ApprovalEntry = {
      kind: "approval",
      approvalId: approvalId(),
      decisionId,
      verdict,
      timestamp: currentTime(options.clock).toISOString(),
      ...(options.via ? { via: options.via } : {}),
    };

    await appendApproval(entry, options.ledgerPath);
    return entry;
  });
}

export function approve(
  decisionId: string,
  options: ApproveOptions,
): Promise<ApprovalEntry> {
  return resolve(decisionId, "approved", options);
}

export function deny(
  decisionId: string,
  options: ApproveOptions,
): Promise<ApprovalEntry> {
  return resolve(decisionId, "denied", options);
}
