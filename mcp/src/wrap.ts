import {
  authorize,
  fingerprintOf,
  type AuthorizationStatus,
  type Explanation,
  type ReasonItem,
} from "@shotoku/core";
import type { PriceQuote } from "./pricing.js";

/** Separator between an upstream server name and its tool name. */
const SEPARATOR = "__";

/**
 * The name a wrapped upstream tool is exposed under, e.g.
 * `github` + `create_issue` → `github__create_issue`.
 *
 * This same string is used as the policy `resource`, so one identifier covers
 * both what the agent calls and what the policy matches — glob rules like
 * `github__*` work directly.
 */
export function wrappedToolName(server: string, tool: string): string {
  return `${server}${SEPARATOR}${tool}`;
}

/** Split a wrapped tool name back into its server and tool. Null if not wrapped. */
export function parseWrappedToolName(
  name: string,
): { readonly server: string; readonly tool: string } | null {
  const index = name.indexOf(SEPARATOR);
  if (index <= 0) return null;

  const server = name.slice(0, index);
  const tool = name.slice(index + SEPARATOR.length);
  if (!server || !tool) return null;

  return { server, tool };
}

/** `pass` → forward to the upstream server; `block` → refuse the call. */
export type WrapOutcome = "pass" | "block";

export interface WrapDecision {
  readonly outcome: WrapOutcome;
  readonly status: AuthorizationStatus;
  readonly decisionId: string;
  readonly reasons: readonly ReasonItem[];
  readonly explanation: Explanation;
  /** Signed receipt, on approved calls when a receipt secret is configured. */
  readonly receipt?: string;
}

export interface WrapAuthorizeOptions {
  readonly policyPath: string;
  readonly ledgerPath: string;
  readonly actor: string;
  /** SHOTOKU_RECEIPT_SECRET: approved calls then carry a signed receipt. */
  readonly receiptSecret?: string;
}

/**
 * The gate for a wrapped MCP tool call — the MCP twin of the HTTP gateway.
 * Maps the call onto an `AuthorizeRequest`, runs the *same* `authorize()` the
 * CLI and gateway use, and collapses the verdict to pass/block.
 *
 * Modelled as `action: "mcp_tool"` on the `mcp` rail, with the wrapped tool name
 * as the resource. Only the argument *keys* are recorded in the audit context —
 * never the values — because tool arguments routinely carry secrets.
 *
 * `quote` is what a pricer said the call costs (see `pricing.ts`). Without one
 * the request has no amount, and a rule with a limit holds it for a human.
 *
 * The arguments themselves go to `authorize()` too, so a policy's `tools:`
 * section can read amount, currency and counterparty from them — and, where it
 * does, it takes precedence over the quote. Only the values the mapping lists
 * under `show` are recorded.
 */
export async function authorizeToolCall(
  server: string,
  tool: string,
  args: Record<string, unknown>,
  options: WrapAuthorizeOptions,
  quote?: PriceQuote,
): Promise<WrapDecision> {
  const response = await authorize(
    {
      actor: options.actor,
      action: "mcp_tool",
      resource: wrappedToolName(server, tool),
      rail: "mcp",
      ...(quote ? { amount: quote.amount } : {}),
      // Binds a human approval to these exact arguments. Without it, approving
      // a write to one path would issue a grant the agent could redeem against
      // any other -- the resource is only `<server>__<tool>`. The digest is
      // recorded; the values are not.
      fingerprint: fingerprintOf(args),
      context: {
        server,
        tool,
        argumentKeys: Object.keys(args),
        ...(quote ? { amountSource: quote.source } : {}),
      },
    },
    {
      policyPath: options.policyPath,
      ledgerPath: options.ledgerPath,
      arguments: args,
      ...(options.receiptSecret !== undefined ? { receiptSecret: options.receiptSecret } : {}),
    },
  );

  return {
    outcome: response.approved ? "pass" : "block",
    status: response.status,
    decisionId: response.decisionId,
    reasons: response.reasons,
    explanation: response.explanation,
    ...(response.receipt !== undefined ? { receipt: response.receipt } : {}),
  };
}

/** `_meta` key of the receipt forwarded to the upstream server. */
export const RECEIPT_META_KEY = "dev.shotoku/receipt";
/** `_meta` key of the decision the receipt was issued for. */
export const DECISION_META_KEY = "dev.shotoku/decision";

/**
 * What the upstream server is told about the decision, in the MCP request's
 * `_meta`: the signed receipt and its decision. An upstream that holds the
 * receipt secret can then refuse any call that did not come through Shotoku
 * (`verifyReceipt()`), with no change to its tool schemas. Undefined when
 * there is no receipt, so upstreams see exactly what they saw before.
 */
export function upstreamMeta(decision: WrapDecision): Record<string, string> | undefined {
  if (decision.receipt === undefined) return undefined;
  return { [DECISION_META_KEY]: decision.decisionId, [RECEIPT_META_KEY]: decision.receipt };
}

/**
 * What the agent gets back when Shotoku refuses a wrapped tool call. It states
 * plainly that the agent cannot approve this itself — a human must do it
 * out-of-band — which is the whole point of the separation.
 */
export function blockedToolMessage(decision: WrapDecision): string {
  const lines = [
    `Blocked by Shotoku — this action was not authorized.`,
    `  status:   ${decision.status}`,
    `  decision: ${decision.decisionId}`,
    `  reason:   ${decision.explanation.summary}`,
  ];

  if (decision.status === "pending_approval") {
    lines.push(
      `  A human must approve this out-of-band (\`shotoku approve ${decision.decisionId}\`,`,
      `  the Shotoku TUI, or their phone). You cannot approve it yourself — ask the user.`,
      `  Once they approve, retry this exact call: the approval is redeemable once,`,
      `  for these arguments only. Changing anything requires a new approval.`,
    );
  } else {
    lines.push(`  This is a final denial. Do not retry; tell the user why.`);
  }

  return lines.join("\n");
}
