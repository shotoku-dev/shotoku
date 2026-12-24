import { setTimeout as sleep } from "node:timers/promises";
import { readPolicyFile } from "./authorize.js";
import { DEFAULT_GRANT_TTL_SECONDS, grantTtlSeconds } from "./grant.js";
import { getApprovalForDecision, getDecisionById } from "./ledger.js";
import type { ApprovalEntry } from "./types.js";

export interface WaitForAnswerOptions {
  readonly ledgerPath: string;
  /** For `grantTtlSeconds`, to say when an approval expires. Defaults to 15 minutes. */
  readonly policyPath?: string;
  /** How long to wait. Defaults to 15 minutes. */
  readonly timeoutMs?: number;
  /** How often to look at the ledger. Defaults to 500 ms. */
  readonly pollMs?: number;
  /** Stops waiting; the result is then `pending_approval`. */
  readonly signal?: AbortSignal;
}

export type WaitForAnswerResult =
  | {
      readonly status: "approved";
      readonly approval: ApprovalEntry;
      /**
       * Make the same call again before this time: after it the approval
       * expires, and the call is a new question.
       */
      readonly retryBy: string;
    }
  | { readonly status: "denied"; readonly approval: ApprovalEntry }
  | { readonly status: "pending_approval" };

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_POLL_MS = 500;

/**
 * Waits until a human approves or denies a pending decision, from any
 * process: the terminal, the TUI, the dashboard, Telegram. Returns
 * `pending_approval` when the time runs out or `signal` aborts, never
 * `approved` without an approval in the ledger.
 *
 * It only reports the answer. To act on an approval, make the same call
 * again (`authorize()` or the wrapped tool) before `retryBy`.
 */
export async function waitForAnswer(
  decisionId: string,
  options: WaitForAnswerOptions,
): Promise<WaitForAnswerResult> {
  const decision = await getDecisionById(options.ledgerPath, decisionId);
  if (!decision) throw new Error(`Decision "${decisionId}" not found.`);
  if (decision.response.status !== "pending_approval") {
    throw new Error(
      `Decision "${decisionId}" is not waiting for a human (status: ${decision.response.status}).`,
    );
  }

  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  for (;;) {
    const approval = await getApprovalForDecision(options.ledgerPath, decisionId);
    if (approval?.verdict === "denied") return { status: "denied", approval };
    if (approval?.verdict === "approved") {
      const ttl = await ttlSeconds(options.policyPath);
      const retryBy = new Date(Date.parse(approval.timestamp) + ttl * 1000).toISOString();
      return { status: "approved", approval, retryBy };
    }

    const left = deadline - Date.now();
    if (left <= 0 || options.signal?.aborted) return { status: "pending_approval" };
    try {
      await sleep(Math.min(pollMs, left), undefined, options.signal ? { signal: options.signal } : {});
    } catch {
      return { status: "pending_approval" };
    }
  }
}

async function ttlSeconds(policyPath: string | undefined): Promise<number> {
  if (policyPath === undefined) return DEFAULT_GRANT_TTL_SECONDS;
  const loaded = await readPolicyFile(policyPath);
  return loaded.policy ? grantTtlSeconds(loaded.policy) : DEFAULT_GRANT_TTL_SECONDS;
}
