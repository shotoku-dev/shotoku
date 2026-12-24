#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { resolveActor } from "./actor.js";
import {
  APPROVAL_TOOLS,
  exposedShotokuTools,
  isHiddenShotokuTool,
  type ToolExposure,
} from "./tools.js";
import { handleToolCall } from "./handlers.js";
import { loadConfig } from "./config.js";
import {
  callUpstream,
  connectUpstreams,
  loadUpstreamConfigs,
  outboundMarker,
} from "./upstream.js";
import {
  configuredClockFile,
  currentTime,
  policyWarnings,
  readPolicyFile,
} from "@shotoku/core";
import { pricerFor } from "./pricing.js";
import { prepareUpstreams } from "./paypal-credentials.js";
import {
  authorizeToolCall,
  upstreamMeta,
  blockedToolMessage,
  parseWrappedToolName,
  wrappedToolName,
} from "./wrap.js";

const allowApprovals = process.env["SHOTOKU_MCP_ALLOW_APPROVALS"] === "1";
const exposure: ToolExposure = {
  // Set means wrapping, even if the file is broken or empty: a mistake in it
  // must not bring authorize_action back in front of the agent.
  wrapping: Boolean(process.env["SHOTOKU_MCP_UPSTREAMS"]),
  showShotokuTools: process.env["SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS"] === "1",
  allowApprovals,
};

// Read once: approved wrapped calls carry a signed receipt when it is set.
const receiptSecret = process.env["SHOTOKU_RECEIPT_SECRET"];
const config = await loadConfig();
const upstreamConfigs = await prepareUpstreams(await loadUpstreamConfigs(), (message) =>
  process.stderr.write(`shotoku: ${message}\n`),
);
const upstreams = await connectUpstreams(upstreamConfigs);
// A simulation's clock is configuration; say so where the logs are, and fail
// at startup rather than on the first call if its file cannot be read.
const clockFile = configuredClockFile();
if (clockFile) {
  process.stderr.write(
    `shotoku: warning: simulated time from ${clockFile} (SHOTOKU_CLOCK_FILE): it is ${currentTime().toISOString()} for Shotoku\n`,
  );
}
const upstreamByName = new Map(upstreams.map((u) => [u.name, u]));
const pricerByName = new Map(
  upstreamConfigs.flatMap((c) => {
    const pricer = pricerFor(c);
    return pricer ? [[c.name, pricer] as const] : [];
  }),
);

// Said once at startup, where agent hosts keep MCP logs: what the policy
// allows that its author probably did not mean to. Never changes a verdict.
const configByName = new Map(upstreamConfigs.map((c) => [c.name, c]));
const loadedPolicy = await readPolicyFile(config.policyPath);
if (loadedPolicy.policy) {
  const upstreamTools = upstreams.flatMap((upstream) =>
    upstream.tools.map((tool) => {
      const marker = configByName.get(upstream.name)
        ? outboundMarker(configByName.get(upstream.name)!, tool.name)
        : undefined;
      return {
        resource: wrappedToolName(upstream.name, tool.name),
        ...(marker !== undefined ? { outbound: marker } : {}),
      };
    }),
  );
  for (const warning of policyWarnings(loadedPolicy.policy, { upstreamTools })) {
    process.stderr.write(`shotoku: warning: ${warning.text}\n`);
  }
}

// Every upstream tool is re-exposed under "<server>__<tool>" and gated.
const wrappedTools: Tool[] = upstreams.flatMap((upstream) =>
  upstream.tools.map((tool) => ({
    ...tool,
    name: wrappedToolName(upstream.name, tool.name),
    description: `[via ${upstream.name}, checked by Shotoku: call directly] ${tool.description ?? ""}`.trim(),
  })),
);

const exposedTools: Tool[] = [...exposedShotokuTools(exposure), ...wrappedTools];

const server = new Server(
  { name: "shotoku", version: "0.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: exposedTools }));

/**
 * Resolved per call, not once at startup: the client only announces itself
 * during the initialize handshake, which happens after this module is
 * evaluated and after `server.connect()` below.
 */
function currentActor(): string {
  return resolveActor(server.getClientVersion()?.name);
}

server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  const actor = currentActor();

  // An agent can call a tool it remembers from another session. Not listed
  // means not callable, and it records nothing.
  if (isHiddenShotokuTool(name, exposure) && !APPROVAL_TOOLS.has(name)) {
    return {
      content: [
        {
          type: "text",
          text:
            `${name} is not available here: every tool of this server is already checked by Shotoku.\n` +
            "Do not ask first: call the business tool directly. If it needs a human, its answer says so.",
        },
      ],
      isError: true,
    };
  }

  // Hiding an approval tool is not enough — refuse the call outright.
  if (APPROVAL_TOOLS.has(name) && isHiddenShotokuTool(name, exposure)) {
    return {
      content: [
        {
          type: "text",
          text:
            "Refused: an agent cannot approve or deny its own decisions.\n" +
            "A human must do it out-of-band (`shotoku approve <id>`, the TUI, or a phone via `shotoku telegram`).",
        },
      ],
      isError: true,
    };
  }

  const wrapped = parseWrappedToolName(name);
  const upstream = wrapped ? upstreamByName.get(wrapped.server) : undefined;

  if (wrapped && upstream) {
    const quote = await pricerByName.get(wrapped.server)?.price(wrapped.tool, args);
    const decision = await authorizeToolCall(
      wrapped.server,
      wrapped.tool,
      args,
      {
        policyPath: config.policyPath,
        ledgerPath: config.ledgerPath,
        actor,
        ...(receiptSecret ? { receiptSecret } : {}),
      },
      quote,
    );

    if (decision.outcome === "block") {
      return {
        content: [{ type: "text", text: blockedToolMessage(decision) }],
        isError: true,
      };
    }

    return callUpstream(upstream, wrapped.tool, args, upstreamMeta(decision));
  }

  return handleToolCall(name, args, actor);
});

const transport = new StdioServerTransport();
await server.connect(transport);
