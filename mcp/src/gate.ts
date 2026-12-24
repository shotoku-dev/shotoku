import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { ShotokuConfig } from "./config.js";
import { handleToolCall } from "./handlers.js";
import type { LiveUpstream, UpstreamLink } from "./link.js";
import { APPROVAL_TOOLS, exposedShotokuTools, isHiddenShotokuTool, type ToolExposure } from "./tools.js";
import {
  authorizeToolCall,
  blockedToolMessage,
  parseWrappedToolName,
  upstreamMeta,
  wrappedToolName,
} from "./wrap.js";

/**
 * What an agent can list and call, and the check in front of it. The same gate
 * serves one agent over stdio and several over HTTP (`shotoku-mcp serve`):
 * only how the caller is named differs.
 */
export interface GateOptions {
  readonly links: readonly UpstreamLink[];
  readonly exposure: ToolExposure;
  readonly config: ShotokuConfig;
  /** Approved wrapped calls then carry a signed receipt. */
  readonly receiptSecret?: string;
  /** An agent can look up its own decisions only. For a server several agents share. */
  readonly ownDecisionsOnly?: boolean;
}

export interface Gate {
  tools(): Promise<Tool[]>;
  call(name: string, args: Record<string, unknown>, actor: string): Promise<CallToolResult>;
}

const refusal = (...lines: string[]): CallToolResult => ({
  content: [{ type: "text", text: lines.join("\n") }],
  isError: true,
});

export function createGate(options: GateOptions): Gate {
  const { links, exposure, config, receiptSecret } = options;
  const linkByName = new Map(links.map((link) => [link.name, link]));

  async function callWrapped(
    upstream: LiveUpstream,
    server: string,
    tool: string,
    args: Record<string, unknown>,
    actor: string,
  ): Promise<CallToolResult> {
    const quote = await upstream.price(tool, args);
    const decision = await authorizeToolCall(
      server,
      tool,
      args,
      {
        policyPath: config.policyPath,
        ledgerPath: config.ledgerPath,
        actor,
        ...(receiptSecret ? { receiptSecret } : {}),
      },
      quote,
    );
    if (decision.outcome === "block") return refusal(blockedToolMessage(decision));

    try {
      return await upstream.call(tool, args, upstreamMeta(decision));
    } catch (error) {
      if (!isUnanswered(error)) throw error;
      return refusal(
        `NO ANSWER: Shotoku approved this call and sent it, but "${server}" did not answer.`,
        `  decision: ${decision.decisionId}`,
        "  It may have gone through. Check before making it again.",
      );
    }
  }

  return {
    /** Every upstream tool is re-exposed under "<server>__<tool>" and gated. */
    async tools() {
      const wrapped = await Promise.all(
        links.map((link) =>
          link.with(async (upstream) =>
            upstream.tools.map((tool) => ({
              ...tool,
              name: wrappedToolName(link.name, tool.name),
              description:
                `[via ${link.name}, checked by Shotoku: call directly] ${tool.description ?? ""}`.trim(),
            })),
          ),
        ),
      );
      return [...exposedShotokuTools(exposure), ...wrapped.flatMap((tools) => tools ?? [])];
    },

    async call(name, args, actor) {
      // An agent can call a tool it remembers from another session. Not listed
      // means not callable, and it records nothing.
      if (isHiddenShotokuTool(name, exposure) && !APPROVAL_TOOLS.has(name)) {
        return refusal(
          `${name} is not available here: every tool of this server is already checked by Shotoku.`,
          "Do not ask first: call the business tool directly. If it needs a human, its answer says so.",
        );
      }

      // Hiding an approval tool is not enough — refuse the call outright.
      if (APPROVAL_TOOLS.has(name) && isHiddenShotokuTool(name, exposure)) {
        return refusal(
          "Refused: an agent cannot approve or deny its own decisions.",
          "A human must do it out-of-band (`shotoku approve <id>`, the TUI, or a phone via `shotoku telegram`).",
        );
      }

      const wrapped = parseWrappedToolName(name);
      const link = wrapped ? linkByName.get(wrapped.server) : undefined;
      if (wrapped && link) {
        const result = await link.with((upstream) =>
          callWrapped(upstream, wrapped.server, wrapped.tool, args, actor),
        );
        return (
          result ??
          refusal(`"${wrapped.server}" is not running, and Shotoku could not start it.`, "Nothing was executed.")
        );
      }

      return handleToolCall(name, args, actor, options.ownDecisionsOnly);
    },
  };
}

/** Sent, and no answer came back: the upstream died or took too long. */
function isUnanswered(error: unknown): boolean {
  return (
    error instanceof McpError &&
    (error.code === ErrorCode.ConnectionClosed || error.code === ErrorCode.RequestTimeout)
  );
}

/**
 * An MCP server in front of the gate. `actorOf` is asked on every call, not
 * once: over stdio the client only announces its name during the handshake,
 * after this server exists.
 */
export function createGateServer(gate: Gate, actorOf: (clientName: string | undefined) => string): Server {
  const server = new Server({ name: "shotoku", version: "0.0.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await gate.tools() }));
  server.setRequestHandler(CallToolRequestSchema, (request) =>
    gate.call(
      request.params.name,
      request.params.arguments ?? {},
      actorOf(server.getClientVersion()?.name),
    ),
  );
  return server;
}
