import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DEFAULT_GRANT_TTL_SECONDS,
  grantTtlSeconds,
  readApprovals,
  readDecisions,
  readPolicyFile,
  toUserSafeMessage,
  type ApprovalEntry,
  type LedgerEntry,
} from "@shotoku/core";
import { shownArguments } from "../details.js";

/**
 * `shotoku notify --webhook <url>`: posts each new request that needs a human,
 * and each answer, to an address of the user's choosing, so an application
 * learns at once instead of rereading the ledger. It never decides anything:
 * an address that is down delays a notification, not a decision.
 *
 * The payload carries what Telegram shows, and nothing else of the request:
 * agent, tool, amount, counterparty, the arguments the policy lists under
 * `show`, and the reasons.
 */

export interface WebhookNotifierOptions {
  readonly url: string;
  /** Signs each body with HMAC-SHA256 in `X-Shotoku-Signature`. */
  readonly secret?: string;
  readonly ledgerPath: string;
  /** For `grantTtlSeconds`, to say until when an approval can be used. */
  readonly policyPath?: string;
  /** Records older than this are not announced. */
  readonly since: Date;
  readonly log: (line: string) => void;
  /** Waits between attempts. Three attempts by default: now, after 1 s, after 5 s. */
  readonly retryDelaysMs?: readonly number[];
}

export interface WebhookNotifier {
  /** Posts what is new in the ledger since the last check. */
  check(): Promise<void>;
}

const DEFAULT_RETRY_DELAYS_MS = [1_000, 4_000] as const;
const REQUEST_TIMEOUT_MS = 10_000;

/** Why `url` cannot be used, or undefined. https, or http to this machine. */
export function webhookUrlProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `--webhook is not a valid address: ${url}`;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && local)) return undefined;
  return "--webhook must be an https:// address (http:// only for localhost)";
}

function requestFields(entry: LedgerEntry): Record<string, unknown> {
  const { request } = entry;
  const shown = Object.fromEntries(shownArguments(request));
  return {
    decisionId: entry.decisionId,
    requestedAt: entry.timestamp,
    actor: request.actor,
    action: request.action,
    resource: request.resource,
    ...(request.rail !== undefined ? { rail: request.rail } : {}),
    ...(request.amount !== undefined ? { amount: request.amount } : {}),
    ...(request.currency !== undefined ? { currency: request.currency } : {}),
    ...(request.recipient !== undefined ? { recipient: request.recipient } : {}),
    ...(Object.keys(shown).length > 0 ? { shown } : {}),
    reasons: entry.response.reasons.map((reason) => reason.text),
    ...(entry.approvers !== undefined ? { approvers: entry.approvers } : {}),
  };
}

export function createWebhookNotifier(options: WebhookNotifierOptions): WebhookNotifier {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const posted = new Set<string>();

  async function post(event: "pending" | "answered", id: string, payload: object): Promise<void> {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "shotoku-webhook",
      "x-shotoku-event": event,
      "x-shotoku-delivery": id,
    };
    if (options.secret) {
      headers["x-shotoku-signature"] =
        `sha256=${createHmac("sha256", options.secret).update(body).digest("hex")}`;
    }

    let problem = "";
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (attempt > 0) await sleep(delays[attempt - 1]!);
      try {
        const response = await fetch(options.url, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (response.ok) {
          options.log(`→ ${event} ${id} posted`);
          return;
        }
        problem = `HTTP ${response.status}`;
      } catch (error) {
        problem = toUserSafeMessage(error);
      }
    }
    options.log(
      `Could not post ${event} ${id} to ${options.url}: ${problem} after ${delays.length + 1} attempts`,
    );
  }

  async function ttlSeconds(): Promise<number> {
    if (options.policyPath === undefined) return DEFAULT_GRANT_TTL_SECONDS;
    const loaded = await readPolicyFile(options.policyPath);
    return loaded.policy ? grantTtlSeconds(loaded.policy) : DEFAULT_GRANT_TTL_SECONDS;
  }

  async function check(): Promise<void> {
    const decisions = await readDecisions(options.ledgerPath);
    const approvals: readonly ApprovalEntry[] = await readApprovals(options.ledgerPath);
    const byId = new Map(decisions.map((entry) => [entry.decisionId, entry]));

    for (const entry of decisions) {
      if (entry.response.status !== "pending_approval") continue;
      if (new Date(entry.timestamp) < options.since || posted.has(entry.decisionId)) continue;
      // Marked before posting: a failed delivery is reported, not repeated
      // every second.
      posted.add(entry.decisionId);
      await post("pending", entry.decisionId, { event: "pending", ...requestFields(entry) });
    }

    for (const approval of approvals) {
      if (new Date(approval.timestamp) < options.since || posted.has(approval.approvalId)) continue;
      const entry = byId.get(approval.decisionId);
      if (!entry) continue;
      posted.add(approval.approvalId);
      const retryBy =
        approval.verdict === "approved"
          ? {
              retryBy: new Date(
                Date.parse(approval.timestamp) + (await ttlSeconds()) * 1000,
              ).toISOString(),
            }
          : {};
      await post("answered", approval.approvalId, {
        event: "answered",
        ...requestFields(entry),
        verdict: approval.verdict,
        approvalId: approval.approvalId,
        answeredAt: approval.timestamp,
        ...(approval.via !== undefined ? { via: approval.via } : {}),
        ...retryBy,
      });
    }
  }

  return { check };
}
