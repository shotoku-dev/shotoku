import { describe, it, expect, beforeEach } from "vitest";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { authorize } from "../authorize.js";
import { getLedgerIntegrity, getPolicyChanges, readDecisions } from "../ledger.js";
import { policyFingerprint } from "../fingerprint.js";
import { validatePolicy } from "../validation.js";
import { createSignedSnapshot, verifySignedSnapshot } from "../snapshot.js";

/**
 * Finding 6 of the simulation: a ???9,000 payment was refused, someone raised
 * the limits in the file, and the same payment was approved. The ledger
 * passed its integrity check and did not show that the policy had changed.
 */

const POLICY = (limit: number) => `
currency: EUR
rules:
  - resource: bank__pay
    verdict: approved
    maxAmount: ${limit}
defaultVerdict: denied
`;

let dir: string;
let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-policy-change-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(policyPath, POLICY(5000));
});

const pay = (amount: number) =>
  authorize(
    { actor: "ap-agent", action: "purchase", resource: "bank__pay", amount },
    { policyPath, ledgerPath },
  );

const kinds = async () =>
  (await readFile(ledgerPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { kind?: string }).kind ?? "decision");

describe("policy changes on the ledger", () => {
  it("records the change between a refusal and the approval it allowed", async () => {
    const refused = await pay(9000);
    expect(refused.status).toBe("denied");

    await writeFile(policyPath, POLICY(10000));
    const approved = await pay(9000);
    expect(approved.status).toBe("approved");

    expect(await kinds()).toEqual(["policy_change", "decision", "policy_change", "decision"]);

    const [first, second] = await getPolicyChanges(ledgerPath);
    const [before, after] = await readDecisions(ledgerPath);
    expect(first).toMatchObject({ previousHash: null, policyHash: before!.policyHash });
    expect(second).toMatchObject({
      previousHash: before!.policyHash,
      policyHash: after!.policyHash,
      timestamp: after!.timestamp,
    });
    expect(second!.policyHash).not.toBe(second!.previousHash);
    expect(second!.fileModifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("stamps every decision with the fingerprint of its policy", async () => {
    const decision = await pay(100);
    const [entry] = await readDecisions(ledgerPath);
    expect(entry!.decisionId).toBe(decision.decisionId);
    expect(entry!.policyHash).toBe(
      policyFingerprint(validatePolicy(parse(POLICY(5000)))),
    );
  });

  it("ignores comments and layout: the fingerprint is of the policy, not the file", async () => {
    await pay(100);
    await writeFile(policyPath, `# reviewed by finance\n${POLICY(5000).replace(/\n\n/g, "\n")}`);
    await pay(100);
    expect(await getPolicyChanges(ledgerPath)).toHaveLength(1);
  });

  it("stays verifiable, with history and a signed snapshot", async () => {
    await pay(9000);
    await writeFile(policyPath, POLICY(10000));
    await pay(9000);

    const report = await getLedgerIntegrity(ledgerPath);
    expect(report.recordCount).toBe(4);

    const secret = "a-test-secret-that-is-long-enough-123456";
    const snapshot = await createSignedSnapshot({ policyPath, ledgerPath, secret });
    expect((await verifySignedSnapshot(snapshot, { secret, policyPath, ledgerPath })).verified).toBe(
      true,
    );
  });

  it("reads a ledger written before fingerprints, and starts recording", async () => {
    const legacy = {
      decisionId: "dec_000000000001",
      timestamp: new Date().toISOString(),
      request: { actor: "ap-agent", action: "purchase", resource: "bank__pay", amount: 1 },
      response: {
        approved: true,
        status: "approved",
        reasons: [],
        explanation: { summary: "Approved." },
        decisionId: "dec_000000000001",
        timestamp: new Date().toISOString(),
      },
    };
    await appendFile(ledgerPath, `${JSON.stringify(legacy)}\n`);

    await pay(100);
    expect(await kinds()).toEqual(["decision", "policy_change", "decision"]);
    expect((await getPolicyChanges(ledgerPath))[0]?.previousHash).toBeNull();
    expect((await getLedgerIntegrity(ledgerPath)).legacyRecordCount).toBe(1);
  });
});
