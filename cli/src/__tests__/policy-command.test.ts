import { describe, it, expect, beforeEach } from "vitest";
import { readFile, readdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "@shotoku/core";
import { checkPolicy, tryPolicy } from "../policy-check.js";

/**
 * Finding 11: there was no way to check a policy file, or to see what it
 * decides for a request, without recording decisions in the real ledger.
 */

const POLICY = `
currency: EUR
tools:
  - resource: demo-bank__pay_invoice
    amount: amount_eur
    currency: EUR
    recipient: vendor_id
rules:
  - resource: demo-bank__pay_invoice
    actor: "ap-*"
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    overLimit:
      maxAmount: pending_approval
      maxDailyAmount: denied
defaultVerdict: denied
`;

let dir: string;
let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-policy-cmd-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(policyPath, POLICY);
});

const payment = { actor: "ap-agent", action: "purchase" as const, resource: "demo-bank__pay_invoice", amount: 1900, currency: "EUR", recipient: "V-STEEL" };

describe("shotoku policy check", () => {
  it("says the file is valid, what it holds, and what it leaves open", async () => {
    const result = await checkPolicy(policyPath);
    expect(result.ok).toBe(true);
    const lines = result.text.split("\n");
    expect(lines[0]).toBe(`✓ ${policyPath} is valid`);
    expect(lines[1]).toMatch(/^ {2}1 rule · 1 tool mapping · currency EUR · default denied · sha256:[0-9a-f]{12}$/);
    expect(result.text).toContain("⚠ Policy warnings:");
    expect(result.text).toContain("approves spending, but no budget caps an agent's daily total");
  });

  it("names the problem in an invalid file", async () => {
    await writeFile(policyPath, "rules:\n  - resource: x\n    verdict: approved\n    maxAmonut: 5\n");
    const result = await checkPolicy(policyPath);
    expect(result.ok).toBe(false);
    expect(result.text).toMatch(/^✗ .*policy\.yaml is not valid\n {2}.*maxAmonut/);
  });

  it("says when there is no file", async () => {
    const result = await checkPolicy(join(dir, "missing.yaml"));
    expect(result.ok).toBe(false);
    expect(result.text).toContain("missing.yaml");
  });
});

describe("shotoku policy try", () => {
  it("plays repeated requests in order, so a per-supplier limit can be tried", async () => {
    const result = await tryPolicy({ policyPath, ledgerPath, request: payment, times: 3, fromLedger: false });
    expect(result.responses.map((r) => r.status)).toEqual(["approved", "approved", "denied"]);
    expect(result.text).toContain("against an empty ledger. Nothing is recorded.");
    expect(result.text).toContain("3. ✗ DENIED");
    expect(result.text).toContain("Daily total €5700 to V-STEEL would exceed daily limit of €5000");
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it("reads tool arguments through the policy's tools mapping", async () => {
    const result = await tryPolicy({
      policyPath,
      ledgerPath,
      request: { actor: "ap-agent", action: "mcp_tool", rail: "mcp", resource: "demo-bank__pay_invoice" },
      arguments: { amount_eur: 2500, vendor_id: "V-STEEL" },
      times: 1,
      fromLedger: false,
    });
    expect(result.responses[0]?.status).toBe("pending_approval");
    expect(result.text).toContain("Amount €2500 exceeds per-transaction limit of €2000");
  });

  it("can start from today's totals in the ledger, and leaves the ledger as it was", async () => {
    await authorize({ ...payment, amount: 2000 }, { policyPath, ledgerPath });
    await authorize({ ...payment, amount: 2000 }, { policyPath, ledgerPath });
    const before = await readFile(ledgerPath);
    const beforeTime = (await stat(ledgerPath)).mtimeMs;
    const filesBefore = await readdir(dir);

    const result = await tryPolicy({ policyPath, ledgerPath, request: payment, times: 1, fromLedger: true });

    expect(result.responses[0]?.status).toBe("denied");
    expect(result.text).toContain(`against a copy of ${ledgerPath}. Nothing is recorded.`);
    expect((await readFile(ledgerPath)).equals(before)).toBe(true);
    expect((await stat(ledgerPath)).mtimeMs).toBe(beforeTime);
    expect(await readdir(dir)).toEqual(filesBefore);
  });
});
