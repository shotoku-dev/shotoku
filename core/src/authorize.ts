import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { parse } from "yaml";
import type { AuthorizeRequest, AuthorizeResponse, Policy } from "./types.js";
import {
  applyBudgets,
  applyDenial,
  applyGrant,
  evaluatePolicy,
  findMatchingRule,
  policyCurrency,
} from "./policy.js";
import { findToolMapping, readToolArguments } from "./arguments.js";
import {
  appendDecision,
  appendPolicyChange,
  getLedgerSnapshot,
  withLedgerLock,
} from "./ledger.js";
import { policyFingerprint } from "./fingerprint.js";
import { buildExplanation } from "./explain.js";
import { createReceipt } from "./receipt.js";
import { ShotokuError, errorCode, errorMessage, toUserSafeMessage } from "./errors.js";
import { currentTime, type Clock } from "./clock.js";
import {
  isAgentAction,
  isExecutionRail,
  validateAuthorizeRequest,
  validatePolicy,
} from "./validation.js";

function decisionId(): string {
  return `dec_${randomBytes(6).toString("hex")}`;
}

export interface PolicyLoadResult {
  readonly policy?: Policy;
  readonly reason?: string;
}

function deniedResponse(
  id: string,
  timestamp: string,
  reasonText: string,
): AuthorizeResponse {
  const reasons = [{ type: "blocked" as const, text: reasonText }];
  return {
    approved: false,
    status: "denied",
    reasons,
    explanation: buildExplanation("denied", reasons, id),
    decisionId: id,
    timestamp,
  };
}

function safeRequestForLedger(
  request: AuthorizeRequest,
  contextRejected: boolean,
): AuthorizeRequest {
  const safe: AuthorizeRequest = {
    actor: typeof request.actor === "string" ? request.actor : "<invalid actor>",
    action: isAgentAction(request.action) ? request.action : "custom",
    resource:
      typeof request.resource === "string"
        ? request.resource
        : "<invalid resource>",
    ...(isExecutionRail(request.rail) ? { rail: request.rail } : {}),
    ...(typeof request.amount === "number" && Number.isFinite(request.amount)
      ? { amount: request.amount }
      : {}),
    // Part of the grant signature when present, like recipient.
    ...(typeof request.currency === "string" && request.currency
      ? { currency: request.currency.toUpperCase() }
      : {}),
    // Matched by `recipients` rules and bound into the grant signature, so it
    // must survive for the same reason as the fingerprint below.
    ...(typeof request.recipient === "string" && request.recipient
      ? { recipient: request.recipient }
      : {}),
    // Must survive into the ledger: the grant signature is recomputed from the
    // stored request, so dropping it here would silently mean no approval ever
    // matches a retry.
    ...(typeof request.fingerprint === "string" && request.fingerprint
      ? { fingerprint: request.fingerprint }
      : {}),
  };

  if (contextRejected) {
    return {
      ...safe,
      context: {
        shotokuNote: "Original context was rejected by request validation.",
      },
    };
  }

  if (request.context !== undefined) {
    try {
      JSON.stringify(request.context);
      return { ...safe, context: request.context };
    } catch {
      return {
        ...safe,
        context: {
          shotokuNote: "Original context was not JSON-serializable.",
        },
      };
    }
  }

  return safe;
}

/**
 * The request with what the policy's `tools:` mapping reads from the call's
 * arguments. A mapped field replaces whatever the caller (a pricer, say)
 * supplied, even when the argument is unreadable — the policy is the authority
 * on where a tool's amount lives. Fields the mapping does not name are kept.
 *
 * Then, when the policy names a currency and the request carries an amount
 * without one, the amount is stamped as the policy's, so the ledger and every
 * view show it in the right currency.
 */
function withPolicyDetails(
  request: AuthorizeRequest,
  policy: Policy,
  args: Readonly<Record<string, unknown>> | undefined,
): AuthorizeRequest {
  let mapped: AuthorizeRequest = request;

  const mapping = args !== undefined ? findToolMapping(policy, request.resource) : undefined;
  if (mapping !== undefined && args !== undefined) {
    const reading = readToolArguments(mapping, args);
    const {
      amount: _amount,
      currency: _currency,
      recipient: _recipient,
      ...rest
    } = request;
    const context: Record<string, unknown> = { ...(request.context ?? {}) };
    if (mapping.amount !== undefined) {
      delete context["amountSource"];
      if (reading.amount !== undefined) context["amountSource"] = `argument:${mapping.amount}`;
    }
    if (Object.keys(reading.display).length > 0) context["display"] = reading.display;

    mapped = {
      ...rest,
      ...(mapping.amount !== undefined
        ? reading.amount !== undefined
          ? { amount: reading.amount }
          : {}
        : request.amount !== undefined
          ? { amount: request.amount }
          : {}),
      ...(mapping.currency !== undefined || mapping.currencyFrom !== undefined
        ? reading.currency !== undefined
          ? { currency: reading.currency }
          : {}
        : request.currency !== undefined
          ? { currency: request.currency }
          : {}),
      ...(mapping.recipient !== undefined
        ? reading.recipient !== undefined
          ? { recipient: reading.recipient }
          : {}
        : request.recipient !== undefined
          ? { recipient: request.recipient }
          : {}),
      ...(Object.keys(context).length > 0 ? { context } : {}),
    };
  }

  if (policy.currency !== undefined && mapped.amount !== undefined && mapped.currency === undefined) {
    mapped = { ...mapped, currency: policyCurrency(policy) };
  }

  return mapped;
}

/**
 * Reads and validates a policy file without throwing: either the policy, or a
 * user-safe reason it could not be loaded. `authorize()` treats the reason as a
 * denial; other callers (the MCP server telling an agent how long an approval
 * lasts) can fall back to saying less.
 */
export async function readPolicyFile(policyPath: string): Promise<PolicyLoadResult> {
  try {
    const raw = await readFile(policyPath, "utf8");
    return { policy: validatePolicy(parse(raw)) };
  } catch (error) {
    if (error instanceof ShotokuError) {
      return { reason: error.userMessage };
    }

    if (errorCode(error) === "ENOENT") {
      return { reason: `Policy file not found at ${policyPath}` };
    }

    return {
      reason: `Policy file could not be loaded: ${errorMessage(error)}`,
    };
  }
}

export async function authorize(
  request: AuthorizeRequest,
  options: {
    readonly policyPath: string;
    readonly ledgerPath: string;

    /** When set, approved decisions carry a signed receipt (see receipt.ts). */
    readonly receiptSecret?: string;

    /** Receipt lifetime in seconds. Defaults to 300. */
    readonly receiptTtlSeconds?: number;

    /**
     * The raw arguments of the call being authorized — an MCP tool call, say.
     * When the policy's `tools:` section maps this resource, amount, currency
     * and recipient are read from here. Values are not recorded, except those
     * the mapping lists under `show`.
     */
    readonly arguments?: Readonly<Record<string, unknown>>;

    /**
     * The current time, for timestamps, daily windows and how long approvals
     * and denials last. Defaults to `SHOTOKU_CLOCK_FILE`, else system time.
     * Set by the embedding code, never read from the request.
     */
    readonly clock?: Clock;
  },
): Promise<AuthorizeResponse> {
  const id = decisionId();
  let timestamp: string;
  try {
    timestamp = currentTime(options.clock).toISOString();
  } catch (error) {
    // Fail closed, and on the record, stamped with the system time: there is
    // no other.
    const at = new Date().toISOString();
    const response = deniedResponse(id, at, toUserSafeMessage(error));
    await appendDecision(
      { decisionId: id, timestamp: at, request: safeRequestForLedger(request, false), response },
      options.ledgerPath,
    );
    return response;
  }

  const invalidReasons = validateAuthorizeRequest(request);
  const requestForLedger = safeRequestForLedger(
    request,
    invalidReasons.some((reason) => reason.text.startsWith("context")),
  );
  if (invalidReasons.length > 0) {
    const response: AuthorizeResponse = {
      approved: false,
      status: "denied",
      reasons: invalidReasons,
      explanation: buildExplanation("denied", invalidReasons, id),
      decisionId: id,
      timestamp,
    };
    await appendDecision(
      { decisionId: id, timestamp, request: requestForLedger, response },
      options.ledgerPath,
    );
    return response;
  }

  const policy = await readPolicyFile(options.policyPath);

  const loadedPolicy = policy.policy;

  if (!loadedPolicy) {
    const response = deniedResponse(
      id,
      timestamp,
      policy.reason ?? "Policy file could not be loaded",
    );
    await appendDecision(
      { decisionId: id, timestamp, request: requestForLedger, response },
      options.ledgerPath,
    );
    return response;
  }

  const detailed = withPolicyDetails(request, loadedPolicy, options.arguments);
  if (detailed !== request) {
    // What the mapping read is new input, and is held to the same rules as a
    // caller's own fields (a 300-character "recipient", say).
    const mappedInvalid = validateAuthorizeRequest(detailed);
    const mappedForLedger = safeRequestForLedger(detailed, false);
    if (mappedInvalid.length > 0) {
      const response: AuthorizeResponse = {
        approved: false,
        status: "denied",
        reasons: mappedInvalid,
        explanation: buildExplanation("denied", mappedInvalid, id),
        decisionId: id,
        timestamp,
      };
      await appendDecision(
        { decisionId: id, timestamp, request: mappedForLedger, response },
        options.ledgerPath,
      );
      return response;
    }
    return decide(id, timestamp, mappedForLedger, loadedPolicy, options);
  }

  return decide(id, timestamp, requestForLedger, loadedPolicy, options);
}

async function decide(
  id: string,
  timestamp: string,
  requestForLedger: AuthorizeRequest,
  loadedPolicy: Policy,
  options: {
    readonly policyPath: string;
    readonly ledgerPath: string;
    readonly receiptSecret?: string;
    readonly receiptTtlSeconds?: number;
  },
): Promise<AuthorizeResponse> {
  return withLedgerLock(options.ledgerPath, async () => {
    const now = new Date(timestamp);
    const snapshot = await getLedgerSnapshot(options.ledgerPath, {
      currency: policyCurrency(loadedPolicy),
      now,
    });
    // A human "no" is checked before any grant. The ledger already resolves a
    // request that was both approved and denied to whichever came last, so the
    // two never both apply.
    const evaluated = applyDenial(
      evaluatePolicy(requestForLedger, loadedPolicy, snapshot),
      requestForLedger,
      loadedPolicy,
      snapshot,
      now,
    );

    // Composed after the evaluator, never inside it: a grant lifts
    // pending_approval and must never lift a denial, least of all one caused by
    // an exhausted budget.
    const granted = applyGrant(
      evaluated,
      requestForLedger,
      loadedPolicy,
      snapshot,
      now,
    );

    // evaluatePolicy already held anything it approved to the budgets; a
    // redeemed grant is approved only now, so it is checked here. If a budget
    // refuses it, the grant is not recorded and so stays open for its TTL.
    const result =
      granted.grant !== undefined
        ? applyBudgets(granted.result, requestForLedger, loadedPolicy, snapshot)
        : granted.result;
    const grant = result.status === "approved" ? granted.grant : undefined;
    const approvers = findMatchingRule(requestForLedger, loadedPolicy)?.approvers;

    const receipt =
      result.status === "approved" && options.receiptSecret !== undefined
        ? createReceipt({
            issuedAt: now,
            decisionId: id,
            actor: requestForLedger.actor,
            action: requestForLedger.action,
            resource: requestForLedger.resource,
            ...(requestForLedger.amount !== undefined
              ? { amount: requestForLedger.amount }
              : {}),
            ...(requestForLedger.recipient !== undefined
              ? { recipient: requestForLedger.recipient }
              : {}),
            ...(requestForLedger.currency !== undefined
              ? { currency: requestForLedger.currency }
              : {}),
            secret: options.receiptSecret,
            ...(options.receiptTtlSeconds !== undefined
              ? { ttlSeconds: options.receiptTtlSeconds }
              : {}),
          })
        : undefined;

    const response: AuthorizeResponse = {
      approved: result.status === "approved",
      status: result.status,
      reasons: result.reasons,
      explanation: buildExplanation(result.status, result.reasons, id),
      decisionId: id,
      timestamp,
      ...(receipt !== undefined ? { receipt } : {}),
    };

    // A policy the ledger has not seen gets its own record first, so the
    // ledger shows when the rules changed between two verdicts (finding 6).
    const policyHash = policyFingerprint(loadedPolicy);
    if (snapshot.policyHash !== policyHash) {
      const modified = await stat(options.policyPath).then(
        (info) => info.mtime.toISOString(),
        () => undefined,
      );
      await appendPolicyChange(
        {
          kind: "policy_change",
          changeId: `pol_${randomBytes(6).toString("hex")}`,
          timestamp,
          previousHash: snapshot.policyHash ?? null,
          policyHash,
          ...(modified !== undefined ? { fileModifiedAt: modified } : {}),
        },
        options.ledgerPath,
      );
    }

    await appendDecision(
      {
        decisionId: id,
        timestamp,
        request: requestForLedger,
        response,
        policyHash,
        // Recording the grant here is also what spends it: a grant is open only
        // while no decision references it.
        ...(grant !== undefined ? { grant } : {}),
        ...(result.status === "pending_approval" && result.held !== undefined
          ? { held: result.held }
          : {}),
        // Who may answer, fixed when the question is asked.
        ...(result.status === "pending_approval" && approvers !== undefined
          ? { approvers }
          : {}),
      },
      options.ledgerPath,
    );
    return response;
  });
}
