import { createHash } from "node:crypto";
import { toMicros } from "./money.js";
import { canonicalJson } from "./integrity.js";
import type { AuthorizeRequest, OpenDenial, OpenGrant, Policy } from "./types.js";
import { normalizeRecipient } from "./recipient.js";

/**
 * One-shot grants.
 *
 * Before these existed, `shotoku approve` wrote an audit record and changed
 * nothing else: `evaluatePolicy` never read approvals, so an agent retrying an
 * approved action got a fresh decision with the same pending verdict, forever.
 * The MCP server told agents to approve and retry, which could not work.
 *
 * A grant is created when a human approves a pending decision, and is redeemed
 * by the next request whose signature matches. Exactly once — a second identical
 * call produces a new pending decision, because "approve this action" is not
 * "approve this action from now on". Standing permission is what `policy.yaml`
 * is for.
 */

/** Fifteen minutes. Long enough for a human to switch windows and read. */
export const DEFAULT_GRANT_TTL_SECONDS = 900;

export function grantTtlSeconds(policy: Policy): number {
  const configured = policy.grantTtlSeconds;
  return configured !== undefined && Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_GRANT_TTL_SECONDS;
}

/**
 * What a human is understood to have approved.
 *
 * `resource` alone is far too coarse. For MCP the resource is `<server>__<tool>`
 * (see mcp/src/wrap.ts), so a signature without `fingerprint` would let a human
 * who approved `fs__write_file` for one path hand the agent a grant redeemable
 * against any other path — a confused-deputy escalation, and an invisible one.
 *
 * `amount` is compared exactly, in integer micro-units. "Anything up to the
 * approved amount" would be a budget bypass, and would teach an agent to shave
 * the number until something clears.
 *
 * `recipient` and `currency` are included only when present, so signatures of
 * requests that never carried one are unchanged by their introduction.
 */
export function grantSignature(request: AuthorizeRequest): string {
  const parts = {
    actor: request.actor,
    action: request.action,
    rail: request.rail ?? null,
    resource: request.resource,
    amount: request.amount === undefined ? null : toMicros(request.amount),
    fingerprint: request.fingerprint ?? null,
    ...(request.recipient !== undefined
      ? { recipient: normalizeRecipient(request.recipient) }
      : {}),
    ...(request.currency !== undefined ? { currency: request.currency.toUpperCase() } : {}),
  };

  return createHash("sha256").update(canonicalJson(parts)).digest("hex");
}

/**
 * Digest of an arbitrary payload, for callers that want to bind an approval to
 * request details the resource string does not carry. Values are hashed, never
 * stored: the ledger records argument *keys* on purpose, because tool arguments
 * routinely carry secrets.
 */
export function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function isGrantExpired(
  grant: OpenGrant,
  ttlSeconds: number,
  now: Date,
): boolean {
  const approvedAt = new Date(grant.approvedAt).getTime();
  if (Number.isNaN(approvedAt)) return true;
  return now.getTime() - approvedAt > ttlSeconds * 1_000;
}

/** The oldest unexpired grant matching this request, if any. */
export function findRedeemableGrant(
  request: AuthorizeRequest,
  grants: readonly OpenGrant[],
  ttlSeconds: number,
  now: Date,
): OpenGrant | undefined {
  const signature = grantSignature(request);

  return grants
    .filter(
      (grant) =>
        grant.signature === signature && !isGrantExpired(grant, ttlSeconds, now),
    )
    .sort((a, b) => a.approvedAt.localeCompare(b.approvedAt))[0];
}

/**
 * Twenty-four hours. A human who said no to a request should not be asked the
 * same question again by an agent that simply retries.
 */
export const DEFAULT_DENIAL_TTL_SECONDS = 86_400;

export function denialTtlSeconds(policy: Policy): number {
  const configured = policy.denialTtlSeconds;
  return configured !== undefined && Number.isFinite(configured) && configured >= 0
    ? configured
    : DEFAULT_DENIAL_TTL_SECONDS;
}

/**
 * What a human denial covers beyond the identical request: the same agent,
 * the same tool (action, rail, resource) and the same recipient, whatever the
 * amount or the other arguments. Without it, an agent told no at €149 could
 * ask €148, then €100 under the limit, and be approved with no human.
 *
 * A request without a recipient is scoped to the agent and tool alone.
 */
export function denialScope(request: AuthorizeRequest): string {
  const parts = {
    actor: request.actor,
    action: request.action,
    rail: request.rail ?? null,
    resource: request.resource,
    recipient: request.recipient !== undefined ? normalizeRecipient(request.recipient) : null,
  };
  return createHash("sha256").update(canonicalJson(parts)).digest("hex");
}

function isDenialActive(denial: OpenDenial, ttlSeconds: number, now: Date): boolean {
  const deniedAt = new Date(denial.deniedAt).getTime();
  return !Number.isNaN(deniedAt) && now.getTime() - deniedAt <= ttlSeconds * 1_000;
}

/** The most recent unexpired denial in this request's scope, if any. */
export function findScopedDenial(
  request: AuthorizeRequest,
  denials: readonly OpenDenial[],
  ttlSeconds: number,
  now: Date,
): OpenDenial | undefined {
  if (ttlSeconds === 0) return undefined;
  const scope = denialScope(request);
  return denials
    .filter((denial) => denial.scope === scope && isDenialActive(denial, ttlSeconds, now))
    .sort((a, b) => b.deniedAt.localeCompare(a.deniedAt))[0];
}

/** The most recent unexpired denial of exactly this request, if any. */
export function findActiveDenial(
  request: AuthorizeRequest,
  denials: readonly OpenDenial[],
  ttlSeconds: number,
  now: Date,
): OpenDenial | undefined {
  if (ttlSeconds === 0) return undefined;
  const signature = grantSignature(request);

  return denials
    .filter((denial) => denial.signature === signature && isDenialActive(denial, ttlSeconds, now))
    .sort((a, b) => b.deniedAt.localeCompare(a.deniedAt))[0];
}
