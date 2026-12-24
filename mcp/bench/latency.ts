/**
 * Time Shotoku adds to one wrapped tool call, through the real shotoku-mcp
 * process, as the ledger grows. Same method as the simulation's
 * evidence/latency.txt: 25 calls one at a time, then 6 rounds of 6 at once,
 * for a ledger of about 0, 500 and 1,500 records.
 *
 *   pnpm --filter shotoku-mcp build && pnpm --filter shotoku-mcp bench:latency
 *
 * Runs in a temporary directory with its own policy and ledger; it never
 * reads SHOTOKU_LEDGER or the Telegram variables of the machine.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { authorize } from "@shotoku/core";

const here = dirname(fileURLToPath(import.meta.url));
const serverEntry = join(here, "..", "dist", "index.js");
const fixture = join(here, "..", "src", "__tests__", "fixtures", "upstream.mjs");

const POLICY = `
rules:
  - resource: demo__list_invoices
    verdict: approved
defaultVerdict: denied
`;

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("SHOTOKU_")) env[key] = value;
  }
  return { ...env, ...extra };
}

async function connect(command: string, args: string[], env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "latency-bench", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command, args, env, stderr: "ignore" }));
  return client;
}

function quantile(values: readonly number[], q: number): string {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!.toFixed(0);
}

async function measure(client: Client, tool: string, label: string): Promise<string> {
  const call = async (): Promise<number> => {
    const start = performance.now();
    await client.callTool({ name: tool, arguments: {} });
    return performance.now() - start;
  };
  for (let i = 0; i < 3; i++) await call(); // warm up
  const alone: number[] = [];
  const together: number[] = [];
  for (let i = 0; i < 25; i++) alone.push(await call());
  for (let i = 0; i < 6; i++) together.push(...(await Promise.all(Array.from({ length: 6 }, call))));
  return `${label}: one call at a time ${quantile(alone, 0.5)} ms (slowest 5%: ${quantile(alone, 0.95)} ms); six at once ${quantile(together, 0.5)} ms (slowest 5%: ${quantile(together, 0.95)} ms)`;
}

const dir = await mkdtemp(join(tmpdir(), "shotoku-latency-"));
const policyPath = join(dir, "policy.yaml");
const ledgerPath = join(dir, "decisions.jsonl");
const upstreamsPath = join(dir, "upstreams.json");
await writeFile(policyPath, POLICY);
await writeFile(
  upstreamsPath,
  JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fixture] } } }),
);
const lines: string[] = [];

try {
  const bare = await connect(process.execPath, [fixture], cleanEnv({}));
  lines.push(await measure(bare, "list_invoices", "Without Shotoku"));
  await bare.close();

  const env = cleanEnv({
    SHOTOKU_HOME: dir,
    SHOTOKU_POLICY: policyPath,
    SHOTOKU_LEDGER: ledgerPath,
    SHOTOKU_MCP_UPSTREAMS: upstreamsPath,
  });
  if (!env["SHOTOKU_LEDGER"]!.startsWith(dir)) throw new Error("ledger outside the temp dir");
  const gated = await connect(process.execPath, [serverEntry], env);

  let records = 0;
  for (const size of [0, 500, 1500]) {
    for (; records < size; records++) {
      await authorize(
        { actor: "filler", action: "mcp_tool", resource: "demo__list_invoices", rail: "mcp" },
        { policyPath, ledgerPath },
      );
    }
    lines.push(await measure(gated, "demo__list_invoices", `Ledger of about ${size} records`));
    records += 64; // the calls just measured were recorded too
  }
  await gated.close();
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log(lines.join("\n"));
