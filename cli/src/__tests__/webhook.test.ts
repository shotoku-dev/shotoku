import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { createHmac } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approve, authorize } from "@shotoku/core";
import { createWebhookNotifier, webhookUrlProblem } from "../notify/webhook.js";

/**
 * Finding 8: Shotoku calls nobody when a request needs a human or a human
 * answers. `shotoku notify --webhook <url>` posts both, so an application
 * can act at once instead of rereading the ledger.
 */

interface Received {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

let server: Server;
let url: string;
let received: Received[];
let status: number;
let policyPath: string;
let ledgerPath: string;
let logs: string[];

beforeEach(async () => {
  received = [];
  status = 200;
  logs = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/shotoku`;

  const dir = await mkdtemp(join(tmpdir(), "shotoku-webhook-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(
    policyPath,
    [
      "currency: EUR",
      "tools:",
      "  - resource: bank__pay",
      "    amount: amount_eur",
      "    recipient: vendor_id",
      "    show: [invoice_id]",
      "rules:",
      "  - resource: bank__pay",
      "    verdict: pending_approval",
      "",
    ].join("\n"),
  );
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const notifier = (extra: { secret?: string; since?: Date } = {}) =>
  createWebhookNotifier({
    url,
    ledgerPath,
    policyPath,
    since: extra.since ?? new Date(0),
    log: (line) => logs.push(line),
    retryDelaysMs: [1, 1],
    ...(extra.secret !== undefined ? { secret: extra.secret } : {}),
  });

async function pendingPayment(): Promise<string> {
  const response = await authorize(
    {
      actor: "ap-agent",
      action: "mcp_tool",
      resource: "bank__pay",
      amount: 4200,
      currency: "EUR",
      recipient: "V-STEEL",
      context: { display: { invoice_id: "INV-7" }, secret_note: "not for the webhook" },
    },
    { policyPath, ledgerPath },
  );
  return response.decisionId;
}

describe("webhook notifications", () => {
  it("posts a new request, then its answer, once each", async () => {
    const decisionId = await pendingPayment();
    const notify = notifier();
    await notify.check();
    await approve(decisionId, { ledgerPath, via: "telegram:111" });
    await notify.check();
    await notify.check();

    expect(received.map((r) => r.headers["x-shotoku-event"])).toEqual(["pending", "answered"]);
    const [asked, answered] = received.map((r) => JSON.parse(r.body) as Record<string, unknown>);
    expect(asked).toMatchObject({
      event: "pending",
      decisionId,
      actor: "ap-agent",
      resource: "bank__pay",
      amount: 4200,
      currency: "EUR",
      recipient: "V-STEEL",
      shown: { invoice_id: "INV-7" },
    });
    expect(JSON.stringify(asked)).not.toContain("not for the webhook");
    expect(answered).toMatchObject({ event: "answered", decisionId, verdict: "approved", via: "telegram:111" });
    const retryBy = Date.parse(String(answered?.["retryBy"]));
    expect(retryBy - Date.parse(String(answered?.["answeredAt"]))).toBe(900_000);
  });

  it("signs the body when a secret is set", async () => {
    await pendingPayment();
    await notifier({ secret: "whsec-test" }).check();
    const [delivery] = received;
    const expected = `sha256=${createHmac("sha256", "whsec-test").update(delivery!.body).digest("hex")}`;
    expect(delivery!.headers["x-shotoku-signature"]).toBe(expected);
  });

  it("does not announce what was pending before it started", async () => {
    await pendingPayment();
    await notifier({ since: new Date(Date.now() + 60_000) }).check();
    expect(received).toEqual([]);
  });

  it("retries a failing address, then gives up and says so", async () => {
    status = 500;
    await pendingPayment();
    const notify = notifier();
    await notify.check();
    await notify.check();
    expect(received).toHaveLength(3);
    expect(logs.at(-1)).toMatch(/^Could not post pending dec_\w+ to .*: HTTP 500 after 3 attempts$/);
  });
});

describe("webhookUrlProblem", () => {
  it("accepts https, and http on this machine", () => {
    expect(webhookUrlProblem("https://hooks.example.com/shotoku")).toBeUndefined();
    expect(webhookUrlProblem("http://127.0.0.1:8080/x")).toBeUndefined();
    expect(webhookUrlProblem("http://localhost/x")).toBeUndefined();
  });

  it("refuses anything else", () => {
    expect(webhookUrlProblem("ftp://example.com")).toBe(
      "--webhook must be an https:// address (http:// only for localhost)",
    );
    expect(webhookUrlProblem("http://hooks.example.com/x")).toBe(
      "--webhook must be an https:// address (http:// only for localhost)",
    );
    expect(webhookUrlProblem("not a url")).toBe("--webhook is not a valid address: not a url");
  });
});
