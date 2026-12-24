#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveActor } from "./actor.js";
import { runConnect } from "./connect.js";
import { createGate, createGateServer } from "./gate.js";
import { runServe } from "./serve.js";
import { loadSetup } from "./setup.js";

const command = process.argv[2];

if (command === "serve") {
  await runServe();
} else if (command === "connect") {
  await runConnect();
} else {
  // Started by an agent host, for one agent, over stdin and stdout.
  const { gate } = await loadSetup();
  await createGateServer(createGate(gate), resolveActor).connect(new StdioServerTransport());
}
