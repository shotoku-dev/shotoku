import { resolve } from "node:path";
import { agentsPath, readAgents, resolveShotokuPaths } from "@shotoku/core";
import { loadApis, type ApiTarget } from "./apis.js";

/** What the gateway needs to call APIs whose keys the agent does not have. */
export interface KeylessConfig {
  readonly apis: ReadonlyMap<string, ApiTarget>;
  /** Who each agent token belongs to. */
  readonly agentsPath: string;
}

export interface GatewayConfig {
  readonly policyPath: string;
  readonly ledgerPath: string;
  readonly port: number;
  /** Actor recorded when a proxied request has no `X-Shotoku-Actor` header. */
  readonly defaultActor: string;
  /** Set when SHOTOKU_GATEWAY_APIS is: the gateway then does only this. */
  readonly keyless?: KeylessConfig;
}

const DEFAULT_PORT = 8788;

async function loadKeyless(apisFile: string, home: string): Promise<KeylessConfig> {
  const agents = agentsPath(home);
  // Read again on every call, so that revoking a token is immediate. Reading it
  // here too means a damaged file is noticed now, not by the first agent.
  await readAgents(agents);
  return { apis: await loadApis(resolve(home, apisFile)), agentsPath: agents };
}

/**
 * Load gateway config, resolving paths through the shared resolver in core.
 *
 * This package used to resolve paths on its own, and did it differently from
 * everyone else: environment variables only, no config file, and a path left
 * relative to the working directory. Since the ledger lock is keyed on the path
 * string, that relative path produced a different lockfile than the absolute one
 * the CLI used, so the gateway and the CLI never actually excluded each other.
 */
export async function loadConfig(): Promise<GatewayConfig> {
  const portRaw = process.env["SHOTOKU_GATEWAY_PORT"];
  const port = portRaw ? Number.parseInt(portRaw, 10) : DEFAULT_PORT;
  const apisFile = process.env["SHOTOKU_GATEWAY_APIS"]?.trim();
  const here = await resolveShotokuPaths();
  // Files are looked up from the current folder first, and a gateway that holds
  // keys may be started from one of the agent's. It uses its home instead.
  const paths = apisFile ? await resolveShotokuPaths({ cwd: here.home }) : here;

  return {
    policyPath: paths.policy.path,
    ledgerPath: paths.ledger.path,
    port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT,
    defaultActor: process.env["SHOTOKU_GATEWAY_ACTOR"] ?? "gateway",
    ...(apisFile ? { keyless: await loadKeyless(apisFile, paths.home) } : {}),
  };
}
