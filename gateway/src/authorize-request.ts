import { createHash } from "node:crypto";
import {
  authorize,
  findToolMapping,
  fingerprintOf,
  oneLine,
  readPolicyFile,
  type AuthorizationStatus,
  type AuthorizeResponse,
  type Explanation,
  type ReasonItem,
} from "@shotoku/core";
import type { BodyReading } from "./api-body.js";

/** The pieces of an intercepted HTTP request the gateway needs to decide. */
export interface GatewayHttpRequest {
  readonly method: string;
  /** Target host, e.g. "api.openai.com". */
  readonly host: string;
  /** Target path, e.g. "/v1/chat/completions" (default "/"). */
  readonly path: string;
  /** The acting agent, from the `X-Shotoku-Actor` header or the configured default. */
  readonly actor: string;
}

export interface GatewayAuthorizeOptions {
  readonly policyPath: string;
  readonly ledgerPath: string;
}

/** `pass` → forward the request; `block` → refuse it (denied or pending). */
export type GatewayOutcome = "pass" | "block";

export interface GatewayDecision {
  readonly outcome: GatewayOutcome;
  readonly status: AuthorizationStatus;
  readonly decisionId: string;
  readonly reasons: readonly ReasonItem[];
  readonly explanation: Explanation;
}

function toDecision(response: AuthorizeResponse): GatewayDecision {
  return {
    outcome: response.approved ? "pass" : "block",
    status: response.status,
    decisionId: response.decisionId,
    reasons: response.reasons,
    explanation: response.explanation,
  };
}

/**
 * The gateway's decision core. Maps an intercepted HTTP request onto an
 * `AuthorizeRequest`, runs it through the *same* `authorize()` the CLI and MCP
 * use (so the policy engine and ledger stay the single source of truth), and
 * collapses the verdict into pass/block.
 *
 * The request is modelled as an `api_call` on the `api` rail. The resource is
 * `host + path`, so glob rules like `api.openai.com/v1/*` work directly. The
 * method/host/path are recorded in `context` for the audit trail.
 *
 * This function does no networking — it only decides. The server layer forwards
 * or refuses based on the returned `outcome`.
 */
export async function authorizeHttpRequest(
  request: GatewayHttpRequest,
  options: GatewayAuthorizeOptions,
): Promise<GatewayDecision> {
  const resource = `${request.host}${request.path}`;

  const response = await authorize(
    {
      actor: request.actor,
      action: "api_call",
      resource,
      rail: "api",
      context: {
        method: request.method,
        host: request.host,
        path: request.path,
      },
    },
    { policyPath: options.policyPath, ledgerPath: options.ledgerPath },
  );

  return toDecision(response);
}

/** A keyless call, as the API will receive it, minus the configured headers. */
export interface ApiCall {
  /** The agent its token belongs to. */
  readonly actor: string;
  /** The configured name of the API. */
  readonly api: string;
  readonly method: string;
  /** Scheme, host and port. */
  readonly origin: string;
  readonly host: string;
  /** Path without the query, base path included. */
  readonly pathname: string;
  /** Query with its `?`, or an empty string. */
  readonly search: string;
  readonly contentType: string | undefined;
  readonly body: Buffer;
  readonly queryNames: readonly string[];
  readonly reading: BodyReading;
}

/**
 * What the policy matches. The method is part of it, because a rule must be
 * able to allow reading refunds without allowing making one.
 */
const resourceOf = (call: ApiCall): string => `${call.method} ${call.host}${call.pathname}`;

/**
 * True when the policy reads an amount or a recipient from this call's body,
 * and the body cannot be read, or not in one way only. Letting it through as
 * "no amount" would be a way past a budget, which counts only known amounts.
 */
export async function hidesPolicyFields(call: ApiCall, policyPath: string): Promise<boolean> {
  if (call.body.length === 0 || call.reading.arguments !== undefined) return false;
  const { policy } = await readPolicyFile(policyPath);
  return policy !== undefined && findToolMapping(policy, resourceOf(call)) !== undefined;
}

/** Names are the caller's text and end up on a human's screen: few and short. */
const recordedNames = (names: readonly string[]): readonly string[] =>
  names.slice(0, 50).map((name) => oneLine(name).slice(0, 64));

/**
 * Decides a keyless call.
 *
 * The query and body are not in the resource. Their names are recorded, their
 * values are not, and all of it is bound to a human approval by its digest.
 */
export async function authorizeApiCall(
  call: ApiCall,
  options: GatewayAuthorizeOptions,
): Promise<GatewayDecision> {
  const response = await authorize(
    {
      actor: call.actor,
      action: "api_call",
      resource: resourceOf(call),
      rail: "api",
      fingerprint: fingerprintOf({
        method: call.method,
        url: `${call.origin}${call.pathname}${call.search}`,
        contentType: call.contentType ?? null,
        bodySha256: createHash("sha256").update(call.body).digest("hex"),
      }),
      context: {
        api: call.api,
        method: call.method,
        host: call.host,
        path: call.pathname,
        queryKeys: recordedNames(call.queryNames),
        bodyKeys: recordedNames(call.reading.fields),
      },
    },
    {
      policyPath: options.policyPath,
      ledgerPath: options.ledgerPath,
      ...(call.reading.arguments !== undefined ? { arguments: call.reading.arguments } : {}),
    },
  );

  return toDecision(response);
}
