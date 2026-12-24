import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorize } from "../authorize.js";
import { approve, deny } from "../approve.js";
import { clockFromFile, currentTime, type Clock } from "../clock.js";
import { readApprovals, readDecisions } from "../ledger.js";
import type { AuthorizeRequest } from "../types.js";

/**
 * Finding 10: authorize() had no notion of the current time but the system's.
 * Testing a 24-hour limit took 24 hours, or replacing Date in every process.
 * The clock is now configuration: an option for embedding code, or
 * SHOTOKU_CLOCK_FILE for every Shotoku process. Never part of a request.
 */

let dir: string;
let policyPath: string;
let ledgerPath: string;
let at: number;
const clock: Clock = () => new Date(at);
const HOUR = 3_600_000;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-clock-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  at = Date.parse("2027-01-04T09:00:00.000Z");
  await writeFile(
    policyPath,
    [
      "currency: EUR",
      "rules:",
      "  - resource: bank__pay",
      "    verdict: approved",
      "    maxAmount: 5000",
      "    maxDailyAmount: 5000",
      "  - resource: bank__iban",
      "    verdict: pending_approval",
      "",
    ].join("\n"),
  );
});

afterEach(() => {
  delete process.env["SHOTOKU_CLOCK_FILE"];
});

const pay = (amount: number, context?: Record<string, unknown>): AuthorizeRequest => ({
  actor: "ap-agent",
  action: "purchase",
  resource: "bank__pay",
  amount,
  ...(context ? { context } : {}),
});
const iban: AuthorizeRequest = { actor: "ap-agent", action: "mcp_tool", resource: "bank__iban" };

describe("a configured clock", () => {
  it("stamps decisions and resets a daily limit 24 simulated hours later", async () => {
    const options = { policyPath, ledgerPath, clock };
    expect((await authorize(pay(5000), options)).status).toBe("approved");
    at += 23 * HOUR;
    expect((await authorize(pay(1), options)).status).toBe("denied");
    at += 1 * HOUR + 1000;
    expect((await authorize(pay(5000), options)).status).toBe("approved");

    const stamps = (await readDecisions(ledgerPath)).map((d) => d.timestamp);
    expect(stamps).toEqual([
      "2027-01-04T09:00:00.000Z",
      "2027-01-05T08:00:00.000Z",
      "2027-01-05T09:00:01.000Z",
    ]);
  });

  it("times approvals with it, so an unused yes expires after 15 simulated minutes", async () => {
    const options = { policyPath, ledgerPath, clock };
    const first = await authorize(iban, options);
    await approve(first.decisionId, { ledgerPath, clock });
    expect((await readApprovals(ledgerPath))[0]?.timestamp).toBe("2027-01-04T09:00:00.000Z");

    at += 16 * 60_000;
    expect((await authorize(iban, options)).status).toBe("pending_approval");
  });

  it("lets an approved retry through inside the lifetime", async () => {
    const options = { policyPath, ledgerPath, clock };
    const first = await authorize(iban, options);
    await approve(first.decisionId, { ledgerPath, clock });
    at += 10 * 60_000;
    expect((await authorize(iban, options)).status).toBe("approved");
  });

  it("times a denial's hold with it", async () => {
    const options = { policyPath, ledgerPath, clock };
    const first = await authorize(iban, options);
    await deny(first.decisionId, { ledgerPath, clock });
    at += 23 * HOUR;
    expect((await authorize(iban, options)).status).toBe("denied");
    at += 2 * HOUR;
    expect((await authorize(iban, options)).status).toBe("pending_approval");
  });

  it("cannot be set by the agent's request", async () => {
    const options = { policyPath, ledgerPath, clock };
    await authorize(pay(5000), options);
    const response = await authorize(
      pay(5000, { now: "2030-01-01T00:00:00Z", timestamp: "2030-01-01T00:00:00Z" }),
      options,
    );
    expect(response.status).toBe("denied");
    expect(response.timestamp).toBe("2027-01-04T09:00:00.000Z");
  });

  it("fails closed when it gives no valid time", async () => {
    const response = await authorize(pay(10), {
      policyPath,
      ledgerPath,
      clock: () => new Date(Number.NaN),
    });
    expect(response.status).toBe("denied");
    expect(response.reasons[0]?.text).toBe(
      "The configured clock gave no valid time; no decision can be made against daily limits",
    );
  });
});

describe("SHOTOKU_CLOCK_FILE", () => {
  it("is used by every call when set, at the speed it says", async () => {
    const file = join(dir, "clock.json");
    const realStart = Date.now();
    await writeFile(file, JSON.stringify({ r0: realStart, s0: Date.parse("2027-03-01T00:00:00Z"), x: 0 }));
    process.env["SHOTOKU_CLOCK_FILE"] = file;

    const response = await authorize(pay(10), { policyPath, ledgerPath });
    expect(response.timestamp).toBe("2027-03-01T00:00:00.000Z");
  });

  it("runs x times faster than real time and never goes back", async () => {
    const file = join(dir, "clock.json");
    let real = 1_000_000;
    await writeFile(file, JSON.stringify({ r0: real, s0: 5_000_000, x: 60 }));
    const simulated = clockFromFile(file, () => real);
    expect(simulated().getTime()).toBe(5_000_000);
    real += 1000;
    expect(simulated().getTime()).toBe(5_060_000);
    await writeFile(file, JSON.stringify({ r0: real, s0: 0, x: 1 }));
    real += 200; // past the 100 ms reread
    expect(simulated().getTime()).toBe(5_060_000);
  });

  it("refuses a file it cannot read", () => {
    expect(() => clockFromFile(join(dir, "missing.json"))).toThrow(
      /SHOTOKU_CLOCK_FILE .*missing\.json.* cannot be read/,
    );
  });

  it("is the system time otherwise", () => {
    const before = Date.now();
    const now = currentTime().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});
