import type { AgentCredential } from "@shotoku/core";

/** What `shotoku agent` prints. */

/** The token is shown this once: only its hash is stored. */
export function formatAgentAdded(name: string, token: string): string {
  return [
    `✓ Agent "${name}" registered. Its token, shown only now:`,
    "",
    `  ${token}`,
    "",
    "  It lets the agent ask Shotoku. It cannot approve anything.",
    "",
    "  Claude Code:",
    `  claude mcp add --transport http shotoku http://127.0.0.1:8787/mcp --header "Authorization: Bearer ${token}"`,
    "",
    "  A host that only starts local servers:",
    "  command shotoku-mcp, argument connect, env SHOTOKU_TOKEN set to the token",
  ].join("\n");
}

export function formatAgents(agents: readonly AgentCredential[], path: string): string {
  if (agents.length === 0) return `No agents in ${path}\n  → Run: shotoku agent add <name>`;
  const width = Math.max(...agents.map((agent) => agent.name.length));
  return agents.map(({ name, createdAt }) => `  ${name.padEnd(width)}  since ${createdAt.slice(0, 10)}`).join("\n");
}
