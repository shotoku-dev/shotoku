#!/usr/bin/env node
import { toUserSafeMessage } from "@shotoku/core";
import { createGatewayServer } from "./server.js";
import { loadConfig } from "./config.js";
import { assertPolicyLoads } from "./startup.js";

/** Loopback only: anyone who reaches this port can ask, so the network must not. */
const HOST = "127.0.0.1";

function refuseToStart(error: unknown, fix: string): never {
  process.stderr.write(
    `Shotoku gateway refused to start.\n` +
      `  ${toUserSafeMessage(error)}\n` +
      `  ${fix}\n`,
  );
  process.exit(1);
}

const config = await loadConfig().catch((error: unknown) =>
  refuseToStart(error, "Fix that file and try again."),
);

// Fail closed at boot — refuse to start without a valid policy.
try {
  assertPolicyLoads(config.policyPath);
} catch (error) {
  refuseToStart(error, "Fix the policy (or set SHOTOKU_POLICY) and try again.");
}

const server = createGatewayServer(config);

server.on("error", (error) =>
  refuseToStart(error, "Free the port, or set SHOTOKU_GATEWAY_PORT to another one."),
);

server.listen(config.port, HOST, () => {
  const url = `http://${HOST}:${config.port}`;
  // Names and hosts only: the headers are the keys.
  const usage = config.keyless
    ? `  agents: ${config.keyless.agentsPath}\n` +
      [...config.keyless.apis].map(([name, api]) => `  ${url}/${name} → ${api.host}\n`).join("") +
      `  Each call needs an agent token. Issue one with: shotoku agent add <name>\n`
    : `  Point your agent's HTTP_PROXY / HTTPS_PROXY at ${url}\n` +
      `  Every request is authorized before it leaves this machine.\n`;
  process.stdout.write(
    `Shotoku gateway listening on ${url}\n` +
      `  policy: ${config.policyPath}\n` +
      `  ledger: ${config.ledgerPath}\n` +
      usage,
  );
});
