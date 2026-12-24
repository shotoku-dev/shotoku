import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isJSONRPCRequest, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_PORT } from "./serve.js";

/**
 * `shotoku-mcp connect`: for an agent host that can only start local servers.
 *
 * It carries messages between the host and `shotoku-mcp serve`, and nothing
 * more. It runs as the agent's user, so it holds only what the agent may hold:
 * the address and the agent's own token.
 */

const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Where to connect and as whom, or what is wrong with it. */
export function connectTarget(
  env: Readonly<Record<string, string | undefined>>,
): { readonly url: URL; readonly token: string } | { readonly problem: string } {
  const token = env["SHOTOKU_TOKEN"]?.trim();
  if (!token) return { problem: "Set SHOTOKU_TOKEN to the token that `shotoku agent add <name>` printed." };

  const raw = env["SHOTOKU_URL"]?.trim() || `http://127.0.0.1:${DEFAULT_PORT}/mcp`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { problem: `SHOTOKU_URL is not a URL: "${raw}".` };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    return { problem: "SHOTOKU_URL must be https, or http on this machine: the token travels with every request." };
  }
  return { url, token };
}

/** Why a message did not get through, for the person reading the host's error. */
function explain(error: unknown, url: URL): string {
  if (error instanceof StreamableHTTPError && error.code === 401) {
    return "Shotoku does not know this agent token. Issue one with: shotoku agent add <name>";
  }
  if (error instanceof StreamableHTTPError) return `Shotoku answered with an error (HTTP ${error.code}).`;
  return `Shotoku is not answering at ${url.origin}. Start it with: shotoku-mcp serve`;
}

export async function runConnect(): Promise<void> {
  const target = connectTarget(process.env);
  if ("problem" in target) {
    process.stderr.write(`shotoku: ${target.problem}\n`);
    process.exit(1);
  }

  const host = new StdioServerTransport();
  const server = new StreamableHTTPClientTransport(target.url, {
    requestInit: { headers: { Authorization: `Bearer ${target.token}` }, redirect: "error" },
  });

  server.onmessage = (message) => void host.send(message);
  host.onmessage = (message: JSONRPCMessage) => {
    server.send(message).catch((error: unknown) => {
      const reason = explain(error, target.url);
      process.stderr.write(`shotoku: ${reason}\n`);
      // A request is owed an answer; without one the host waits for its timeout.
      if (isJSONRPCRequest(message)) {
        void host.send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: reason } });
      }
    });
  };

  await server.start();
  await host.start();
}
