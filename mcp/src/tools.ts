import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export const tools: Tool[] = [
  {
    name: "authorize_action",
    description:
      'Advisory check, for actions that do NOT go through a tool marked "checked by Shotoku". ' +
      "Gated tools are already checked on every call: call them directly, never this first. " +
      "Returns a decision with reasons. Shotoku sets the acting identity from the connected client; it is not a parameter.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "purchase",
            "api_call",
            "execute_code",
            "send_email",
            "mcp_tool",
            "custom",
          ],
          description: "The type of action being requested.",
        },
        resource: {
          type: "string",
          description: "The resource or vendor being accessed (e.g. openai.com).",
        },
        amount: {
          type: "number",
          description: "Optional transaction amount, in the currency of the Shotoku policy.",
        },
        context: {
          type: "object",
          description: "Optional key-value metadata about the request.",
          additionalProperties: true,
        },
      },
      required: ["action", "resource"],
    },
  },
  {
    name: "get_decision",
    description: "Retrieve full detail for a single authorization decision by ID.",
    inputSchema: {
      type: "object",
      properties: {
        decisionId: {
          type: "string",
          description: "The decision ID (e.g. dec_abc123).",
        },
      },
      required: ["decisionId"],
    },
  },
  {
    name: "get_pending_approvals",
    description: "List all authorization decisions that are pending human approval.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "approve_decision",
    description: "Approve a pending authorization decision by ID.",
    inputSchema: {
      type: "object",
      properties: {
        decisionId: {
          type: "string",
          description: "The pending decision ID (e.g. dec_abc123).",
        },
      },
      required: ["decisionId"],
    },
  },
  {
    name: "deny_decision",
    description: "Deny a pending authorization decision by ID.",
    inputSchema: {
      type: "object",
      properties: {
        decisionId: {
          type: "string",
          description: "The pending decision ID (e.g. dec_abc123).",
        },
      },
      required: ["decisionId"],
    },
  },
];

/**
 * Tools an agent must not be able to call while Shotoku is gating it — an agent
 * that can approve its own pending decisions defeats the entire point.
 */
export const APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "approve_decision",
  "deny_decision",
]);

/**
 * Shotoku's own tools. Approval tools are withheld unless explicitly enabled
 * (`SHOTOKU_MCP_ALLOW_APPROVALS=1`) for a trusted, human-driven session.
 * Approvals normally happen out-of-band: the CLI, the TUI, or a phone (`shotoku telegram`).
 */
export function shotokuTools(allowApprovals: boolean): Tool[] {
  return allowApprovals ? tools : tools.filter((t) => !APPROVAL_TOOLS.has(t.name));
}

/** What decides which of Shotoku's own tools the agent sees. */
export interface ToolExposure {
  /** `SHOTOKU_MCP_UPSTREAMS` is set: upstream tools are wrapped and gated. */
  readonly wrapping: boolean;
  /** `SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS=1`. */
  readonly showShotokuTools: boolean;
  /** `SHOTOKU_MCP_ALLOW_APPROVALS=1`. */
  readonly allowApprovals: boolean;
}

/**
 * Shotoku's own tools, as listed to the agent. When upstream tools are wrapped
 * they are already checked on every call, and listing `authorize_action` next
 * to them made agents ask first, guess the arguments wrong, and give up on
 * honest work (finding 12 of the simulation). So wrapping lists none of
 * Shotoku's tools unless they are asked for, and approval tools still need
 * `SHOTOKU_MCP_ALLOW_APPROVALS` on top.
 */
export function exposedShotokuTools(exposure: ToolExposure): Tool[] {
  if (exposure.wrapping && !exposure.showShotokuTools) return [];
  return shotokuTools(exposure.allowApprovals);
}

/** A Shotoku tool that exists but is not listed: calling it is refused. */
export function isHiddenShotokuTool(name: string, exposure: ToolExposure): boolean {
  return (
    tools.some((tool) => tool.name === name) &&
    !exposedShotokuTools(exposure).some((tool) => tool.name === name)
  );
}
