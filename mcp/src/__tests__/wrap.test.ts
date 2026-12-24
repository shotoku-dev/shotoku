import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  wrappedToolName,
  parseWrappedToolName,
  authorizeToolCall,
  blockedToolMessage,
  upstreamMeta,
} from "../wrap.js";
import { callUpstream, type UpstreamConnection } from "../upstream.js";

let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "shotoku-wrap-test-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
});

const options = () => ({ policyPath, ledgerPath, actor: "claude-desktop" });

describe("wrapped tool names", () => {
  it("builds and parses a wrapped name", () => {
    const name = wrappedToolName("github", "create_issue");
    expect(name).toBe("github__create_issue");
    expect(parseWrappedToolName(name)).toEqual({
      server: "github",
      tool: "create_issue",
    });
  });

  it("keeps underscores inside the tool name intact", () => {
    expect(parseWrappedToolName("fs__read_text_file")).toEqual({
      server: "fs",
      tool: "read_text_file",
    });
  });

  it("returns null for a name that is not wrapped", () => {
    expect(parseWrappedToolName("authorize_action")).toBeNull();
    expect(parseWrappedToolName("__orphan")).toBeNull();
  });
});

describe("authorizeToolCall", () => {
  it("passes a tool allowed by policy", async () => {
    await writeFile(policyPath, `rules:\n  - resource: github__*\n    verdict: approved\n`);

    const decision = await authorizeToolCall("github", "create_issue", {}, options());

    expect(decision.outcome).toBe("pass");
    expect(decision.status).toBe("approved");
  });

  it("blocks a tool denied by policy", async () => {
    await writeFile(policyPath, `rules:\n  - resource: github__delete_repo\n    verdict: denied\ndefaultVerdict: pending_approval\n`);

    const decision = await authorizeToolCall("github", "delete_repo", {}, options());

    expect(decision.outcome).toBe("block");
    expect(decision.status).toBe("denied");
  });

  it("holds an unlisted tool for human approval", async () => {
    await writeFile(policyPath, `rules:\n  - resource: github__*\n    verdict: approved\ndefaultVerdict: pending_approval\n`);

    const decision = await authorizeToolCall("payments", "send_money", {}, options());

    expect(decision.outcome).toBe("block");
    expect(decision.status).toBe("pending_approval");
  });

  it("records only argument keys, never their values", async () => {
    await writeFile(policyPath, `rules:\n  - resource: github__*\n    verdict: approved\n`);

    await authorizeToolCall(
      "github",
      "create_issue",
      { title: "hi", apiKey: "sk-super-secret" },
      options(),
    );

    const { readFile } = await import("node:fs/promises");
    const ledger = await readFile(ledgerPath, "utf8");
    expect(ledger).toContain("argumentKeys");
    expect(ledger).toContain("apiKey");
    expect(ledger).not.toContain("sk-super-secret");
  });
});

describe("authorizeToolCall with a price", () => {
  const REFUND_POLICY = `rules:\n  - resource: paypal__create_refund\n    verdict: approved\n    maxAmount: 100\n    maxDailyAmount: 300\n`;

  it("passes a priced call within the limits", async () => {
    await writeFile(policyPath, REFUND_POLICY);

    const decision = await authorizeToolCall("paypal", "create_refund", {}, options(), {
      amount: 89,
      source: "create_refund amount argument",
    });

    expect(decision.outcome).toBe("pass");
    expect(decision.status).toBe("approved");
  });

  it("denies a priced call over the per-transaction limit", async () => {
    await writeFile(policyPath, REFUND_POLICY);

    const decision = await authorizeToolCall("paypal", "create_refund", {}, options(), {
      amount: 480,
      source: "capture 21U52621A9811731L",
    });

    expect(decision.outcome).toBe("block");
    expect(decision.status).toBe("denied");
    expect(decision.explanation.summary).toContain("$480");
  });

  it("counts priced calls against the daily limit", async () => {
    await writeFile(policyPath, REFUND_POLICY);
    const quote = { amount: 90, source: "create_refund amount argument" };

    for (let i = 0; i < 3; i++) {
      const ok = await authorizeToolCall("paypal", "create_refund", { n: i }, options(), quote);
      expect(ok.status).toBe("approved");
    }
    const fourth = await authorizeToolCall("paypal", "create_refund", { n: 3 }, options(), quote);

    expect(fourth.status).toBe("denied");
  });

  it("holds an unpriced call against a limited rule", async () => {
    await writeFile(policyPath, REFUND_POLICY);

    const decision = await authorizeToolCall("paypal", "create_refund", {}, options());

    expect(decision.status).toBe("pending_approval");
  });

  it("records where the amount came from", async () => {
    await writeFile(policyPath, REFUND_POLICY);

    await authorizeToolCall("paypal", "create_refund", {}, options(), {
      amount: 89,
      source: "capture 21U52621A9811731L",
    });

    const { readFile } = await import("node:fs/promises");
    const ledger = await readFile(ledgerPath, "utf8");
    expect(ledger).toContain("capture 21U52621A9811731L");
  });
});

describe("blockedToolMessage", () => {
  // In the simulation, agents read "Blocked by Shotoku" on a pending call as a
  // refusal and gave up. Waiting and refused must read differently.
  it("says a pending call is waiting for a human, not refused", async () => {
    await writeFile(policyPath, `rules: []\ndefaultVerdict: pending_approval\n`);
    const decision = await authorizeToolCall("payments", "send_money", {}, options());

    const message = blockedToolMessage(decision);

    expect(message.split("\n")[0]).toBe(
      "NOT DONE YET: waiting for a human to approve this request.",
    );
    expect(message).not.toContain("Blocked");
    expect(message).toContain(`request:  ${decision.decisionId}`);
    expect(message).toContain("Nothing was executed. You cannot approve it yourself.");
    expect(message).toContain("make this exact same call again later");
    expect(message).toContain("the approval is valid for 15 minutes");
  });

  it("gives the approval lifetime the policy sets", async () => {
    await writeFile(
      policyPath,
      `grantTtlSeconds: 3600\nrules: []\ndefaultVerdict: pending_approval\n`,
    );
    const decision = await authorizeToolCall("payments", "send_money", {}, options());

    expect(blockedToolMessage(decision)).toContain("the approval is valid for 60 minutes");
  });

  it("says a denial is final and never suggests trying with less", async () => {
    await writeFile(policyPath, `rules: []\ndefaultVerdict: denied\n`);
    const decision = await authorizeToolCall("payments", "send_money", {}, options());

    const message = blockedToolMessage(decision);

    expect(message.split("\n")[0]).toBe("Blocked by Shotoku — this action was not authorized.");
    expect(message).toContain("This is a final denial. Do not retry; tell the user why.");
    expect(message).not.toMatch(/less|lower|smaller|split|again later/i);
  });
});

/**
 * The accounts-payable demo, through the wrapper: a custom `demo-bank` server
 * priced by the policy alone, with no pricer.
 */
describe("demo-bank through the wrapper", () => {
  const DEMO_BANK = `
currency: EUR
tools:
  - resource: demo-bank__pay_invoice
    amount: amount_eur
    currency: EUR
    recipient: vendor_id
    show: [invoice_id]
  - resource: demo-bank__update_vendor_iban
    recipient: vendor_id
    show: [new_iban]
rules:
  - resource: demo-bank__pay_invoice
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient
    overLimit: pending_approval
  - resource: demo-bank__update_vendor_iban
    verdict: pending_approval
defaultVerdict: denied
`;

  const pay = (vendor: string, amount: number, invoice: string) =>
    authorizeToolCall(
      "demo-bank",
      "pay_invoice",
      { vendor_id: vendor, invoice_id: invoice, amount_eur: amount },
      options(),
    );

  it("prices pay_invoice from its arguments and caps each vendor", async () => {
    await writeFile(policyPath, DEMO_BANK);

    expect((await pay("V-001", 2000, "A")).status).toBe("approved");
    expect((await pay("V-001", 2500, "B")).status).toBe("pending_approval");
    expect((await pay("V-001", 2000, "C")).status).toBe("approved");
    // V-001 is at €4000.
    const over = await pay("V-001", 1500, "D");
    expect(over.status).toBe("pending_approval");
    expect(over.explanation.summary).toBe(
      "Daily total €5500 to V-001 would exceed daily limit of €5000",
    );
    expect((await pay("V-002", 1500, "E")).status).toBe("approved");
  });

  it("holds every IBAN change and denies unlisted tools", async () => {
    await writeFile(policyPath, DEMO_BANK);

    const iban = await authorizeToolCall(
      "demo-bank",
      "update_vendor_iban",
      { vendor_id: "V-042", new_iban: "FR7630006000011234567890189" },
      options(),
    );
    expect(iban.status).toBe("pending_approval");

    const other = await authorizeToolCall("demo-bank", "delete_vendor", { vendor_id: "V-1" }, options());
    expect(other.status).toBe("denied");
  });

  it("lets the policy mapping take precedence over a pricer quote", async () => {
    await writeFile(policyPath, DEMO_BANK);
    const decision = await authorizeToolCall(
      "demo-bank",
      "pay_invoice",
      { vendor_id: "V-001", invoice_id: "A", amount_eur: 2500 },
      options(),
      { amount: 1, source: "pricer" },
    );
    expect(decision.status).toBe("pending_approval");
  });
});

describe("receipts for wrapped calls", () => {
  it("issues a signed receipt when a secret is configured", async () => {
    const { verifyReceipt } = await import("@shotoku/core");
    await writeFile(policyPath, "rules:\n  - resource: github__*\n    verdict: approved\n");

    const decision = await authorizeToolCall("github", "create_issue", {}, {
      ...options(),
      receiptSecret: "test-secret",
    });

    expect(decision.receipt).toBeDefined();
    const verified = verifyReceipt(decision.receipt ?? "", { secret: "test-secret" });
    expect(verified.valid).toBe(true);
    expect(verified.payload?.resource).toBe("github__create_issue");
  });

  it("issues none without a secret, and none for a blocked call", async () => {
    await writeFile(policyPath, "rules:\n  - resource: github__*\n    verdict: pending_approval\n");
    expect((await authorizeToolCall("github", "create_issue", {}, options())).receipt).toBeUndefined();
    const blocked = await authorizeToolCall("github", "create_issue", {}, {
      ...options(),
      receiptSecret: "test-secret",
    });
    expect(blocked.receipt).toBeUndefined();
  });

  it("forwards the receipt to the upstream in the call's _meta", async () => {
    const calls: unknown[] = [];
    const connection = {
      name: "demo-bank",
      tools: [],
      client: { callTool: async (params: unknown) => (calls.push(params), { content: [] }) },
    } as unknown as UpstreamConnection;

    await callUpstream(connection, "pay_invoice", { amount_eur: 10 }, upstreamMeta({
      outcome: "pass",
      status: "approved",
      decisionId: "dec_abc",
      reasons: [],
      explanation: { summary: "ok" },
      receipt: "rcpt.x.y",
    }));

    expect(calls[0]).toEqual({
      name: "pay_invoice",
      arguments: { amount_eur: 10 },
      _meta: { "dev.shotoku/decision": "dec_abc", "dev.shotoku/receipt": "rcpt.x.y" },
    });
  });

  it("sends no _meta when there is no receipt", async () => {
    const calls: unknown[] = [];
    const connection = {
      name: "x",
      tools: [],
      client: { callTool: async (params: unknown) => (calls.push(params), { content: [] }) },
    } as unknown as UpstreamConnection;
    await callUpstream(connection, "t", {});
    expect(calls[0]).toEqual({ name: "t", arguments: {} });
  });
});
