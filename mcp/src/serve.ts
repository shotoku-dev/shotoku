import { appendFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  agentsPath,
  canonicalizeLedgerPath,
  errorCode,
  identifyAgent,
  readAgents,
  readPolicyFile,
  resolveShotokuPaths,
  toUserSafeMessage,
} from "@shotoku/core";
import { createGate, createGateServer, type Gate } from "./gate.js";
import { loadSetup, type Setup } from "./setup.js";

/**
 * `shotoku-mcp serve`: Shotoku as a process of its own.
 *
 * Started by an agent host, Shotoku runs as the same OS user as the agent, so
 * an agent with a terminal can open every file Shotoku can. Run as another
 * user, this server is the only one that can read the upstream keys, change
 * the policy or write the ledger. Agents reach it on 127.0.0.1 with a token
 * that says who they are and lets them ask. Nothing here approves: a human
 * does, from a phone or from a terminal of that other user.
 */

/** A file of the server that an agent must not control, for `shotoku doctor`. */
export interface GuardedFile {
  readonly subject: "Upstream keys" | "Policy" | "Ledger" | "Agent tokens" | "Program";
  readonly path: string;
}

export interface ServeOptions {
  readonly gate: Gate;
  readonly agentsPath: string;
  readonly files: readonly GuardedFile[];
  /** 0 picks a free port. */
  readonly port: number;
}

export interface RunningServer {
  readonly port: number;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export async function startServe(options: ServeOptions): Promise<RunningServer> {
  let port = options.port;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A web page that points its own domain at 127.0.0.1 still names that domain.
    if (![`${HOST}:${port}`, `localhost:${port}`].includes(req.headers.host ?? "")) {
      return send(res, 403, { error: "Unknown host." });
    }

    // Read on every request, so a removed agent is out at once.
    const agent = identifyAgent(bearerToken(req), await readAgents(options.agentsPath));
    if (agent === undefined) {
      res.setHeader("WWW-Authenticate", "Bearer");
      return send(res, 401, { error: "Unknown agent token. Issue one with: shotoku agent add <name>" });
    }

    const path = new URL(req.url ?? "/", `http://${HOST}`).pathname;
    if (path === "/status" && req.method === "GET") {
      return send(res, 200, { agent, user: currentUser(), files: options.files });
    }
    if (path !== "/mcp") return send(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
    if (req.method !== "POST") {
      // No session and no server-sent stream: each request is complete on its own.
      res.setHeader("Allow", "POST");
      return send(res, 405, { error: "Only POST is supported." });
    }

    const raw = await readBody(req);
    if (raw === undefined) {
      res.setHeader("Connection", "close");
      return send(res, 413, { error: "Request too large." });
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { error: "The body is not valid JSON." });
    }

    // One server per request. The identity it records is the token's, whatever
    // name the client announces.
    const server = createGateServer(options.gate, () => agent);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on("close", () => void server.close());
    // The SDK's own class misses its interface under exactOptionalPropertyTypes.
    await server.connect(transport as Transport);
    await transport.handleRequest(req, res, body);
  }

  const http = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      process.stderr.write(`shotoku: ${toUserSafeMessage(error)}\n`);
      if (res.headersSent) res.end();
      else send(res, 500, { error: "Shotoku could not handle this request. Its own log says why." });
    });
  });

  await new Promise<void>((listening, reject) => {
    http.once("error", reject);
    http.listen(port, HOST, listening);
  });
  const address = http.address();
  if (address !== null && typeof address === "object") port = address.port;

  return {
    port,
    close: () =>
      new Promise((closed) => {
        http.close(() => closed());
        http.closeAllConnections();
      }),
  };
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function bearerToken(req: IncomingMessage): string | undefined {
  return /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
}

/** The body as text, or undefined past the limit. */
async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    // A uid with no account name, as in some containers.
    return `uid ${process.getuid?.() ?? "unknown"}`;
  }
}

/** Script files named in an upstream's arguments: `node /srv/shotoku/bank.mjs`. */
const SCRIPT = /\.(?:[cm]?[jt]s|py|rb|sh|ps1|exe|cmd|bat)$/i;

/** The files that decide what this server does and what it can spend. */
export function guardedFiles(setup: Pick<Setup, "config" | "upstreams">, agents: string): GuardedFile[] {
  const upstreamsPath = process.env["SHOTOKU_MCP_UPSTREAMS"];
  const programs = new Set([
    fileURLToPath(import.meta.url),
    process.execPath,
    ...setup.upstreams.flatMap(({ command, args = [] }) => [command, ...args.filter((arg) => SCRIPT.test(arg))]),
  ]);
  return [
    ...(upstreamsPath ? [{ subject: "Upstream keys", path: resolve(upstreamsPath) } as const] : []),
    { subject: "Policy", path: setup.config.policyPath },
    { subject: "Ledger", path: setup.config.ledgerPath },
    { subject: "Agent tokens", path: agents },
    ...[...programs].filter(isAbsolute).map((path) => ({ subject: "Program", path }) as const),
  ];
}

function portFromEnv(): number {
  const raw = process.env["SHOTOKU_MCP_PORT"]?.trim();
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65535) {
    throw new Error(`SHOTOKU_MCP_PORT is "${raw}". Use a port from 1 to 65535.`);
  }
  return port;
}

function refuse(message: string): void {
  process.stderr.write(`✗ Shotoku did not start.\n  ${message}\n`);
  process.exitCode = 1;
}

/** Checks everything first: a server that cannot decide must not listen. */
export async function runServe(): Promise<void> {
  if (process.env["SHOTOKU_MCP_ALLOW_APPROVALS"] === "1") {
    return refuse("SHOTOKU_MCP_ALLOW_APPROVALS=1 would let agents approve their own requests. Unset it.");
  }

  try {
    const port = portFromEnv();
    // Files are looked up from the current folder first, and the server may be
    // started from one of the agent's. From here on, that folder is its home.
    const { home } = await resolveShotokuPaths();
    try {
      process.chdir(home);
    } catch {
      return refuse(`The Shotoku home "${home}" cannot be opened. Create it, or set SHOTOKU_HOME.`);
    }
    const { policy, ledger } = await resolveShotokuPaths();
    const loaded = await readPolicyFile(policy.path);
    if (!loaded.policy) return refuse(loaded.reason ?? "The policy could not be loaded.");
    // Creates the ledger, and fails here rather than on the first payment.
    await appendFile(await canonicalizeLedgerPath(ledger.path), "");
    const agentsFile = agentsPath(home);
    const agents = await readAgents(agentsFile);

    const setup = await loadSetup();
    const server = await startServe({
      gate: createGate({ ...setup.gate, ownDecisionsOnly: true }),
      agentsPath: agentsFile,
      files: guardedFiles(setup, agentsFile),
      port,
    });

    process.stdout.write(
      [
        `✓ Shotoku is listening on http://${HOST}:${server.port}/mcp, as ${currentUser()}`,
        `  policy:  ${setup.config.policyPath}`,
        `  ledger:  ${setup.config.ledgerPath}`,
        `  agents:  ${agents.map((agent) => agent.name).join(", ") || "none yet"}  (${agentsFile})`,
        agents.length === 0
          ? "  → Give an agent a token: shotoku agent add <name>"
          : "  → Check it from the agent's terminal: shotoku doctor",
        "",
      ].join("\n"),
    );
  } catch (error) {
    refuse(
      errorCode(error) === "EADDRINUSE"
        ? `Port ${process.env["SHOTOKU_MCP_PORT"] ?? DEFAULT_PORT} is already in use. Stop what uses it, or set SHOTOKU_MCP_PORT.`
        : error instanceof Error ? error.message : String(error),
    );
  }
  if (process.exitCode === 1) process.exit();
}
