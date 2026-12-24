import type {
  AuthorizeRequest,
  EvaluationResult,
  GrantReference,
  HeldCheck,
  LedgerSnapshot,
  Policy,
  PolicyRule,
  ReasonItem,
} from "./types.js";
import { DEFAULT_CURRENCY, formatMoney, toMicros, fromMicros } from "./money.js";
import {
  denialTtlSeconds,
  findActiveDenial,
  findScopedDenial,
  findRedeemableGrant,
  grantTtlSeconds,
} from "./grant.js";
import { normalizeRecipient, recipientTotalKey } from "./recipient.js";

function ledgerKey(actor: string, resource: string): string {
  return `${actor}|${resource}`;
}

/** The currency every amount in this policy is in. */
export function policyCurrency(policy: Policy): string {
  return (policy.currency ?? DEFAULT_CURRENCY).toUpperCase();
}

/**
 * The request's currency when it carries an amount in a currency other than
 * the policy's, else undefined. Such an amount is never compared to limits:
 * 1900 GBP is not 1900 EUR, and Shotoku does not convert.
 */
function foreignCurrency(request: AuthorizeRequest, policy: Policy): string | undefined {
  if (request.amount === undefined || request.currency === undefined) return undefined;
  const currency = request.currency.toUpperCase();
  return currency !== policyCurrency(policy) ? currency : undefined;
}

/**
 * Match a value against a rule pattern. `*` is a wildcard for any run of
 * characters (e.g. `api.openai.com/v1/*`, `*.openai.com`, `team-*`); every other
 * character is matched literally. A pattern with no `*` must match exactly.
 */
function patternMatches(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value;

  const regex = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&") // escape regex metacharacters (incl. *)
    .replace(/\\\*/g, ".*"); // then turn the escaped wildcards back into ".*"

  return new RegExp(`^${regex}$`).test(value);
}

function matchesRule(request: AuthorizeRequest, rule: PolicyRule): boolean {
  if (rule.actor !== undefined && !patternMatches(rule.actor, request.actor)) {
    return false;
  }
  if (!patternMatches(rule.resource, request.resource)) return false;

  if (rule.actions && !rule.actions.includes(request.action)) return false;
  if (rule.rails && (request.rail === undefined || !rule.rails.includes(request.rail))) {
    return false;
  }
  if (rule.recipients) {
    if (request.recipient === undefined) return false;
    const recipient = normalizeRecipient(request.recipient);
    if (!rule.recipients.some((allowed) => normalizeRecipient(allowed) === recipient)) {
      return false;
    }
  }

  return true;
}

/** Whether `value` matches a rule or budget pattern (`*` wildcard). */
export function matchesPattern(pattern: string, value: string): boolean {
  return patternMatches(pattern, value);
}

/**
 * The rule `evaluatePolicy` would apply to this request: the first that
 * matches, or undefined. For views that show a limit next to what was spent.
 */
export function findMatchingRule(
  request: AuthorizeRequest,
  policy: Policy,
): PolicyRule | undefined {
  return policy.rules.find((rule) => matchesRule(request, rule));
}

export function evaluatePolicy(
  request: AuthorizeRequest,
  policy: Policy,
  ledger: LedgerSnapshot,
): EvaluationResult {
  return applyBudgets(evaluateRules(request, policy, ledger), request, policy, ledger);
}

function evaluateRules(
  request: AuthorizeRequest,
  policy: Policy,
  ledger: LedgerSnapshot,
): EvaluationResult {
  if (request.amount !== undefined) {
    if (!Number.isFinite(request.amount) || request.amount < 0) {
      return {
        status: "denied",
        reasons: [{ type: "blocked", text: "amount must be non-negative" }],
      };
    }
  }

  const matchedRule = findMatchingRule(request, policy);

  if (!matchedRule) {
    const defaultVerdict = policy.defaultVerdict ?? "pending_approval";
    const reason: ReasonItem =
      defaultVerdict === "pending_approval"
        ? { type: "escalated", text: `${request.resource} is not on the allowlist` }
        : { type: "blocked", text: `${request.resource} is not on the allowlist` };

    return defaultVerdict === "pending_approval"
      ? { status: defaultVerdict, reasons: [reason], held: ["rule"] }
      : { status: defaultVerdict, reasons: [reason] };
  }

  const reasons: ReasonItem[] = [
    { type: "policy_match", text: `${request.resource} matched rule` },
  ];

  if (matchedRule.verdict === "pending_approval") {
    return { status: "pending_approval", reasons, held: ["rule"] };
  }
  if (matchedRule.verdict !== "approved") {
    return { status: matchedRule.verdict, reasons };
  }

  const currency = policyCurrency(policy);
  const money = (value: number): string => formatMoney(value, currency);
  const foreign = foreignCurrency(request, policy);
  const amount = foreign === undefined ? request.amount : undefined;

  // A missing amount is not a zero amount. The limits below cannot be checked
  // without one, and the call that omits it can be the most expensive there is
  // (PayPal's create_refund without an amount refunds the whole capture). So a
  // human decides, and a grant from that approval is what lets the retry pass.
  // An amount in another currency is as good as missing.
  if (amount === undefined) {
    const limits = [
      matchedRule.maxAmount !== undefined
        ? `${money(matchedRule.maxAmount)} per-transaction limit`
        : undefined,
      matchedRule.maxDailyAmount !== undefined
        ? `${money(matchedRule.maxDailyAmount)} daily limit`
        : undefined,
    ].filter((limit): limit is string => limit !== undefined);

    if (limits.length > 0) {
      const lead =
        foreign !== undefined
          ? `Amount is in ${foreign} but this policy's limits are in ${currency}`
          : "Amount unknown";
      return {
        status: "pending_approval",
        reasons: [
          ...reasons,
          {
            type: "escalated",
            text: `${lead}; the ${limits.join(" and ")} cannot be checked`,
          },
        ],
        held: ["amount"],
      };
    }
  }

  // Every limit is checked before the verdict. Stopping at the first one that
  // asks a human would hide a later one that denies, and approving the
  // question would then spend past it.
  const held: HeldCheck[] = [];
  const exceeded = (
    limit: "maxAmount" | "maxDailyAmount",
    check: "limit_check" | "budget_check",
    text: string,
  ): EvaluationResult | undefined => {
    if (overLimitVerdict(matchedRule, limit) === "pending_approval") {
      held.push(limit);
      reasons.push({ type: "escalated", text });
      return undefined;
    }
    return denied(reasons, { type: check, text });
  };

  if (amount !== undefined && matchedRule.maxAmount !== undefined) {
    if (toMicros(amount) > toMicros(matchedRule.maxAmount)) {
      const verdict = exceeded(
        "maxAmount",
        "limit_check",
        `Amount ${money(amount)} exceeds per-transaction limit of ${money(matchedRule.maxAmount)}`,
      );
      if (verdict) return verdict;
    } else reasons.push({
      type: "limit_check",
      text: `Amount ${money(amount)} is within per-transaction limit of ${money(matchedRule.maxAmount)}`,
    });
  }

  const dailyLimit = matchedRule.maxDailyAmount;
  const perRecipient = matchedRule.dailyLimitPer === "recipient";
  const shared = matchedRule.scope === "shared";
  // Fail closed, like an unknown amount: a per-counterparty ceiling with no
  // counterparty to count against is no ceiling at all.
  const recipientUnknown =
    perRecipient && (request.recipient === undefined || ledger.recipientTotals === undefined);
  const sharedTotalsUnknown =
    shared && !perRecipient && ledger.actorResourceTotals === undefined;
  const sharedBy =
    matchedRule.actor === undefined ? "all agents" : `all agents matching "${matchedRule.actor}"`;

  if (dailyLimit !== undefined && sharedTotalsUnknown) {
    held.push("maxDailyAmount");
    reasons.push({
      type: "escalated",
      text: `Shared totals are unavailable; the ${money(dailyLimit)} daily limit for ${sharedBy} cannot be checked`,
    });
  } else if (dailyLimit !== undefined && recipientUnknown) {
    const lead =
      request.recipient === undefined
        ? "Counterparty unknown"
        : "Per-counterparty totals are unavailable";
    held.push("recipient");
    reasons.push({
      type: "escalated",
      text: `${lead}; the ${money(dailyLimit)} daily limit per counterparty cannot be checked`,
    });
  } else if (dailyLimit !== undefined) {
    const limit = money(dailyLimit);
    const spentMicros = shared
      ? sharedSpend(request, matchedRule, ledger, perRecipient)
      : perRecipient && request.recipient !== undefined && ledger.recipientTotals !== undefined
        ? (ledger.recipientTotals[
            recipientTotalKey(request.actor, request.resource, request.recipient)
          ] ?? 0)
        : (ledger.dailyTotals[ledgerKey(request.actor, request.resource)] ?? 0);
    const incomingMicros = toMicros(amount ?? 0);
    const limitMicros = toMicros(dailyLimit);
    const totalMicros = spentMicros + incomingMicros;
    const to = `${perRecipient ? ` to ${request.recipient}` : ""}${shared ? `, for ${sharedBy},` : ""}`;
    const forRecipient = `${perRecipient ? ` for ${request.recipient}` : ""}${shared ? `, shared by ${sharedBy}` : ""}`;

    if (totalMicros > limitMicros) {
      const verdict = exceeded(
        "maxDailyAmount",
        "budget_check",
        `Daily total ${money(fromMicros(totalMicros))}${to} would exceed daily limit of ${limit}`,
      );
      if (verdict) return verdict;
    } else {
      reasons.push({
        type: "budget_check",
        text: `Daily budget remaining${forRecipient}: ${money(fromMicros(limitMicros - totalMicros))}`,
      });
    }
  }

  if (held.length > 0) return { status: "pending_approval", reasons, held };
  return { status: matchedRule.verdict, reasons };
}

/**
 * Today's approved spend on this resource (and counterparty, per recipient) by
 * every agent the rule's `actor` matches, the requester included. Summed from
 * the per-actor totals, so it is what the ledger says, whoever wrote it.
 */
function sharedSpend(
  request: AuthorizeRequest,
  rule: PolicyRule,
  ledger: LedgerSnapshot,
  perRecipient: boolean,
): number {
  const pattern = rule.actor ?? "*";
  let micros = 0;

  if (perRecipient) {
    const recipient = normalizeRecipient(request.recipient ?? "");
    for (const [key, spent] of Object.entries(ledger.recipientTotals ?? {})) {
      const [actor, resource, to] = JSON.parse(key) as [string, string, string];
      if (resource === request.resource && to === recipient && patternMatches(pattern, actor)) {
        micros += spent;
      }
    }
    return micros;
  }

  for (const [key, spent] of Object.entries(ledger.actorResourceTotals ?? {})) {
    const [actor, resource] = JSON.parse(key) as [string, string];
    if (resource === request.resource && patternMatches(pattern, actor)) micros += spent;
  }
  return micros;
}

/**
 * What a request over `limit` gets: `pending_approval` asks a human (the failed
 * check is recorded as `escalated`, and the pending explanation leads with
 * it), anything else denies.
 */
function overLimitVerdict(rule: PolicyRule, limit: "maxAmount" | "maxDailyAmount") {
  return typeof rule.overLimit === "object" ? rule.overLimit[limit] : rule.overLimit;
}

/**
 * A denial ending in `cause`, the reason its explanation shows. A limit that
 * had asked a human before it is no longer a question: it is reported as the
 * failed check it is.
 */
function denied(reasons: readonly ReasonItem[], cause: ReasonItem): EvaluationResult {
  return {
    status: "denied",
    reasons: [
      ...reasons.map((reason): ReasonItem =>
        reason.type === "escalated" ? { type: "limit_check", text: reason.text } : reason,
      ),
      cause,
    ],
  };
}

/**
 * Holds an approved request to every policy budget that applies to its actor.
 *
 * Runs on whatever the rules approved — including a `defaultVerdict: approved`
 * with no matching rule, which is exactly where a total ceiling matters most —
 * and again in `authorize()` after a grant upgrades a pending decision, because a
 * human clicking approve must not spend past a ceiling either. It only ever
 * turns `approved` into `denied`, never the reverse.
 */
export function applyBudgets(
  result: EvaluationResult,
  request: AuthorizeRequest,
  policy: Policy,
  ledger: LedgerSnapshot,
): EvaluationResult {
  if (result.status !== "approved" || request.amount === undefined) return result;

  const budgets = (policy.budgets ?? []).filter((budget) =>
    patternMatches(budget.actor, request.actor),
  );
  if (budgets.length === 0) return result;

  const currency = policyCurrency(policy);
  const money = (value: number): string => formatMoney(value, currency);

  // Denied rather than held: a grant would come straight back here, and an
  // amount in another currency still could not be checked.
  const foreign = foreignCurrency(request, policy);
  if (foreign !== undefined) {
    return {
      status: "denied",
      reasons: [
        ...result.reasons,
        {
          type: "budget_check",
          text: `Agent budgets are in ${currency} and cannot be checked against an amount in ${foreign}`,
        },
      ],
    };
  }

  const actorTotals = ledger.actorTotals;
  if (actorTotals === undefined) {
    return {
      status: "denied",
      reasons: [
        ...result.reasons,
        {
          type: "budget_check",
          text: "Agent budget could not be checked: the ledger snapshot has no per-agent totals",
        },
      ],
    };
  }

  const incomingMicros = toMicros(request.amount);
  const reasons: ReasonItem[] = [...result.reasons];

  for (const budget of budgets) {
    const shared = budget.scope === "shared";
    const spentMicros = shared
      ? Object.entries(actorTotals)
          .filter(([actor]) => patternMatches(budget.actor, actor))
          .reduce((sum, [, micros]) => sum + micros, 0)
      : Object.hasOwn(actorTotals, request.actor)
        ? (actorTotals[request.actor] ?? 0)
        : 0;
    const totalMicros = spentMicros + incomingMicros;
    const limitMicros = toMicros(budget.maxDailyAmount);
    const label = shared
      ? `Shared daily budget for actors matching "${budget.actor}"`
      : `Daily budget for ${request.actor}`;

    if (totalMicros > limitMicros) {
      return {
        status: "denied",
        reasons: [
          ...reasons,
          {
            type: "budget_check",
            text: `${label}: total ${money(fromMicros(totalMicros))} would exceed ${money(budget.maxDailyAmount)} across all resources`,
          },
        ],
      };
    }
    reasons.push({
      type: "budget_check",
      text: `${label}: ${money(fromMicros(limitMicros - totalMicros))} remaining across all resources`,
    });
  }

  return { status: "approved", reasons };
}

/**
 * Redeems a human approval, turning a `pending_approval` verdict into an
 * `approved` one.
 *
 * Deliberately a separate function composed after `evaluatePolicy` rather than a
 * branch inside it. Two reasons, both structural:
 *
 * A grant must never lift a `denied` verdict. A rule can say `approved` and
 * still deny because `maxDailyAmount` is exhausted, and no human clicking
 * approve should spend budget that is already gone. Keeping the upgrade in its
 * own function makes that invariant impossible to violate rather than a
 * convention buried in the evaluator branch order.
 *
 * And `evaluatePolicy` is a published export of `@shotoku/core`; changing its
 * signature would break every embedding caller. This also lets the clock arrive
 * as an explicit argument instead of being smuggled into `LedgerSnapshot`.
 */
export function applyGrant(
  result: EvaluationResult,
  request: AuthorizeRequest,
  policy: Policy,
  ledger: LedgerSnapshot,
  now: Date,
): GrantOutcome {
  if (result.status !== "pending_approval") return { result };

  const grants = ledger.openGrants ?? [];
  if (grants.length === 0) return { result };

  // An approval lifts the checks its human was asked about and no others. A
  // check failing now that was not failing then (the daily cap reached since)
  // is a new question, so the request stays pending with every reason.
  const held = result.held ?? [];
  const covering = grants.filter(
    (grant) => grant.held === undefined || held.every((check) => grant.held?.includes(check)),
  );
  const grant = findRedeemableGrant(request, covering, grantTtlSeconds(policy), now);
  if (!grant) return { result };

  const reasons: ReasonItem[] = [
    ...result.reasons,
    {
      type: "policy_match",
      text: `Approved by a human as ${grant.decisionId}`,
    },
  ];

  return {
    result: { status: "approved", reasons },
    grant: { approvalId: grant.approvalId, decisionId: grant.decisionId },
  };
}

/**
 * Makes a human "no" stick, for `denialTtlSeconds` (24 hours by default).
 *
 * The identical request is denied outright, so a retrying agent cannot ask
 * the same question until someone taps the wrong button. Any other request
 * with the same agent, tool and recipient (`denialScope`) goes to a human,
 * whatever its amount, even when the rules would approve it: an agent told no
 * at €149 must not get €100 through on its own. A human approving one of
 * those lifts the hold for that request only (`held: "denial"`).
 *
 * Never turns a denial into a question.
 */
export function applyDenial(
  result: EvaluationResult,
  request: AuthorizeRequest,
  policy: Policy,
  ledger: LedgerSnapshot,
  now: Date,
): EvaluationResult {
  if (result.status === "denied") return result;

  const ttl = denialTtlSeconds(policy);
  const denials = ledger.openDenials ?? [];
  const until = (deniedAt: string) =>
    new Date(new Date(deniedAt).getTime() + ttl * 1_000).toISOString();

  const exact =
    result.status === "pending_approval" ? findActiveDenial(request, denials, ttl, now) : undefined;
  if (exact) {
    return {
      status: "denied",
      reasons: [
        ...result.reasons,
        {
          type: "blocked",
          text: `A human denied this exact request (${exact.decisionId}); retries are refused until ${until(exact.deniedAt)}`,
        },
      ],
    };
  }

  const scoped = findScopedDenial(request, denials, ttl, now);
  if (!scoped) return result;

  const to = request.recipient !== undefined ? ` to ${request.recipient}` : "";
  const reason: ReasonItem = {
    type: "escalated",
    text: `A human denied a request from this agent${to} with this tool (${scoped.decisionId}); until it expires, every such request needs a human`,
  };
  // The hold leads the explanation when it is what asks: an approved request
  // was going through, and this is why it now waits.
  return result.status === "approved"
    ? { status: "pending_approval", reasons: [reason, ...result.reasons], held: ["denial"] }
    : {
        status: "pending_approval",
        reasons: [...result.reasons, reason],
        held: [...(result.held ?? []), "denial"],
      };
}

export interface GrantOutcome {
  readonly result: EvaluationResult;
  /** Present when a grant was redeemed; recorded on the resulting decision. */
  readonly grant?: GrantReference;
}
