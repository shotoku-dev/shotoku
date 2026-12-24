import type {
  ApprovalEntry,
  ApprovalRejectedEntry,
  AuthorizeResponse,
  AuthorizationStatus,
  LedgerIntegrityReport,
  LedgerEntry,
  PolicyChangeEntry,
  PolicyWarning,
} from "@shotoku/core";
import { stat } from "node:fs/promises";
import {
  DEFAULT_GRANT_TTL_SECONDS,
  describePathSource,
  isGrantExpired,
  type OpenGrant,
  type ShotokuPaths,
} from "@shotoku/core";
import { amountText, detailLines } from "./details.js";

const APPROVED = "✓ APPROVED";
const DENIED = "✗ DENIED";
const PENDING = "◷ PENDING APPROVAL";

const STATUS_ICON: Record<AuthorizationStatus, string> = {
  approved: "✓",
  denied: "✗",
  pending_approval: "◷",
};

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour12: false });
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { hour12: false });
}

function formatAge(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

export interface HistoryOptions {
  readonly approvals?: ApprovalEntry[];
  /** Shown between the decisions they separate. */
  readonly policyChanges?: readonly PolicyChangeEntry[];
  /** Answers refused because their identity was not an approver. */
  readonly rejections?: readonly ApprovalRejectedEntry[];
  readonly actor?: string;
  readonly since?: string;
  readonly status?: string;
}

export function formatHistoryTable(entries: LedgerEntry[], options: HistoryOptions = {}): string {
  if (entries.length === 0) {
    const filters: string[] = [];
    if (options.actor) filters.push(`actor "${options.actor}"`);
    if (options.status) filters.push(`status "${options.status}"`);
    if (options.since) filters.push(`last ${options.since}`);
    return filters.length > 0
      ? `No decisions found for ${filters.join(", ")}.`
      : "No decisions found.";
  }

  const approvalMap = new Map(
    (options.approvals ?? []).map((a) => [a.decisionId, a]),
  );

  // Events that are not decisions, in time order, each printed just before
  // the first decision at or after it.
  const events = [
    ...(options.policyChanges ?? []).map((change) => ({
      at: change.timestamp,
      line: policyChangeLine(change),
    })),
    ...(options.rejections ?? []).map((rejection) => ({
      at: rejection.timestamp,
      line: rejectionLine(rejection),
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  let nextEvent = 0;

  const lines: string[] = [];
  for (const entry of entries) {
    while (nextEvent < events.length && events[nextEvent]!.at <= entry.timestamp) {
      lines.push(events[nextEvent]!.line);
      nextEvent += 1;
    }
    const icon = STATUS_ICON[entry.response.status];
    const money = amountText(entry.request);
    const amount = money !== undefined ? ` ${money}` : "";
    const resolution = approvalMap.get(entry.decisionId);
    const resolutionTag = resolution
      ? `  [${resolution.verdict === "approved" ? "✓" : "✗"} ${resolution.verdict}]`
      : "";
    lines.push(
      `${icon}  ${entry.decisionId}  ${entry.request.actor}  ${entry.request.action}  ${entry.request.resource}${amount}  ${formatAge(entry.timestamp)}${resolutionTag}`,
    );
  }

  for (; nextEvent < events.length; nextEvent += 1) lines.push(events[nextEvent]!.line);

  const approved = entries.filter((e) => e.response.status === "approved").length;
  const denied = entries.filter((e) => e.response.status === "denied").length;
  const pending = entries.filter((e) => e.response.status === "pending_approval").length;
  const resolved = [...approvalMap.values()].filter((a) =>
    entries.some((e) => e.decisionId === a.decisionId),
  ).length;
  lines.push("");
  let summary = `${entries.length} total · ${approved} approved · ${denied} denied · ${pending} pending`;
  if (resolved > 0) summary += ` · ${resolved} resolved`;
  lines.push(summary);

  return lines.join("\n");
}

/** `sha256:` and the first 12 hex digits: enough to tell two policies apart. */
function shortHash(hash: string): string {
  return hash.startsWith("sha256:") ? `sha256:${hash.slice(7, 19)}` : hash.slice(0, 19);
}

function policyChangeLine(change: PolicyChangeEntry): string {
  const what =
    change.previousHash === null
      ? `POLICY RECORDED  ${shortHash(change.policyHash)}`
      : `POLICY CHANGED  ${shortHash(change.previousHash)} → ${shortHash(change.policyHash)}`;
  return `⟳  ${what}  ${formatAge(change.timestamp)}`;
}

function rejectionLine(rejection: ApprovalRejectedEntry): string {
  const verb = rejection.verdict === "approved" ? "approve" : "deny";
  const who = rejection.via ?? "an answer with no identity";
  const why = rejection.reason.includes("is not an approver")
    ? `not an approver${rejection.reason.slice(rejection.reason.indexOf(" (needs:"))}`
    : rejection.reason;
  return `⊘  REFUSED ANSWER  ${rejection.decisionId}  ${who} tried to ${verb}: ${why}  ${formatAge(rejection.timestamp)}`;
}

/** The policy warnings, as a footer; empty when there are none. */
export function formatPolicyWarnings(warnings: readonly PolicyWarning[]): string {
  if (warnings.length === 0) return "";
  return ["⚠ Policy warnings:", ...warnings.map((w) => `  • ${w.text}`)].join("\n");
}

export function formatStatus(
  entries: LedgerEntry[],
  approvals: ApprovalEntry[] = [],
  openGrants: readonly OpenGrant[] = [],
  grantTtlSeconds: number = DEFAULT_GRANT_TTL_SECONDS,
): string {
  const actioned = new Set(approvals.map((a) => a.decisionId));
  const pending = entries.filter(
    (e) =>
      e.response.status === "pending_approval" && !actioned.has(e.decisionId),
  );
  const last = entries.at(-1);
  const lines: string[] = [];

  if (pending.length === 0) {
    lines.push("No pending approvals.");
  } else {
    lines.push(`${pending.length} pending approval${pending.length === 1 ? "" : "s"}:`);
    for (const entry of pending) {
      const money = amountText(entry.request);
      const amount = money !== undefined ? ` · ${money}` : "";
      lines.push("");
      lines.push(`  ◷  ${entry.decisionId}`);
      lines.push(`     ${entry.request.actor} · ${entry.request.action} · ${entry.request.resource}${amount} · ${formatAge(entry.timestamp)}`);
      for (const detail of detailLines(entry.request, { amount: false })) {
        lines.push(`     ${detail}`);
      }
      for (const reason of entry.response.reasons) {
        lines.push(`     • ${reason.text}`);
      }
      lines.push(`     → shotoku approve ${entry.decisionId}  |  shotoku deny ${entry.decisionId}`);
    }
  }

  // Without this an approved grant is invisible: getPendingApprovals excludes it
  // and nothing else mentions it, so the natural next thought after approving is
  // "I approved it, now what?" -- the same confusion grants exist to remove.
  const live = openGrants.filter(
    (grant) => !isGrantExpired(grant, grantTtlSeconds, new Date()),
  );

  if (live.length > 0) {
    lines.push("");
    lines.push(
      `${live.length} approval${live.length === 1 ? "" : "s"} waiting to be used by the agent:`,
    );
    for (const grant of live) {
      const source = entries.find((e) => e.decisionId === grant.decisionId);
      const what = source
        ? `${source.request.actor} · ${source.request.resource}`
        : grant.decisionId;
      lines.push(`  ✓  ${what} · ${formatGrantExpiry(grant, grantTtlSeconds)}`);
    }
    lines.push("  Each is good for one matching call. Retrying anything else asks again.");
  }

  if (last) {
    lines.push("");
    lines.push(`Last decision: ${STATUS_ICON[last.response.status]} ${last.decisionId}  ${formatDateTime(last.timestamp)}`);
  }

  return lines.join("\n");
}

export function formatApproval(entry: ApprovalEntry): string {
  const verb = entry.verdict === "approved" ? "✓ Approved" : "✗ Denied";
  return `${verb}. Recorded as ${entry.approvalId}.`;
}

export function formatDecision(
  entry: LedgerEntry,
  approval?: ApprovalEntry,
): string {
  const lines: string[] = [];
  const icon = STATUS_ICON[entry.response.status];

  lines.push(`${icon} ${entry.response.status.toUpperCase().replace("_", " ")}  ${entry.decisionId}`);
  lines.push("");
  lines.push(`  Actor:    ${entry.request.actor}`);
  lines.push(`  Action:   ${entry.request.action}`);
  lines.push(`  Resource: ${entry.request.resource}`);
  const money = amountText(entry.request);
  if (money !== undefined) lines.push(`  Amount:   ${money}`);
  for (const detail of detailLines(entry.request, { amount: false })) {
    lines.push(`  ${detail}`);
  }
  if (entry.request.rail) lines.push(`  Rail:     ${entry.request.rail}`);
  lines.push(`  Time:     ${formatDateTime(entry.timestamp)}`);
  if (entry.policyHash) lines.push(`  Policy:   ${shortHash(entry.policyHash)}`);
  if (entry.approvers) lines.push(`  Approvers: ${entry.approvers.join(", ")}`);
  lines.push("");
  lines.push("  Reasons:");
  for (const reason of entry.response.reasons) {
    lines.push(`    • ${reason.text}`);
  }

  if (approval) {
    const resIcon = approval.verdict === "approved" ? "✓" : "✗";
    lines.push("");
    lines.push(
      `  Resolution: ${resIcon} ${approval.verdict} (${approval.approvalId}) at ${formatDateTime(approval.timestamp)}`,
    );
  } else if (entry.response.explanation.hint) {
    lines.push("");
    lines.push(`  → Run: ${entry.response.explanation.hint}`);
  }

  return lines.join("\n");
}

export function formatResponse(response: AuthorizeResponse): string {
  const { status, decisionId, reasons, timestamp } = response;

  const lines: string[] = [];

  if (status === "approved") {
    lines.push(`${APPROVED}  ${decisionId}`);
    for (const reason of reasons) {
      lines.push(`  • ${reason.text}`);
    }
    if (response.receipt !== undefined) {
      lines.push(`  Receipt: ${response.receipt}`);
    }
    lines.push(`  Recorded at ${formatTime(timestamp)}`);
  } else if (status === "denied") {
    lines.push(`${DENIED}  ${decisionId}`);
    for (const reason of reasons) {
      lines.push(`  • ${reason.text}`);
    }
  } else {
    lines.push(`${PENDING}  ${decisionId}`);
    for (const reason of reasons) {
      lines.push(`  • ${reason.text}`);
    }
    if (response.explanation.hint) {
      lines.push(`  → Run: ${response.explanation.hint}`);
    }
  }

  return lines.join("\n");
}

export function formatError(message: string): string {
  return `✗ Error: ${message}`;
}

/**
 * Answers "which files am I actually talking to, and what decided that".
 *
 * Every path in Shotoku used to be inferred silently, so a ledger that resolved
 * somewhere unexpected looked identical to a ledger with nothing in it. This
 * command is the one place that difference is visible.
 */
export async function formatWhere(
  paths: ShotokuPaths,
  cwd: string,
): Promise<string> {
  const lines: string[] = [];

  lines.push(`Working directory  ${cwd}`);
  lines.push(`Shotoku home       ${paths.home}`);
  lines.push(
    `Config file        ${paths.configPath ?? "none found (searched this directory and its parents)"}`,
  );
  lines.push("");

  for (const [label, resolved] of [
    ["Policy", paths.policy],
    ["Ledger", paths.ledger],
  ] as const) {
    const present = await fileExists(resolved.path);
    lines.push(`${label}`);
    lines.push(`  path    ${resolved.path}`);
    lines.push(`  from    ${describePathSource(resolved)}`);
    lines.push(`  status  ${present ? "exists" : "does not exist yet"}`);
    lines.push("");
  }

  lines.push("Every Shotoku process resolves the same way. If the MCP server and");
  lines.push("this command disagree, compare their environments first.");

  return lines.join("\n");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}


function formatGrantExpiry(grant: OpenGrant, ttlSeconds: number): string {
  const expiresAt = new Date(grant.approvedAt).getTime() + ttlSeconds * 1_000;
  const remaining = Math.max(0, expiresAt - Date.now());
  const minutes = Math.floor(remaining / 60_000);

  if (minutes >= 1) return `expires in ${minutes}m`;
  return `expires in ${Math.floor(remaining / 1_000)}s`;
}

/**
 * A one-line warning for `shotoku history` when a chained ledger has no
 * anchor. Deleting the anchor is the obvious way around truncation detection,
 * so its absence is worth saying out loud. Ledgers not written since anchors
 * existed get one on their next decision.
 */
export function formatAnchorNotice(report: LedgerIntegrityReport): string | undefined {
  if (report.anchor !== "missing") return undefined;
  if (report.recordCount === report.legacyRecordCount) return undefined;
  return "⚠ No ledger anchor: deleted final records cannot be detected. It is recreated on the next decision.";
}
