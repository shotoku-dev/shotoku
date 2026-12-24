import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../authorize.js";
import { approve, deny } from "../approve.js";
import { waitForAnswer } from "../wait.js";

/**
 * Finding 8: nothing tells an application that a human answered. It has to
 * reread the ledger, and a yes it does not notice within 15 minutes is lost.
 * waitForAnswer() returns as soon as the answer is in the ledger, from any
 * process, with the time by which the approved call must be made again.
 */

let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-wait-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(
    policyPath,
    "grantTtlSeconds: 600\nrules:\n  - resource: bank__update_iban\n    verdict: pending_approval\n",
  );
});

async function pending(): Promise<string> {
  const response = await authorize(
    { actor: "ap-agent", action: "mcp_tool", resource: "bank__update_iban" },
    { policyPath, ledgerPath },
  );
  expect(response.status).toBe("pending_approval");
  return response.decisionId;
}

describe("waitForAnswer", () => {
  it("returns the approval as soon as it is recorded, with the time to retry by", async () => {
    const decisionId = await pending();
    const waiting = waitForAnswer(decisionId, { ledgerPath, policyPath, pollMs: 20 });
    setTimeout(() => void approve(decisionId, { ledgerPath, via: "cli:cfo@desk" }), 60);

    const answer = await waiting;
    expect(answer.status).toBe("approved");
    if (answer.status !== "approved") return;
    expect(answer.approval.via).toBe("cli:cfo@desk");
    expect(Date.parse(answer.retryBy) - Date.parse(answer.approval.timestamp)).toBe(600_000);
  });

  it("returns a denial", async () => {
    const decisionId = await pending();
    const waiting = waitForAnswer(decisionId, { ledgerPath, pollMs: 20 });
    setTimeout(() => void deny(decisionId, { ledgerPath }), 60);
    expect((await waiting).status).toBe("denied");
  });

  it("returns at once for a decision already answered", async () => {
    const decisionId = await pending();
    await deny(decisionId, { ledgerPath });
    expect((await waitForAnswer(decisionId, { ledgerPath, timeoutMs: 1 })).status).toBe("denied");
  });

  it("is still pending when nobody answers in time, never approved", async () => {
    const decisionId = await pending();
    const answer = await waitForAnswer(decisionId, { ledgerPath, timeoutMs: 80, pollMs: 20 });
    expect(answer).toEqual({ status: "pending_approval" });
  });

  it("stops waiting when asked to", async () => {
    const decisionId = await pending();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const answer = await waitForAnswer(decisionId, { ledgerPath, signal: controller.signal, pollMs: 10 });
    expect(answer).toEqual({ status: "pending_approval" });
  });

  it("refuses a decision that does not exist or was not a question", async () => {
    await expect(waitForAnswer("dec_missing", { ledgerPath, timeoutMs: 1 })).rejects.toThrow(
      'Decision "dec_missing" not found.',
    );
    await writeFile(policyPath, "rules:\n  - resource: x\n    verdict: approved\n");
    const approved = await authorize(
      { actor: "a", action: "mcp_tool", resource: "x" },
      { policyPath, ledgerPath },
    );
    await expect(
      waitForAnswer(approved.decisionId, { ledgerPath, timeoutMs: 1 }),
    ).rejects.toThrow("is not waiting for a human (status: approved)");
  });
});
