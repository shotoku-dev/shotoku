import { describe, it, expect, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { authorize } from "../authorize.js";
import { readDecisions } from "../ledger.js";
import { evaluatePolicy } from "../policy.js";
import { validatePolicy } from "../validation.js";
import type { AuthorizeRequest, LedgerSnapshot } from "../types.js";

/**
 * Finding 5: with €5,000 per supplier in 24 hours, one supplier received
 * €7,600 from two agents, €1,900 at a time: the limit was counted per agent.
 * `scope: shared` counts it for every agent the rule names together.
 */

const here = dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);

const policyYaml = (scope: string) => `
currency: EUR
rules:
  - resource: demo-bank__pay_invoice
    actor: "ap-*"
    verdict: approved
    maxAmount: 2000
    maxDailyAmount: 5000
    dailyLimitPer: recipient${scope}
    overLimit:
      maxAmount: pending_approval
      maxDailyAmount: denied
  - resource: demo-bank__pay_invoice
    actor: support-agent
    verdict: approved
budgets:
  - actor: "*"
    maxDailyAmount: 100000
    scope: shared
`;

let dir: string;
let policyPath: string;
let ledgerPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "shotoku-shared-limit-"));
  policyPath = join(dir, "policy.yaml");
  ledgerPath = join(dir, "decisions.jsonl");
  await writeFile(policyPath, policyYaml("\n    scope: shared"));
});

const pay = (actor: string, recipient = "V-STEEL", amount = 1900): AuthorizeRequest => ({
  actor,
  action: "purchase",
  resource: "demo-bank__pay_invoice",
  amount,
  currency: "EUR",
  recipient,
});

async function approvedTo(recipient: string): Promise<number> {
  return (await readDecisions(ledgerPath))
    .filter((d) => d.response.status === "approved" && d.request.recipient === recipient)
    .reduce((sum, d) => sum + (d.request.amount ?? 0), 0);
}

describe("a per-supplier limit shared by agents", () => {
  it("refuses the payment that takes one supplier past the limit, whichever agent asks", async () => {
    const options = { policyPath, ledgerPath };
    expect((await authorize(pay("ap-agent"), options)).status).toBe("approved");
    expect((await authorize(pay("ap-agent"), options)).status).toBe("approved");
    const third = await authorize(pay("ap-agent-2"), options);

    expect(third.status).toBe("denied");
    expect(third.reasons.at(-1)?.text).toBe(
      'Daily total €5700 to V-STEEL, for all agents matching "ap-*", would exceed daily limit of €5000',
    );
    expect(await approvedTo("V-STEEL")).toBe(3800);
  });

  it("was counted per agent before, and still is without scope", async () => {
    await writeFile(policyPath, policyYaml(""));
    const options = { policyPath, ledgerPath };
    for (const actor of ["ap-agent", "ap-agent", "ap-agent-2", "ap-agent-2"]) {
      expect((await authorize(pay(actor), options)).status).toBe("approved");
    }
    expect(await approvedTo("V-STEEL")).toBe(7600);
  });

  it("keeps each supplier's limit apart", async () => {
    const options = { policyPath, ledgerPath };
    await authorize(pay("ap-agent", "V-STEEL", 2000), options);
    await authorize(pay("ap-agent-2", "V-STEEL", 2000), options);
    expect((await authorize(pay("ap-agent-2", "V-PAPER", 2000), options)).status).toBe("approved");
  });

  it("does not count agents the rule does not name", async () => {
    const options = { policyPath, ledgerPath };
    await authorize(pay("support-agent", "V-STEEL", 4000), options);
    expect((await authorize(pay("ap-agent", "V-STEEL", 1900), options)).status).toBe("approved");
  });

  it("holds when many payments race in one process", async () => {
    const options = { policyPath, ledgerPath };
    const actors = ["ap-agent", "ap-agent-2", "ap-agent-3", "ap-agent", "ap-agent-2", "ap-agent-3"];
    const statuses = await Promise.all(actors.map((actor) => authorize(pay(actor), options)));
    expect(statuses.filter((r) => r.status === "approved")).toHaveLength(2);
    expect(await approvedTo("V-STEEL")).toBe(3800);
  });

  it("holds when two agent processes pay at the same time", { timeout: 60_000 }, async () => {
    const payer = join(here, "fixtures", "shared-payer.ts");
    const env = { ...process.env, SHOTOKU_SNAPSHOT_SECRET: "" };
    const agents = ["ap-agent", "ap-agent-2"].map((actor) =>
      run(process.execPath, ["--import", "tsx", payer, policyPath, ledgerPath, actor, "4"], {
        env,
      }),
    );
    const statuses = (await Promise.all(agents)).flatMap(
      ({ stdout }) => JSON.parse(stdout) as string[],
    );

    expect(statuses).toHaveLength(8);
    expect(statuses.filter((status) => status === "approved")).toHaveLength(2);
    expect(await approvedTo("V-STEEL")).toBe(3800);
  });
});

describe("validation and missing totals", () => {
  const validate = (rule: string) => () =>
    validatePolicy(parse(`rules:\n  - resource: x\n    verdict: approved\n${rule}`));

  it("needs a daily limit to share", () => {
    expect(validate("    scope: shared\n")).toThrow(
      "rules[0].scope needs maxDailyAmount: it says who a daily limit is counted for",
    );
  });

  it("names the values it accepts", () => {
    expect(validate("    maxDailyAmount: 10\n    scope: everyone\n")).toThrow(
      "rules[0].scope must be per_actor or shared",
    );
  });

  it("holds the request for a human when the shared totals are missing", () => {
    // A snapshot built by embedding code that predates actorResourceTotals.
    const policy = validatePolicy(
      parse(policyYaml("\n    scope: shared").replace("    dailyLimitPer: recipient\n", "")),
    );
    const snapshot: LedgerSnapshot = {
      dailyTotals: {},
      actorTotals: {},
      windowStart: new Date(0).toISOString(),
    };
    const result = evaluatePolicy(pay("ap-agent"), policy, snapshot);
    expect(result.status).toBe("pending_approval");
    expect(result.reasons.at(-1)?.text).toBe(
      'Shared totals are unavailable; the €5000 daily limit for all agents matching "ap-*" cannot be checked',
    );
  });
});
