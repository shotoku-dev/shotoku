#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { Command } from "commander";
import { render } from "ink";
import { createElement } from "react";
import {
  authorize,
  approve,
  createSignedSnapshot,
  deny,
  getApprovalForDecision,
  getDecisionById,
  isAgentAction,
  isAuthorizationStatus,
  readApprovals,
  getOpenGrants,
  readDecisions,
  parseSignedSnapshot,
  errorCode,
  toUserSafeMessage,
  validActions,
  validStatuses,
  verifyReceipt,
  verifySignedSnapshot,
  getApprovalRejections,
  getLedgerIntegrity,
  getPolicyChanges,
  waitForAnswer,
  configuredClockFile,
  currentTime,
  policyWarnings,
  readPolicyFile,
  formatMoney,
  type AuthorizationStatus,
} from "@shotoku/core";
import { App } from "./tui/App.js";
import {
  formatApproval,
  formatDecision,
  formatError,
  formatHistoryTable,
  formatAnchorNotice,
  formatPolicyWarnings,
  formatResponse,
  formatStatus,
  type HistoryOptions,
  formatWhere,
} from "./format.js";
import { runInit } from "./init.js";
import { DEMO_SCENARIO_NAMES, isDemoScenario, runDemo } from "./demo.js";
import { explainRuntimePaths, resolveRuntimePaths } from "./config.js";
import { createTelegramClient } from "./telegram/api.js";
import { telegramConfigFromEnv } from "./telegram/config.js";
import { runTelegram } from "./telegram/run.js";
import { createWebhookNotifier, webhookUrlProblem } from "./notify/webhook.js";
import { checkPolicy, tryPolicy } from "./policy-check.js";
import { startDashboard } from "./ui/server.js";
import { dashboardIdentity, localVia } from "./via.js";

const VALID_ACTIONS = validActions();
const VALID_STATUSES = validStatuses();

const program = new Command();

function snapshotSecret(): string {
  const secret = process.env["SHOTOKU_SNAPSHOT_SECRET"];
  if (!secret?.trim()) {
    throw new Error("Set SHOTOKU_SNAPSHOT_SECRET before using snapshots.");
  }
  return secret;
}

function parseAmountOption(value: string): number {
  const trimmed = value.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid amount "${value}". Must be a non-negative number.`);
  }

  const amount = Number(trimmed);
  if (!Number.isFinite(amount)) {
    throw new Error(`Invalid amount "${value}". Must be a finite number.`);
  }

  return amount;
}

program
  .name("shotoku")
  .description("Spend controls for AI agents — local-first, deterministic, no custody")
  .version("0.0.0");

program
  .command("authorize")
  .description("Evaluate whether an agent action is authorized")
  .requiredOption("--actor <id>", "Agent identifier")
  .requiredOption("--action <action>", `Action to evaluate (${VALID_ACTIONS.join(", ")})`)
  .requiredOption("--resource <resource>", "Target resource (e.g. openai.com)")
  .option("--amount <number>", "Monetary amount when applicable")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (opts: { actor: string; action: string; resource: string; amount?: string; policy?: string; ledger?: string }) => {
    if (!isAgentAction(opts.action)) {
      console.error(formatError(`Invalid action "${opts.action}". Valid actions: ${VALID_ACTIONS.join(", ")}`));
      process.exit(1);
    }

    let amount: number | undefined;
    if (opts.amount !== undefined) {
      try {
        amount = parseAmountOption(opts.amount);
      } catch (error) {
        console.error(formatError(toUserSafeMessage(error)));
        process.exit(1);
      }
    }

    const paths = await resolveRuntimePaths(opts);
    const receiptSecret = process.env["SHOTOKU_RECEIPT_SECRET"];
    const response = await authorize(
      {
        actor: opts.actor,
        action: opts.action,
        resource: opts.resource,
        ...(amount !== undefined ? { amount } : {}),
      },
      {
        ...paths,
        ...(receiptSecret?.trim() ? { receiptSecret } : {}),
      },
    );

    console.log(formatResponse(response));
    process.exit(response.approved ? 0 : 1);
  });

const VALID_SINCE = ["24h", "7d", "30d"] as const;
type SinceValue = (typeof VALID_SINCE)[number];

function isSinceValue(value: string): value is SinceValue {
  return (VALID_SINCE as readonly string[]).includes(value);
}

function parseSince(value: string): Date {
  const now = new Date();
  if (value === "24h") return new Date(now.getTime() - 24 * 60 * 60 * 1000);
  if (value === "7d") return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  if (value === "30d") return new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  throw new Error(`Invalid --since value "${value}". Valid values: ${VALID_SINCE.join(", ")}`);
}

program
  .command("history")
  .description("List past authorization decisions")
  .option("--actor <id>", "Filter by actor")
  .option("--since <window>", `Filter by time window (${VALID_SINCE.join(", ")})`)
  .option("--status <status>", `Filter by status (${VALID_STATUSES.join(", ")})`)
  .option("--ledger <path>", "Path to ledger file")
  .action(async (opts: { actor?: string; since?: string; status?: string; ledger?: string }) => {
    let status: AuthorizationStatus | undefined;
    if (opts.status) {
      if (!isAuthorizationStatus(opts.status)) {
        console.error(formatError(`Invalid status "${opts.status}". Valid values: ${VALID_STATUSES.join(", ")}`));
        process.exit(1);
      }
      status = opts.status;
    }

    let since: Date | undefined;
    if (opts.since) {
      if (!isSinceValue(opts.since)) {
        console.error(formatError(`Invalid --since value "${opts.since}". Valid values: ${VALID_SINCE.join(", ")}`));
        process.exit(1);
      }
      since = parseSince(opts.since);
    }

    const { ledgerPath } = await resolveRuntimePaths(opts);
    const readOpts = {
      ...(opts.actor !== undefined && { actor: opts.actor }),
      ...(status !== undefined && { status }),
      ...(since !== undefined && { since }),
    };
    const entries = await readDecisions(ledgerPath, readOpts);
    const approvals = await readApprovals(ledgerPath);
    // Policy changes are shown only on an unfiltered history: between filtered
    // rows they would sit next to decisions they did not separate.
    const unfiltered = Object.keys(readOpts).length === 0;

    const historyOpts: HistoryOptions = {
      approvals,
      ...(unfiltered
        ? {
            policyChanges: await getPolicyChanges(ledgerPath),
            rejections: await getApprovalRejections(ledgerPath),
          }
        : {}),
      ...(opts.actor !== undefined && { actor: opts.actor }),
      ...(opts.since !== undefined && { since: opts.since }),
      ...(opts.status !== undefined && { status: opts.status }),
    };
    console.log(formatHistoryTable(entries, historyOpts));
    const notice = formatAnchorNotice(await getLedgerIntegrity(ledgerPath));
    if (notice !== undefined) console.log(`\n${notice}`);
  });

program
  .command("status")
  .description("Show pending approvals and last decision")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (opts: { policy?: string; ledger?: string }) => {
    const { ledgerPath, policyPath } = await resolveRuntimePaths(opts);
    const entries = await readDecisions(ledgerPath);
    const approvals = await readApprovals(ledgerPath);
    const openGrants = await getOpenGrants(ledgerPath);
    console.log(formatStatus(entries, approvals, openGrants));
    const loaded = await readPolicyFile(policyPath);
    const warnings = formatPolicyWarnings(loaded.policy ? policyWarnings(loaded.policy) : []);
    if (warnings) console.log(`\n${warnings}`);
  });

program
  .command("where")
  .description("Show which policy and ledger this directory resolves to, and why")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .option("--config <path>", "Path to shotoku.config.json")
  .action(async (opts: { policy?: string; ledger?: string; config?: string }) => {
    const paths = await explainRuntimePaths(opts);
    console.log(await formatWhere(paths, process.cwd()));
    const clockFile = configuredClockFile();
    if (clockFile) {
      console.log(`\n⚠ Simulated time from ${clockFile} (SHOTOKU_CLOCK_FILE): it is ${currentTime().toISOString()} for Shotoku.`);
    }
  });

program
  .command("decision <id>")
  .description("Show full detail for a decision")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (id: string, opts: { ledger?: string }) => {
    const { ledgerPath } = await resolveRuntimePaths(opts);
    const entry = await getDecisionById(ledgerPath, id);
    if (!entry) {
      console.error(formatError(`Decision "${id}" not found.`));
      process.exit(1);
    }
    const approval = await getApprovalForDecision(ledgerPath, id);
    console.log(formatDecision(entry, approval));
  });

program
  .command("approve <id>")
  .description("Approve a pending decision")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (id: string, opts: { policy?: string; ledger?: string }) => {
    try {
      const { ledgerPath, policyPath } = await resolveRuntimePaths(opts);
      const entry = await approve(id, { ledgerPath, policyPath, via: localVia("cli") });
      console.log(formatApproval(entry));
    } catch (err) {
      console.error(formatError(toUserSafeMessage(err)));
      process.exit(1);
    }
  });

program
  .command("deny <id>")
  .description("Deny a pending decision")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (id: string, opts: { policy?: string; ledger?: string }) => {
    try {
      const { ledgerPath, policyPath } = await resolveRuntimePaths(opts);
      const entry = await deny(id, { ledgerPath, policyPath, via: localVia("cli") });
      console.log(formatApproval(entry));
    } catch (err) {
      console.error(formatError(toUserSafeMessage(err)));
      process.exit(1);
    }
  });

const snapshot = program
  .command("snapshot")
  .description("Create and verify signed policy/ledger snapshots");

snapshot
  .command("create")
  .description("Write a signed snapshot of the current policy and ledger")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .option("--out <path>", "Snapshot output file", "shotoku.snapshot.json")
  .option("--key-id <id>", "Optional label for the signing secret")
  .action(async (opts: { policy?: string; ledger?: string; out: string; keyId?: string }) => {
    const paths = await resolveRuntimePaths(opts);
    const signed = await createSignedSnapshot({
      ...paths,
      secret: snapshotSecret(),
      ...(opts.keyId !== undefined ? { keyId: opts.keyId } : {}),
    });
    const outPath = resolve(process.cwd(), opts.out);

    await writeFile(outPath, `${JSON.stringify(signed, null, 2)}\n`, "utf8");
    console.log(`✓ Snapshot written: ${outPath}`);
    console.log(`  Ledger head: ${signed.ledger.headHash}`);
  });

snapshot
  .command("verify")
  .description("Verify a signed snapshot against policy and ledger files")
  .requiredOption("--snapshot <path>", "Snapshot file to verify")
  .option("--policy <path>", "Override policy path")
  .option("--ledger <path>", "Override ledger path")
  .action(async (opts: { snapshot: string; policy?: string; ledger?: string }) => {
    const raw = await readFile(resolve(process.cwd(), opts.snapshot), "utf8");
    const parsed = parseSignedSnapshot(JSON.parse(raw) as unknown);
    const paths =
      opts.policy !== undefined || opts.ledger !== undefined
        ? await resolveRuntimePaths(opts)
        : {};
    const result = await verifySignedSnapshot(parsed, {
      secret: snapshotSecret(),
      ...paths,
    });

    if (result.verified) {
      console.log("✓ Snapshot verified.");
      return;
    }

    console.error(formatError(result.reasons.join(" ")));
    process.exit(1);
  });

program
  .command("demo")
  .description("Run a simulated agent spending scenario — nothing real happens")
  .option(
    "--scenario <name>",
    `Scenario to run (${DEMO_SCENARIO_NAMES.join(", ")})`,
    "payments",
  )
  .action(async (opts: { scenario: string }) => {
    if (!isDemoScenario(opts.scenario)) {
      console.error(
        formatError(
          `Invalid scenario "${opts.scenario}". Valid scenarios: ${DEMO_SCENARIO_NAMES.join(", ")}`,
        ),
      );
      process.exit(1);
    }
    await runDemo({ scenario: opts.scenario });
  });

const receipt = program
  .command("receipt")
  .description("Verify signed decision receipts");

receipt
  .command("verify <token>")
  .description("Verify a receipt issued on an approved decision")
  .action((token: string) => {
    const secret = process.env["SHOTOKU_RECEIPT_SECRET"];
    if (!secret?.trim()) {
      console.error(formatError("Set SHOTOKU_RECEIPT_SECRET before verifying receipts."));
      process.exit(1);
    }

    const result = verifyReceipt(token, { secret });
    if (!result.valid || !result.payload) {
      console.error(formatError(result.reasons.join(" ")));
      process.exit(1);
    }

    const { payload } = result;
    console.log(`✓ Receipt valid  ${payload.decisionId}`);
    console.log(`  Actor:    ${payload.actor}`);
    console.log(`  Action:   ${payload.action}`);
    console.log(`  Resource: ${payload.resource}`);
    if (payload.amount !== undefined) {
      console.log(`  Amount:   ${formatMoney(payload.amount, payload.currency)}`);
    }
    console.log(`  Expires:  ${new Date(payload.exp * 1000).toISOString()}`);
  });

program
  .command("init")
  .description("Initialize Shotoku in the current directory")
  .option("--dir <path>", "Target directory", ".")
  .action(async (opts: { dir: string }) => {
    const { created, skipped, defaultVerdict } = await runInit(opts.dir);

    for (const f of created) console.log(`  ✓ Created  ${f}`);
    for (const f of skipped) console.log(`  · Skipped  ${f} (already exists)`);

    console.log("");
    console.log(`  Default verdict: ${defaultVerdict}`);
    if (defaultVerdict === "pending_approval") {
      console.log("  → Any action that matches no rule is held for human approval, never auto-allowed.");
    } else if (defaultVerdict === "denied") {
      console.log("  → Any action that matches no rule is blocked outright.");
    } else {
      console.log("  → ⚠ Any action that matches no rule is auto-approved without review.");
    }
    console.log("  → Change this with `defaultVerdict` in policy.yaml.");

    console.log("");
    console.log("Ready. Try:");
    console.log("  shotoku authorize --actor my-agent --action purchase --resource openai.com --amount 5");
    console.log("Or watch a simulated run first:");
    console.log("  shotoku demo");
  });

program
  .command("tui")
  .description("Launch the interactive TUI")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (opts: { policy?: string; ledger?: string }) => {
    const { ledgerPath, policyPath } = await resolveRuntimePaths(opts);
    process.stdout.write('\x1B[?1049h\x1B[H'); // enter alternate screen
    const { waitUntilExit } = render(createElement(App, { ledgerPath, policyPath }));
    try {
      await waitUntilExit();
    } finally {
      process.stdout.write('\x1B[?1049l'); // exit alternate screen
    }
  });

program
  .command("ui")
  .description("Open the local dashboard: pending approvals, budgets, history")
  .option("--port <number>", "Port on 127.0.0.1", "4402")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .option(
    "--as <identity>",
    "Who answers from this dashboard; recorded as dashboard:<identity> and checked against approvers (default: SHOTOKU_UI_IDENTITY, else <user>@<host>)",
  )
  .action(async (opts: { port: string; policy?: string; ledger?: string; as?: string }) => {
    const port = Number(opts.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`--port must be a port number, not "${opts.port}".`);
    }
    const { policyPath, ledgerPath } = await resolveRuntimePaths(opts);
    const token = randomBytes(32).toString("hex");
    const identity = dashboardIdentity(opts.as ?? process.env["SHOTOKU_UI_IDENTITY"]);
    const dashboard = await startDashboard({ ledgerPath, policyPath, port, token, identity }).catch(
      (error: unknown) => {
        if (errorCode(error) === "EADDRINUSE") {
          throw new Error(`Port ${port} is in use. Pick another with --port, or stop the other shotoku ui.`);
        }
        throw error;
      },
    );
    console.log(`Shotoku dashboard: ${dashboard.url}#token=${token}`);
    console.log(`  Ledger  ${ledgerPath}`);
    console.log(`  Policy  ${policyPath}`);
    console.log(`  Answers recorded as  ${identity}`);
    const loaded = await readPolicyFile(policyPath);
    const warnings = formatPolicyWarnings(loaded.policy ? policyWarnings(loaded.policy) : []);
    if (warnings) console.log(warnings);
    console.log("Open the link above; the token in it is this session's only key. Ctrl+C to stop.");
    process.on("SIGINT", () => {
      void dashboard.close().then(() => {
        console.log("\nStopped.");
        process.exit(0);
      });
    });
  });

program
  .command("telegram")
  .description("Send pending approvals to your phone; approve or deny with a tap")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (opts: { policy?: string; ledger?: string }) => {
    const config = telegramConfigFromEnv(process.env);
    const { ledgerPath, policyPath } = await resolveRuntimePaths(opts);
    process.on("SIGINT", () => {
      console.log("\nStopped.");
      process.exit(0);
    });
    await runTelegram({
      config,
      client: createTelegramClient(config.token),
      ledgerPath,
      policyPath,
      log: (line) => console.log(line),
    });
  });

const policyCommand = program
  .command("policy")
  .description("Check a policy file, or try a request against it, without recording anything");

policyCommand
  .command("check")
  .description("Validate the policy and list what it leaves open")
  .option("--policy <path>", "Path to policy file")
  .action(async (opts: { policy?: string }) => {
    const { policyPath } = await resolveRuntimePaths(opts);
    const result = await checkPolicy(policyPath);
    console.log(result.text);
    process.exitCode = result.ok ? 0 : 1;
  });

policyCommand
  .command("try")
  .description("Show what the policy decides for a request; the ledger is not touched")
  .requiredOption("--actor <id>", "Agent identifier")
  .requiredOption("--resource <resource>", "Tool or vendor, e.g. demo-bank__pay_invoice")
  .option("--action <action>", `Action (${VALID_ACTIONS.join(", ")})`, "mcp_tool")
  .option("--amount <number>", "Amount, in the policy's currency unless --currency says otherwise")
  .option("--currency <code>", "ISO currency of the amount")
  .option("--recipient <id>", "Counterparty: a vendor, customer or address")
  .option("--args <json>", "Tool arguments as JSON, read through the policy's tools mapping")
  .option("--times <n>", "Make the request n times in a row; approved ones count toward the next", "1")
  .option("--from-ledger", "Start from a copy of the ledger's records instead of an empty ledger")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file (read only, with --from-ledger)")
  .action(
    async (opts: {
      actor: string;
      resource: string;
      action: string;
      amount?: string;
      currency?: string;
      recipient?: string;
      args?: string;
      times: string;
      fromLedger?: boolean;
      policy?: string;
      ledger?: string;
    }) => {
      if (!isAgentAction(opts.action)) {
        throw new Error(`Invalid action "${opts.action}". Valid actions: ${VALID_ACTIONS.join(", ")}`);
      }
      const times = Number(opts.times);
      if (!Number.isInteger(times) || times < 1 || times > 100) {
        throw new Error(`Invalid --times "${opts.times}". Give a whole number from 1 to 100.`);
      }
      let args: Record<string, unknown> | undefined;
      if (opts.args !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(opts.args);
        } catch {
          throw new Error(`--args is not valid JSON: ${opts.args}`);
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error('--args must be a JSON object, e.g. --args \'{"amount_eur": 1900}\'');
        }
        args = parsed as Record<string, unknown>;
      }
      const amount = opts.amount !== undefined ? parseAmountOption(opts.amount) : undefined;
      const { policyPath, ledgerPath } = await resolveRuntimePaths(opts);
      const result = await tryPolicy({
        policyPath,
        ledgerPath,
        request: {
          actor: opts.actor,
          action: opts.action,
          resource: opts.resource,
          ...(opts.action === "mcp_tool" ? { rail: "mcp" as const } : {}),
          ...(amount !== undefined ? { amount } : {}),
          ...(opts.currency !== undefined ? { currency: opts.currency } : {}),
          ...(opts.recipient !== undefined ? { recipient: opts.recipient } : {}),
        },
        ...(args !== undefined ? { arguments: args } : {}),
        times,
        fromLedger: opts.fromLedger === true,
      });
      console.log(result.text);
    },
  );

program
  .command("notify")
  .description("Post each new request for a human, and each answer, to a web address")
  .requiredOption("--webhook <url>", "https:// address to post to (http:// only for localhost)")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (opts: { webhook: string; policy?: string; ledger?: string }) => {
    const problem = webhookUrlProblem(opts.webhook);
    if (problem) throw new Error(problem);
    const { ledgerPath, policyPath } = await resolveRuntimePaths(opts);
    const secret = process.env["SHOTOKU_WEBHOOK_SECRET"];
    const notifier = createWebhookNotifier({
      url: opts.webhook,
      ledgerPath,
      policyPath,
      since: currentTime(),
      log: (line) => console.log(line),
      ...(secret ? { secret } : {}),
    });
    process.on("SIGINT", () => {
      console.log("\nStopped.");
      process.exit(0);
    });
    console.log(`Watching ${ledgerPath}`);
    console.log(
      `New requests for a human and their answers are posted to ${opts.webhook}${secret ? ", signed" : ""}. Ctrl+C to stop.`,
    );
    for (;;) {
      await notifier.check().catch((error: unknown) => {
        console.log(`Could not read the ledger: ${toUserSafeMessage(error)}`);
      });
      await new Promise((resolveTick) => setTimeout(resolveTick, 1000));
    }
  });

program
  .command("wait <decisionId>")
  .description("Wait until a human approves or denies a pending decision")
  .option("--timeout <minutes>", "How long to wait", "15")
  .option("--policy <path>", "Path to policy file")
  .option("--ledger <path>", "Path to ledger file")
  .action(async (decisionId: string, opts: { timeout: string; policy?: string; ledger?: string }) => {
    const minutes = Number(opts.timeout);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      throw new Error(`Invalid --timeout "${opts.timeout}". Give a number of minutes, e.g. --timeout 5`);
    }
    const { ledgerPath, policyPath } = await resolveRuntimePaths(opts);
    const answer = await waitForAnswer(decisionId, {
      ledgerPath,
      policyPath,
      timeoutMs: minutes * 60_000,
    });
    if (answer.status === "approved") {
      console.log(`✓ Approved as ${answer.approval.approvalId}${answer.approval.via ? ` by ${answer.approval.via}` : ""}.`);
      console.log(`  → Make the same call again before ${formatClock(answer.retryBy)}; after that it is a new question.`);
      return;
    }
    if (answer.status === "denied") {
      console.log(`✗ Denied as ${answer.approval.approvalId}${answer.approval.via ? ` by ${answer.approval.via}` : ""}.`);
      process.exitCode = 1;
      return;
    }
    console.log(`◷ Still pending after ${minutes} min.`);
    console.log(`  → Run: shotoku wait ${decisionId}`);
    process.exitCode = 2;
  });

function formatClock(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour12: false });
}

program.parseAsync().catch((err: unknown) => {
  const message = toUserSafeMessage(err);
  console.error(formatError(message));
  process.exit(1);
});
