import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { addAgent, approve, deny, readDecisions, removeAgent } from "@shotoku/core";

/**
 * The real `shotoku-mcp serve` process, called the way agents call it, and the
 * way an agent with a terminal would try to get around it.
 */

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, "..", "..");
const entry = join(mcpDir, "src", "index.ts");
const fixture = join(here, "fixtures", "upstream.mjs");

const POLICY = `
tools:
  - resource: demo__pay_invoice
    amount: amount_eur
rules:
  - resource: demo__pay_invoice
    verdict: approved
    maxAmount: 2000
    overLimit: pending_approval
defaultVerdict: denied
`;

let dir: string;
let ledgerPath: string;
let agentsFile: string;
let server: ChildProcess | undefined;
const clients: Client[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-serve-e2e-"));
  ledgerPath = join(dir, "data", "decisions.jsonl");
  agentsFile = join(dir, "agents.json");
  await writeFile(join(dir, "policy.yaml"), POLICY);
  await writeUpstreams({});
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  server?.kill();
  server = undefined;
});

const writeUpstreams = (env: Record<string, string>) =>
  writeFile(
    join(dir, "upstreams.json"),
    JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fixture], env } } }),
  );

/** The machine's own environment without its Shotoku settings. */
function environment(extra: Record<string, string>): Record<string, string> {
  const clean = Object.entries(process.env).filter(
    (pair): pair is [string, string] => pair[1] !== undefined && !pair[0].startsWith("SHOTOKU_"),
  );
  return { ...Object.fromEntries(clean), ...extra };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

interface Started {
  readonly port: number;
  readonly output: string;
  /** Everything printed so far: stderr may arrive after the line on stdout. */
  readonly log: () => string;
  readonly exitCode: number | null;
}

/** Resolves once the server says it is listening, or has exited. */
async function serve(extra: Record<string, string> = {}, cwd = mcpDir): Promise<Started> {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), entry, "serve"], {
    cwd,
    env: environment({
      SHOTOKU_HOME: dir,
      SHOTOKU_POLICY: join(dir, "policy.yaml"),
      SHOTOKU_LEDGER: ledgerPath,
      SHOTOKU_MCP_UPSTREAMS: join(dir, "upstreams.json"),
      SHOTOKU_MCP_PORT: String(port),
      ...extra,
    }),
  });
  server = child;
  let output = "";
  const log = (): string => output;
  return new Promise((resolve) => {
    const read = (chunk: Buffer): void => {
      output += chunk.toString();
      if (output.includes("  → ")) resolve({ port, output, log, exitCode: null });
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("close", (exitCode) => resolve({ port, output, log, exitCode }));
  });
}

async function connectAs(token: string, port: number): Promise<Client> {
  const client = new Client({ name: "says-it-is-the-boss", version: "0.0.0" });
  clients.push(client);
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport as Transport);
  return client;
}

const pay = (client: Client, amount: number) =>
  client.callTool({ name: "demo__pay_invoice", arguments: { vendor_id: "V-1", amount_eur: amount } });
const said = (result: Awaited<ReturnType<Client["callTool"]>>): string => JSON.stringify(result.content);

/** A raw request, for what an MCP client would never send. */
function raw(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method: options.method ?? "POST", path: options.path ?? "/mcp", headers: options.headers },
      (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

describe("shotoku-mcp serve", { timeout: 60_000 }, () => {
  it("records each call under the agent its token was issued to, not the name the client gives", async () => {
    const claude = await addAgent(agentsFile, "claude-code");
    const billing = await addAgent(agentsFile, "billing-agent");
    const { port } = await serve();

    const [one, two] = await Promise.all([connectAs(claude, port), connectAs(billing, port)]);
    const results = await Promise.all([pay(one, 10), pay(two, 20), pay(one, 30)]);

    expect(results.map(said).every((text) => text.includes("upstream ran pay_invoice"))).toBe(true);
    const recorded = (await readDecisions(ledgerPath)).map((d) => `${d.request.actor} ${d.request.amount}`);
    expect(recorded.sort()).toEqual(["billing-agent 20", "claude-code 10", "claude-code 30"]);
  });

  it("holds a call over the limit until a human approves it, then runs it once", async () => {
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    const agent = await connectAs(token, port);

    const held = said(await pay(agent, 5000));
    expect(held).toContain("NOT DONE YET");
    const id = /dec_[0-9a-f]+/.exec(held)?.[0] ?? "";
    await approve(id, { ledgerPath, via: "test" });

    expect(said(await pay(agent, 5000))).toContain("upstream ran pay_invoice");
    expect(said(await pay(agent, 5000))).toContain("NOT DONE YET");
  });

  it("takes an answer only from the rule's approvers, and a no covers smaller amounts", async () => {
    const policyPath = join(dir, "policy.yaml");
    await writeFile(
      policyPath,
      POLICY.replace("overLimit: pending_approval", "overLimit: pending_approval\n    approvers: [cfo]") +
        "roles:\n  cfo: [telegram:42]\n",
    );
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    const agent = await connectAs(token, port);
    const ask = async (amount: number): Promise<string> =>
      /dec_[0-9a-f]+/.exec(said(await pay(agent, amount)))?.[0] ?? "";

    const first = await ask(5000);
    await expect(approve(first, { ledgerPath, policyPath, via: "mcp:claude-code" })).rejects.toThrow(/not an approver/);
    expect(said(await pay(agent, 5000))).toContain("NOT DONE YET");
    await approve(first, { ledgerPath, policyPath, via: "telegram:42" });
    expect(said(await pay(agent, 5000))).toContain("upstream ran pay_invoice");

    expect(said(await pay(agent, 10))).toContain("upstream ran pay_invoice");
    await deny(await ask(3000), { ledgerPath, policyPath, via: "telegram:42" });
    expect(said(await pay(agent, 10))).toContain("NOT DONE YET");
  });

  it("answers nobody without a valid token, and records nothing", async () => {
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "demo__pay_invoice", arguments: { amount_eur: 10 } },
    });
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

    for (const authorization of [undefined, "Bearer nope", `Bearer ${token}x`, `Basic ${token}`]) {
      const answer = await raw(port, {
        headers: { ...headers, ...(authorization ? { Authorization: authorization } : {}) },
        body,
      });
      expect(answer.status).toBe(401);
      expect(answer.body).not.toContain("demo");
    }
    expect(await readFile(ledgerPath, "utf8")).toBe("");

    // The same request with the token goes through, so the 401s mean something.
    const accepted = await raw(port, { headers: { ...headers, Authorization: `Bearer ${token}` }, body });
    expect(accepted.body).toContain("upstream ran pay_invoice");
  });

  it("warns at startup about what the policy leaves open, as over stdio", async () => {
    const { log } = await serve();
    await expect.poll(log).toContain("shotoku: warning: rules[0] (demo__pay_invoice) approves spending, but no budget");
  });

  it("drops an agent as soon as its token is removed, without a restart", async () => {
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    const agent = await connectAs(token, port);
    await pay(agent, 10);
    await removeAgent(agentsFile, "claude-code");
    await expect(pay(agent, 10)).rejects.toThrow(/Unknown agent token/);
  });

  it("refuses a page that points its own domain at 127.0.0.1", async () => {
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    const answer = await raw(port, {
      headers: { Host: `evil.example:${port}`, Authorization: `Bearer ${token}` },
    });
    expect(answer.status).toBe(403);
  });

  it("refuses a body it should not read, and keeps running", async () => {
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    const headers = { Authorization: `Bearer ${token}` };

    expect((await raw(port, { headers, body: "{ nope" })).status).toBe(400);
    expect((await raw(port, { headers, method: "GET" })).status).toBe(405);
    expect((await raw(port, { headers, path: "/approve" })).status).toBe(404);
    // The server may hang up on an oversized upload before it is all sent.
    const large = await raw(port, { headers, body: "x".repeat(5 * 1024 * 1024) }).catch(() => ({ status: 413 }));
    expect(large.status).toBe(413);

    expect(said(await pay(await connectAs(token, port), 10))).toContain("upstream ran");
  });

  it("gives an agent no way to approve, and no sight of another agent's decisions", async () => {
    const claude = await addAgent(agentsFile, "claude-code");
    const billing = await addAgent(agentsFile, "billing-agent");
    const { port } = await serve({ SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS: "1" });
    const [one, two] = [await connectAs(claude, port), await connectAs(billing, port)];

    const id = /dec_[0-9a-f]+/.exec(said(await pay(one, 5000)))?.[0] ?? "";
    const ask = (client: Client, name: string) => client.callTool({ name, arguments: { decisionId: id } });

    expect(said(await ask(one, "approve_decision"))).toContain("cannot approve");
    expect(said(await ask(one, "get_decision"))).toContain(id);
    expect(said(await ask(one, "get_pending_approvals"))).toContain(id);
    expect(said(await ask(two, "get_decision"))).toContain("not found");
    expect(said(await ask(two, "get_pending_approvals"))).toContain("No pending approvals");
  });

  it("says a payment may have gone through when the upstream dies on it, then starts it again", async () => {
    await writeUpstreams({ DIE_ON_CALL: "1" });
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    const agent = await connectAs(token, port);

    expect(said(await pay(agent, 10))).toContain("It may have gone through");
    expect((await readDecisions(ledgerPath)).length).toBe(1);
    // A second answer of the same kind means a new process took the call.
    expect(said(await pay(agent, 11))).toContain("It may have gone through");
  });

  it("tells doctor which files to check, only with a token", async () => {
    const token = await addAgent(agentsFile, "claude-code");
    const { port } = await serve();
    expect((await raw(port, { method: "GET", path: "/status" })).status).toBe(401);

    const { status, body } = await raw(port, {
      method: "GET",
      path: "/status",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(status).toBe(200);
    const { agent, files } = JSON.parse(body) as { agent: string; files: { subject: string; path: string }[] };
    expect(agent).toBe("claude-code");
    expect(files.map((file) => file.subject)).toEqual([
      "Upstream keys",
      "Policy",
      "Ledger",
      "Agent tokens",
      "Program",
      "Program",
      "Program",
    ]);
    expect(files.at(-1)?.path).toBe(fixture);
  });
});

describe("shotoku-mcp serve started from a folder of the agent's", { timeout: 60_000 }, () => {
  /** Paths are normally looked up from the current folder first. */
  it("does not take its policy or ledger from there", async () => {
    const project = await mkdtemp(join(tmpdir(), "shotoku-agent-project-"));
    await mkdir(join(project, "data"));
    await writeFile(join(project, "policy.yaml"), "rules: []\ndefaultVerdict: approved\n");
    await writeFile(join(project, "shotoku.config.json"), JSON.stringify({ policyPath: "policy.yaml" }));
    const token = await addAgent(agentsFile, "claude-code");

    const { port } = await serve({ SHOTOKU_POLICY: "", SHOTOKU_LEDGER: "" }, project);
    expect(said(await pay(await connectAs(token, port), 5000))).toContain("NOT DONE YET");
    expect(await readDecisions(ledgerPath)).toHaveLength(1);
  });
});

describe("shotoku-mcp serve refuses to start", { timeout: 60_000 }, () => {
  it.each([
    ["when agents could approve their own requests", { SHOTOKU_MCP_ALLOW_APPROVALS: "1" }, /approve their own/],
    ["without a policy", { SHOTOKU_POLICY: join(tmpdir(), "no-such-policy.yaml") }, /Policy file not found/],
    ["without a home", { SHOTOKU_HOME: join(tmpdir(), "no-such-home") }, /home .* cannot be opened/],
    ["on a port that is not one", { SHOTOKU_MCP_PORT: "80a" }, /SHOTOKU_MCP_PORT/],
  ])("%s", async (_name, env, reason) => {
    const { output, exitCode } = await serve(env);
    expect(exitCode).toBe(1);
    expect(output).toMatch(reason);
    expect(output).not.toMatch(/\n\s+at /);
  });

  it("when it cannot write the ledger", async () => {
    // Its folder cannot be made: a file of that name is in the way.
    const { output, exitCode } = await serve({ SHOTOKU_LEDGER: join(dir, "policy.yaml", "decisions.jsonl") });
    expect(exitCode).toBe(1);
    expect(output).toMatch(/did not start/);
  });

  it("with a damaged agents file", async () => {
    await writeFile(agentsFile, "{ nope");
    const { output, exitCode } = await serve();
    expect(exitCode).toBe(1);
    expect(output).toMatch(/agents file/);
  });

  it("on a port in use, and names it", async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const { port } = taken.address() as AddressInfo;
    try {
      const { output, exitCode } = await serve({ SHOTOKU_MCP_PORT: String(port) });
      expect(exitCode).toBe(1);
      expect(output).toContain(`Port ${port} is already in use`);
    } finally {
      taken.close();
    }
  });
});

describe("shotoku-mcp connect", { timeout: 60_000 }, () => {
  /** What a host that only starts local servers does. */
  async function connectThroughShim(env: Record<string, string>): Promise<Client> {
    const client = new Client({ name: "stdio-only-host", version: "0.0.0" });
    clients.push(client);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--import", "tsx", entry, "connect"],
        cwd: mcpDir,
        env: environment(env),
        stderr: "ignore",
      }),
    );
    return client;
  }

  it("lets a host that only starts local servers use the server", async () => {
    const token = await addAgent(agentsFile, "claude-desktop");
    const { port } = await serve();
    const agent = await connectThroughShim({
      SHOTOKU_URL: `http://127.0.0.1:${port}/mcp`,
      SHOTOKU_TOKEN: token,
    });

    expect((await agent.listTools()).tools.map((tool) => tool.name)).toContain("demo__pay_invoice");
    expect(said(await pay(agent, 10))).toContain("upstream ran pay_invoice");
    expect(await readFile(ledgerPath, "utf8")).toContain('"actor":"claude-desktop"');
  });

  it("answers with the reason when the token is wrong or nothing is listening", async () => {
    const { port } = await serve();
    await expect(
      connectThroughShim({ SHOTOKU_URL: `http://127.0.0.1:${port}/mcp`, SHOTOKU_TOKEN: "shk_wrong" }),
    ).rejects.toThrow(/does not know this agent token/);
    await expect(
      connectThroughShim({ SHOTOKU_URL: `http://127.0.0.1:${await freePort()}/mcp`, SHOTOKU_TOKEN: "shk_x" }),
    ).rejects.toThrow(/not answering at .* Start it with: shotoku-mcp serve/);
  });
});
