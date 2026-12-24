import { describe, it, expect, beforeEach } from "vitest";
import { appendFile, mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../authorize.js";
import {
  getLedgerIntegrity,
  getLedgerSnapshot,
  ledgerReadCounters,
  readDecisions,
} from "../ledger.js";

/**
 * Finding 9: every decision reread, reparsed and rehashed the whole ledger,
 * twice, so one call took 21 ms on an empty ledger and 74 ms at 1,500
 * records. A process now keeps what it has verified and reads only what was
 * appended since, from any process. Whatever else changed in the file is read
 * and verified again in full, and a problem found there stops decisions.
 */

let dir: string;
let policyPath: string;
let ledgerPath: string;

const REQUEST = { actor: "ap-agent", action: "purchase", resource: "bank__pay", amount: 10 } as const;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-ledger-cache-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(
    policyPath,
    "rules:\n  - resource: bank__pay\n    verdict: approved\n    maxDailyAmount: 1000000\n",
  );
});

async function fill(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await authorize(REQUEST, { policyPath, ledgerPath });
}

describe("one decision on a long ledger", { timeout: 60_000 }, () => {
  it("verifies only the records appended since the last one", async () => {
    await fill(300);
    const before = ledgerReadCounters().recordsVerified;
    await authorize(REQUEST, { policyPath, ledgerPath });
    // The snapshot sees the previous decision, the append sees nothing new.
    expect(ledgerReadCounters().recordsVerified - before).toBeLessThanOrEqual(2);
  });

  it("still counts every record in the totals", async () => {
    await fill(120);
    const snapshot = await getLedgerSnapshot(ledgerPath);
    expect(snapshot.dailyTotals["ap-agent|bank__pay"]).toBe(120 * 10_000_000);
  });

  it("sees records another process appended", async () => {
    await fill(3);
    await readDecisions(ledgerPath);
    // Another writer: same chain, written straight to the file.
    const other = join(dir, "other.jsonl");
    await writeFile(other, await readFile(ledgerPath, "utf8"));
    await authorize(REQUEST, { policyPath, ledgerPath: other });
    await writeFile(ledgerPath, await readFile(other, "utf8"));
    await writeFile(`${ledgerPath}.anchor`, await readFile(`${other}.anchor`, "utf8"));

    expect(await readDecisions(ledgerPath)).toHaveLength(4);
    expect((await getLedgerSnapshot(ledgerPath)).dailyTotals["ap-agent|bank__pay"]).toBe(
      4 * 10_000_000,
    );
  });
});

describe("a ledger changed behind the process's back", { timeout: 60_000 }, () => {
  it("stops decisions when a line is appended that does not chain", async () => {
    await fill(5);
    await appendFile(ledgerPath, `${JSON.stringify({ decisionId: "dec_forged" })}\n`);
    await expect(authorize(REQUEST, { policyPath, ledgerPath })).rejects.toThrow(/corrupt/i);
  });

  it("stops decisions when an earlier record is edited", async () => {
    await fill(5);
    const raw = await readFile(ledgerPath, "utf8");
    await writeFile(ledgerPath, raw.replace('"amount":10', '"amount":1'));
    await expect(authorize(REQUEST, { policyPath, ledgerPath })).rejects.toThrow(/corrupt|altered/i);
  });

  it("stops decisions when the file is cut short", async () => {
    await fill(5);
    const lines = (await readFile(ledgerPath, "utf8")).split("\n");
    await writeFile(ledgerPath, `${lines.slice(0, 3).join("\n")}\n`);
    await expect(authorize(REQUEST, { policyPath, ledgerPath })).rejects.toThrow(/truncated/i);
  });

  it("stops decisions when a same-length edit restores the modification time", async () => {
    await fill(5);
    const before = await stat(ledgerPath);
    const raw = await readFile(ledgerPath, "utf8");
    await writeFile(ledgerPath, raw.replace('"amount":10', '"amount":20'));
    await utimes(ledgerPath, before.atime, before.mtime);
    await expect(authorize(REQUEST, { policyPath, ledgerPath })).rejects.toThrow(/corrupt|altered/i);
  });

  it("is always read in full by the integrity check", async () => {
    await fill(50);
    const before = ledgerReadCounters().recordsVerified;
    await getLedgerIntegrity(ledgerPath);
    expect(ledgerReadCounters().recordsVerified - before).toBeGreaterThanOrEqual(50);
  });
});
