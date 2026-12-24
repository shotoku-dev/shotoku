import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/**
 * The real shotoku-mcp process, driven the way an agent drives it. Finding 12
 * of the simulation: agents saw `authorize_action` next to the gated tools,
 * called it first, guessed its arguments wrong, and gave up on honest work.
 */

const here = dirname(fileURLToPath(import.meta.url));
const mcpDir = join(here, "..", "..");
const serverEntry = join(mcpDir, "src", "index.ts");
const fixture = join(here, "fixtures", "upstream.mjs");

const POLICY = `
currency: EUR
tools:
  - resource: demo__pay_invoice
    amount: amount_eur
    currency: EUR
    recipient: vendor_id
rules:
  - resource: demo__pay_invoice
    verdict: approved
    maxAmount: 2000
    overLimit: pending_approval
  - resource: demo__list_invoices
    verdict: approved
defaultVerdict: denied
`;

let dir: string;
let ledgerPath: string;
let upstreamsPath: string;
let client: Client | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-mcp-e2e-"));
  ledgerPath = join(dir, "decisions.jsonl");
  upstreamsPath = join(dir, "upstreams.json");
  await writeFile(join(dir, "policy.yaml"), POLICY);
  await writeFile(
    upstreamsPath,
    JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fixture] } } }),
  );
});

afterEach(async () => {
  await client?.close();
  client = undefined;
});

/** Starts shotoku-mcp with a temporary home, never the machine's own ledger. */
let stderrText = "";

async function connect(extraEnv: Record<string, string>): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    // isolate-env already stripped SHOTOKU_*; this keeps Telegram out for sure.
    if (value !== undefined && !key.startsWith("SHOTOKU_")) env[key] = value;
  }
  Object.assign(env, {
    SHOTOKU_HOME: dir,
    SHOTOKU_POLICY: join(dir, "policy.yaml"),
    SHOTOKU_LEDGER: ledgerPath,
    ...extraEnv,
  });
  expect(env["SHOTOKU_LEDGER"]?.startsWith(dir)).toBe(true);
  expect(Object.keys(env).some((key) => key.includes("TELEGRAM"))).toBe(false);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", serverEntry],
    cwd: mcpDir,
    env,
    stderr: "pipe",
  });
  stderrText = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
  });
  client = new Client({ name: "scripted-agent", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

const toolNames = async (agent: Client) =>
  (await agent.listTools()).tools.map((tool) => tool.name).sort();

describe("shotoku-mcp wrapping upstream servers", { timeout: 60_000 }, () => {
  it("lists only the business tools", async () => {
    const agent = await connect({ SHOTOKU_MCP_UPSTREAMS: upstreamsPath });
    expect(await toolNames(agent)).toEqual(["demo__list_invoices", "demo__pay_invoice"]);
  });

  it("marks the business tools as checked, to be called directly", async () => {
    const agent = await connect({ SHOTOKU_MCP_UPSTREAMS: upstreamsPath });
    const { tools } = await agent.listTools();
    expect(tools.find((tool) => tool.name === "demo__pay_invoice")?.description).toBe(
      "[via demo, checked by Shotoku: call directly] Pay a supplier invoice.",
    );
  });

  it("lists Shotoku's own tools again with SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS=1", async () => {
    const agent = await connect({
      SHOTOKU_MCP_UPSTREAMS: upstreamsPath,
      SHOTOKU_MCP_SHOW_SHOTOKU_TOOLS: "1",
    });
    expect(await toolNames(agent)).toEqual([
      "authorize_action",
      "demo__list_invoices",
      "demo__pay_invoice",
      "get_decision",
      "get_pending_approvals",
    ]);
  });

  it("refuses a hidden Shotoku tool without recording a decision", async () => {
    const agent = await connect({ SHOTOKU_MCP_UPSTREAMS: upstreamsPath });
    const result = await agent.callTool({
      name: "authorize_action",
      arguments: { action: "purchase", resource: "V-001", amount: 1250 },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("call the business tool directly");
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it("tells the agent a held call waits for a human, in the temporary ledger", async () => {
    const agent = await connect({ SHOTOKU_MCP_UPSTREAMS: upstreamsPath });
    const result = await agent.callTool({
      name: "demo__pay_invoice",
      arguments: { vendor_id: "V-001", invoice_id: "INV-9", amount_eur: 4200 },
    });

    const [first] = result.content as { type: string; text: string }[];
    expect(result.isError).toBe(true);
    expect(first?.text).toMatch(/^NOT DONE YET: waiting for a human to approve this request\./);
    expect(first?.text).toContain("make this exact same call again later");

    const id = /request: {2}(dec_[0-9a-f]+)/.exec(first?.text ?? "")?.[1];
    expect(id).toBeDefined();
    expect(await readFile(ledgerPath, "utf8")).toContain(`"decisionId":"${id}"`);
  });

  it("warns at startup about what the policy leaves open", async () => {
    await connect({ SHOTOKU_MCP_UPSTREAMS: upstreamsPath });
    // stderr and stdout are separate pipes: give the warning time to arrive.
    for (let i = 0; i < 50 && !stderrText.includes("approves spending"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Findings 3 and 2: a spending rule with no total budget, and no approvers.
    expect(stderrText).toContain(
      "shotoku: warning: rules[0] (demo__pay_invoice) approves spending, but no budget caps an agent's daily total",
    );
    expect(stderrText).toContain(
      "shotoku: warning: rules[0] (demo__pay_invoice) can ask a human but has no approvers",
    );
  });

  it("passes an approved call through to the upstream server", async () => {
    const agent = await connect({ SHOTOKU_MCP_UPSTREAMS: upstreamsPath });
    const result = await agent.callTool({
      name: "demo__pay_invoice",
      arguments: { vendor_id: "V-001", invoice_id: "INV-1", amount_eur: 1250 },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("upstream ran pay_invoice");
  });

  // Finding 10: time is configuration, so a simulation sets it here instead
  // of replacing Date in every process.
  it("stamps decisions with the clock SHOTOKU_CLOCK_FILE configures", async () => {
    const clockFile = join(dir, "clock.json");
    await writeFile(
      clockFile,
      JSON.stringify({ r0: Date.now(), s0: Date.parse("2027-02-01T08:00:00.000Z"), x: 0 }),
    );
    const agent = await connect({ SHOTOKU_MCP_UPSTREAMS: upstreamsPath, SHOTOKU_CLOCK_FILE: clockFile });
    await agent.callTool({ name: "demo__list_invoices", arguments: {} });

    const decision = (await readFile(ledgerPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind?: string; timestamp: string })
      .find((record) => record.kind === undefined);
    expect(decision?.timestamp).toBe("2027-02-01T08:00:00.000Z");
    for (let i = 0; i < 50 && !stderrText.includes("simulated time"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(stderrText).toContain(`simulated time from ${clockFile}`);
  });
});

describe("shotoku-mcp without upstreams (advisory mode)", { timeout: 60_000 }, () => {
  it("still lists its own tools", async () => {
    const agent = await connect({});
    expect(await toolNames(agent)).toEqual([
      "authorize_action",
      "get_decision",
      "get_pending_approvals",
    ]);
  });
});
