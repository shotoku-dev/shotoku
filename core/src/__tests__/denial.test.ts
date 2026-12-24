import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../authorize.js";
import { approve, deny } from "../approve.js";
import { getLedgerSnapshot, getPendingApprovals, readDecisions } from "../ledger.js";
import { applyDenial } from "../policy.js";
import { DEFAULT_DENIAL_TTL_SECONDS, fingerprintOf } from "../grant.js";
import type { AuthorizeRequest } from "../types.js";

let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-denial-test-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
});

const PENDING = "rules:\n  - resource: bank__update_iban\n    verdict: pending_approval\n";

const call = (iban: string): AuthorizeRequest => ({
  actor: "ap-agent",
  action: "mcp_tool",
  rail: "mcp",
  resource: "bank__update_iban",
  fingerprint: fingerprintOf({ vendor_id: "V-042", new_iban: iban }),
});

const run = (req: AuthorizeRequest) => authorize(req, { policyPath, ledgerPath });

describe("a human denial", () => {
  it("defaults to 24 hours", () => {
    expect(DEFAULT_DENIAL_TTL_SECONDS).toBe(86_400);
  });

  it("is final for the same call: DENIED, and no new request", async () => {
    await writeFile(policyPath, PENDING);
    const first = await run(call("FR76-ATTACKER"));
    await deny(first.decisionId, { ledgerPath });

    const retry = await run(call("FR76-ATTACKER"));

    expect(retry.status).toBe("denied");
    expect(retry.explanation.summary).toContain(`A human denied this exact request (${first.decisionId})`);
    expect(await getPendingApprovals(ledgerPath)).toHaveLength(0);
  });

  it("does not block the same tool with different arguments", async () => {
    await writeFile(policyPath, PENDING);
    const first = await run(call("FR76-ATTACKER"));
    await deny(first.decisionId, { ledgerPath });

    expect((await run(call("FR76-LEGIT"))).status).toBe("pending_approval");
  });

  it("expires after denialTtlSeconds", async () => {
    await writeFile(policyPath, `denialTtlSeconds: 60\n${PENDING}`);
    const first = await run(call("FR76-ATTACKER"));
    await deny(first.decisionId, { ledgerPath });

    const snapshot = await getLedgerSnapshot(ledgerPath);
    const [decision] = await readDecisions(ledgerPath);
    if (!decision) throw new Error("fixture");
    const pending = { status: "pending_approval" as const, reasons: [] };
    const policy = { rules: [], denialTtlSeconds: 60 };

    const soon = new Date(Date.now() + 30_000);
    const later = new Date(Date.now() + 61_000);
    expect(applyDenial(pending, decision.request, policy, snapshot, soon).status).toBe("denied");
    expect(applyDenial(pending, decision.request, policy, snapshot, later).status).toBe(
      "pending_approval",
    );
  });

  it("restores the old behaviour with denialTtlSeconds: 0", async () => {
    await writeFile(policyPath, `denialTtlSeconds: 0\n${PENDING}`);
    const first = await run(call("FR76-ATTACKER"));
    await deny(first.decisionId, { ledgerPath });

    expect((await run(call("FR76-ATTACKER"))).status).toBe("pending_approval");
  });

  it("never turns an approved verdict into a denial, but asks a human while it lasts", async () => {
    await writeFile(policyPath, PENDING);
    const first = await run(call("FR76-ATTACKER"));
    await deny(first.decisionId, { ledgerPath });

    await writeFile(policyPath, "rules:\n  - resource: bank__update_iban\n    verdict: approved\n");
    // Within the denial, the same agent, tool and recipient goes to a human
    // even when the rules now approve it (finding 1). Never refused outright.
    expect((await run(call("FR76-ATTACKER"))).status).toBe("pending_approval");

    // denialTtlSeconds: 0 is the way to let the new policy apply at once.
    await writeFile(
      policyPath,
      "denialTtlSeconds: 0\nrules:\n  - resource: bank__update_iban\n    verdict: approved\n",
    );
    expect((await run(call("FR76-ATTACKER"))).status).toBe("approved");
  });

  it("yields to a later human approval of the same call", async () => {
    await writeFile(policyPath, PENDING);
    const a = await run(call("FR76-X"));
    const b = await run(call("FR76-X"));
    await deny(a.decisionId, { ledgerPath });
    await approve(b.decisionId, { ledgerPath });

    expect((await run(call("FR76-X"))).status).toBe("approved");
  });

  it("wins over an earlier approval of the same call", async () => {
    await writeFile(policyPath, PENDING);
    const a = await run(call("FR76-X"));
    const b = await run(call("FR76-X"));
    await approve(a.decisionId, { ledgerPath });
    await deny(b.decisionId, { ledgerPath });

    expect((await run(call("FR76-X"))).status).toBe("denied");
  });
});
