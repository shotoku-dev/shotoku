import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../authorize.js";
import { getLedgerIntegrity, readDecisions } from "../ledger.js";
import { anchorPathFor } from "../anchor.js";

/**
 * The hash chain proves no committed line was edited. It cannot prove no line
 * is missing at the end, or that the integrity fields were not stripped to make
 * records look like legacy ones. The anchor file and the legacy-after-chained
 * rule close those two gaps.
 */

let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-anchor-test-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(policyPath, "rules:\n  - resource: openai.com\n    verdict: approved\n");
});

afterEach(() => {
  delete process.env["SHOTOKU_SNAPSHOT_SECRET"];
});

async function decide(times: number): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await authorize(
      { actor: "agent-1", action: "api_call", resource: "openai.com", amount: 1 },
      { policyPath, ledgerPath },
    );
  }
}

async function lines(): Promise<string[]> {
  return (await readFile(ledgerPath, "utf8")).split("\n").filter(Boolean);
}

async function writeLines(kept: readonly string[]): Promise<void> {
  await writeFile(ledgerPath, kept.map((line) => `${line}\n`).join(""));
}

function stripIntegrity(line: string): string {
  const { integrity: _integrity, ...rest } = JSON.parse(line) as Record<string, unknown>;
  return JSON.stringify(rest);
}

describe("ledger anchor", () => {
  it("is written next to the ledger with the head of the chain", async () => {
    await decide(3);
    const anchor = JSON.parse(await readFile(anchorPathFor(ledgerPath), "utf8")) as Record<string, unknown>;
    const report = await getLedgerIntegrity(ledgerPath);

    // 3 decisions and the policy_change written before the first (finding 6).
    expect(anchor).toMatchObject({ version: 1, sequence: 4, hash: report.headHash });
    expect(report.anchor).toBe("unsigned");
  });

  it("detects the last lines being deleted", async () => {
    await decide(3);
    await writeLines((await lines()).slice(0, 2));

    await expect(readDecisions(ledgerPath)).rejects.toThrow(
      /Ledger is truncated: the anchor records 4 records, the file has 2/,
    );
  });

  it("detects the whole ledger being deleted", async () => {
    await decide(2);
    await rm(ledgerPath);

    await expect(readDecisions(ledgerPath)).rejects.toThrow(/Ledger is truncated/);
  });

  it("detects a different record at the anchored position", async () => {
    // What a re-chained forgery looks like: the right number of records, all
    // validly chained, but not the record the anchor saw.
    await decide(3);
    await writeFile(
      anchorPathFor(ledgerPath),
      JSON.stringify({ version: 1, sequence: 3, hash: "0".repeat(64), updatedAt: new Date().toISOString() }),
    );

    await expect(readDecisions(ledgerPath)).rejects.toThrow(/record 3 does not match the anchor/);
  });

  it("accepts an anchor that lags behind the file", async () => {
    await decide(2);
    const lagging = await readFile(anchorPathFor(ledgerPath), "utf8");
    await decide(1);
    await writeFile(anchorPathFor(ledgerPath), lagging);

    expect(await readDecisions(ledgerPath)).toHaveLength(3);
  });

  it("is optional: a ledger without one reads, and says so", async () => {
    await decide(2);
    await rm(anchorPathFor(ledgerPath));

    expect(await readDecisions(ledgerPath)).toHaveLength(2);
    expect((await getLedgerIntegrity(ledgerPath)).anchor).toBe("missing");
  });

  it("explains how to reset a ledger on purpose", async () => {
    await decide(1);
    await rm(ledgerPath);
    await expect(readDecisions(ledgerPath)).rejects.toThrow(/delete .*\.anchor as well/);
  });
});

describe("stripped integrity fields", () => {
  it("are tampering once the chain has started", async () => {
    await decide(3);
    const all = await lines();
    await writeLines([all[0] ?? "", all[1] ?? "", stripIntegrity(all[2] ?? "")]);

    await expect(readDecisions(ledgerPath)).rejects.toThrow(
      /line 3: record has no integrity data, but earlier records are chained/,
    );
  });

  it("on every record are caught by the anchor", async () => {
    await decide(2);
    await writeLines((await lines()).map(stripIntegrity));

    // 2 decisions after a policy_change: the anchor names record 3.
    await expect(readDecisions(ledgerPath)).rejects.toThrow(/record 3 has no integrity data/);
  });

  it("are still fine on legacy records before the chain starts", async () => {
    await decide(2);
    await rm(anchorPathFor(ledgerPath));
    const all = await lines();
    await writeLines([stripIntegrity(all[0] ?? ""), all[1] ?? "", all[2] ?? ""]);
    // Re-chaining is not needed here: a legacy prefix is how old ledgers look,
    // but this second record's chain now starts from a legacy hash, which the
    // existing verifier recomputes identically.
    expect(await readDecisions(ledgerPath)).toHaveLength(2);
  });
});

describe("signed anchors", () => {
  it("are signed when SHOTOKU_SNAPSHOT_SECRET is set", async () => {
    process.env["SHOTOKU_SNAPSHOT_SECRET"] = "test-secret";
    await decide(2);

    expect((await getLedgerIntegrity(ledgerPath)).anchor).toBe("signed");
  });

  it("detect an anchor rewritten without the secret", async () => {
    process.env["SHOTOKU_SNAPSHOT_SECRET"] = "test-secret";
    await decide(3);
    await writeLines((await lines()).slice(0, 2));
    const anchor = JSON.parse(await readFile(anchorPathFor(ledgerPath), "utf8")) as Record<string, unknown>;
    const report = { ...anchor, sequence: 2 };
    await writeFile(anchorPathFor(ledgerPath), JSON.stringify(report));

    await expect(readDecisions(ledgerPath)).rejects.toThrow(/anchor signature does not match/);
  });

  it("refuse an unsigned anchor while the secret is set", async () => {
    await decide(2);
    process.env["SHOTOKU_SNAPSHOT_SECRET"] = "test-secret";

    await expect(readDecisions(ledgerPath)).rejects.toThrow(/anchor is not signed/);
  });
});
