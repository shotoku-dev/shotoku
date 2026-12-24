import { policyWarnings, readPolicyFile, type UpstreamToolInfo } from "@shotoku/core";
import { loadConfig, type ShotokuConfig } from "./config.js";
import type { GateOptions } from "./gate.js";
import { createUpstreamLink, type UpstreamLink } from "./link.js";
import { loadUpstreamConfigs, outboundMarker, type UpstreamServerConfig } from "./upstream.js";
import { wrappedToolName } from "./wrap.js";

/** What the gate needs, read from the environment and the files it names. */
export interface Setup {
  readonly gate: GateOptions;
  readonly config: ShotokuConfig;
  readonly upstreams: readonly UpstreamServerConfig[];
}

export async function loadSetup(): Promise<Setup> {
  const config = await loadConfig();
  const upstreams = await loadUpstreamConfigs();
  const links: UpstreamLink[] = [];
  const upstreamTools: UpstreamToolInfo[] = [];
  // One after the other, as they are listed. One that fails is reported and
  // its tools are not exposed, which is the safe direction to fail.
  for (const upstream of upstreams) {
    const link = createUpstreamLink(upstream);
    links.push(link);
    for (const { name } of (await link.with(async ({ tools }) => tools)) ?? []) {
      const outbound = outboundMarker(upstream, name);
      upstreamTools.push({
        resource: wrappedToolName(upstream.name, name),
        ...(outbound !== undefined ? { outbound } : {}),
      });
    }
  }
  await warnAboutPolicy(config.policyPath, upstreamTools);

  const receiptSecret = process.env["SHOTOKU_RECEIPT_SECRET"];
  return {
    config,
    upstreams,
    gate: {
      links,
      config,
      exposure: {
        // Set means wrapping, even if the file is broken or empty: a mistake in
        // it must not bring authorize_action back in front of the agent.
        wrapping: Boolean(process.env["SHOTOKU_MCP_UPSTREAMS"]),
        showShotokuTools: process.env["SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS"] === "1",
        allowApprovals: process.env["SHOTOKU_MCP_ALLOW_APPROVALS"] === "1",
      },
      ...(receiptSecret ? { receiptSecret } : {}),
    },
  };
}

/**
 * Said once at startup, where agent hosts keep MCP logs: what the policy
 * allows that its author probably did not mean to. Never changes a verdict.
 */
async function warnAboutPolicy(policyPath: string, upstreamTools: readonly UpstreamToolInfo[]): Promise<void> {
  const { policy } = await readPolicyFile(policyPath);
  if (!policy) return;
  for (const warning of policyWarnings(policy, { upstreamTools })) {
    process.stderr.write(`shotoku: warning: ${warning.text}\n`);
  }
}
