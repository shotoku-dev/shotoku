import { loadConfig, type ShotokuConfig } from "./config.js";
import type { GateOptions } from "./gate.js";
import { createUpstreamLink } from "./link.js";
import { loadUpstreamConfigs, type UpstreamServerConfig } from "./upstream.js";

/** What the gate needs, read from the environment and the files it names. */
export interface Setup {
  readonly gate: GateOptions;
  readonly config: ShotokuConfig;
  readonly upstreams: readonly UpstreamServerConfig[];
}

export async function loadSetup(): Promise<Setup> {
  const config = await loadConfig();
  const upstreams = await loadUpstreamConfigs();
  const links = upstreams.map((upstream) => createUpstreamLink(upstream));
  // One after the other, as they are listed. One that fails is reported and
  // its tools are not exposed, which is the safe direction to fail.
  for (const link of links) await link.with(async () => undefined);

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
