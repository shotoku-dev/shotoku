import type { GatewayDecision } from "./authorize-request.js";

/**
 * JSON body returned to the agent when Shotoku refuses a request. `hint` stands
 * in for the explanation's own, which is written for the human who approves.
 */
export function blockedBody(
  decision: GatewayDecision,
  hint: string | undefined = decision.explanation.hint,
): string {
  return `${JSON.stringify(
    {
      error: "blocked_by_shotoku",
      status: decision.status,
      decisionId: decision.decisionId,
      summary: decision.explanation.summary,
      ...(hint ? { hint } : {}),
      reasons: decision.reasons,
    },
    null,
    2,
  )}\n`;
}
