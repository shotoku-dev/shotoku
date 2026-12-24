import { describe, it, expect } from "vitest";
import {
  formatDecision,
  formatHistoryTable,
  formatPolicyWarnings,
  formatStatus,
} from "../format.js";
import type {
  ApprovalEntry,
  ApprovalRejectedEntry,
  LedgerEntry,
  PolicyChangeEntry,
} from "@shotoku/core";

function makeEntry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    decisionId: "dec_001",
    timestamp: new Date("2026-06-18T10:00:00.000Z").toISOString(),
    request: { actor: "agent-1", action: "purchase", resource: "openai.com", amount: 20 },
    response: {
      approved: true,
      status: "approved",
      reasons: [{ type: "policy_match", text: "openai.com matched rule" }],
      explanation: { summary: "openai.com matched rule" },
      decisionId: "dec_001",
      timestamp: new Date("2026-06-18T10:00:00.000Z").toISOString(),
    },
    ...overrides,
  };
}

describe("formatHistoryTable", () => {
  it("returns empty state message when no entries", () => {
    expect(formatHistoryTable([])).toBe("No decisions found.");
  });

  it("includes filter context in empty state message", () => {
    expect(formatHistoryTable([], { actor: "unknown-agent" })).toContain("unknown-agent");
    expect(formatHistoryTable([], { status: "denied" })).toContain("denied");
    expect(formatHistoryTable([], { since: "24h" })).toContain("24h");
  });

  it("shows resolution tag for actioned pending entries", () => {
    const pending = makeEntry({
      decisionId: "dec_p1",
      response: {
        ...makeEntry().response,
        approved: false,
        status: "pending_approval",
        decisionId: "dec_p1",
      },
    });
    const approval: ApprovalEntry = {
      kind: "approval",
      approvalId: "apr_001",
      decisionId: "dec_p1",
      verdict: "approved",
      timestamp: new Date().toISOString(),
    };
    const out = formatHistoryTable([pending], { approvals: [approval] });
    expect(out).toContain("[✓ approved]");
  });

  it("shows resolved count in summary when approvals present", () => {
    const pending = makeEntry({
      decisionId: "dec_p1",
      response: {
        ...makeEntry().response,
        approved: false,
        status: "pending_approval",
        decisionId: "dec_p1",
      },
    });
    const approval: ApprovalEntry = {
      kind: "approval",
      approvalId: "apr_001",
      decisionId: "dec_p1",
      verdict: "denied",
      timestamp: new Date().toISOString(),
    };
    const out = formatHistoryTable([pending], { approvals: [approval] });
    expect(out).toContain("1 resolved");
  });

  it("renders ✓ icon for approved entries", () => {
    const out = formatHistoryTable([makeEntry()]);
    expect(out).toContain("✓");
    expect(out).toContain("dec_001");
    expect(out).toContain("agent-1");
    expect(out).toContain("openai.com");
  });

  it("renders ✗ icon for denied entries", () => {
    const entry = makeEntry({
      decisionId: "dec_002",
      response: {
        ...makeEntry().response,
        approved: false,
        status: "denied",
        decisionId: "dec_002",
      },
    });
    expect(formatHistoryTable([entry])).toContain("✗");
  });

  it("renders ◷ icon for pending entries", () => {
    const entry = makeEntry({
      decisionId: "dec_003",
      response: {
        ...makeEntry().response,
        approved: false,
        status: "pending_approval",
        decisionId: "dec_003",
      },
    });
    expect(formatHistoryTable([entry])).toContain("◷");
  });

  it("renders summary line with counts", () => {
    const approved = makeEntry({ decisionId: "dec_001" });
    const denied = makeEntry({
      decisionId: "dec_002",
      response: { ...makeEntry().response, approved: false, status: "denied", decisionId: "dec_002" },
    });
    const out = formatHistoryTable([approved, denied]);
    expect(out).toContain("2 total");
    expect(out).toContain("1 approved");
    expect(out).toContain("1 denied");
    expect(out).toContain("0 pending");
  });
});

describe("formatStatus", () => {
  it("shows no pending message when empty", () => {
    expect(formatStatus([])).toContain("No pending approvals.");
  });

  it("shows pending count, entry detail, and approve/deny hints", () => {
    const pending = makeEntry({
      decisionId: "dec_p1",
      response: {
        ...makeEntry().response,
        approved: false,
        status: "pending_approval",
        decisionId: "dec_p1",
        reasons: [{ type: "escalated", text: "vendor not on allowlist" }],
        explanation: { summary: "vendor not on allowlist", hint: "shotoku approve dec_p1" },
      },
    });
    const out = formatStatus([pending]);
    expect(out).toContain("1 pending approval");
    expect(out).toContain("dec_p1");
    expect(out).toContain("agent-1");
    expect(out).toContain("purchase");
    expect(out).toContain("openai.com");
    expect(out).toContain("vendor not on allowlist");
    expect(out).toContain("shotoku approve dec_p1");
    expect(out).toContain("shotoku deny dec_p1");
  });

  it("hides actioned pending entries when approvals are passed", () => {
    const pending = makeEntry({
      decisionId: "dec_p1",
      response: {
        ...makeEntry().response,
        approved: false,
        status: "pending_approval",
        decisionId: "dec_p1",
      },
    });
    const approval: import("@shotoku/core").ApprovalEntry = {
      kind: "approval",
      approvalId: "apr_001",
      decisionId: "dec_p1",
      verdict: "approved",
      timestamp: new Date().toISOString(),
    };
    const out = formatStatus([pending], [approval]);
    expect(out).toContain("No pending approvals.");
  });

  it("shows last decision", () => {
    const out = formatStatus([makeEntry()]);
    expect(out).toContain("Last decision:");
    expect(out).toContain("dec_001");
  });
});

describe("formatDecision", () => {
  it("shows actor, action, resource, and reasons", () => {
    const out = formatDecision(makeEntry());
    expect(out).toContain("agent-1");
    expect(out).toContain("purchase");
    expect(out).toContain("openai.com");
    expect(out).toContain("openai.com matched rule");
  });

  it("shows amount when present", () => {
    expect(formatDecision(makeEntry())).toContain("$20");
  });

  it("shows approve hint for pending decisions", () => {
    const entry = makeEntry({
      decisionId: "dec_p1",
      response: {
        ...makeEntry().response,
        approved: false,
        status: "pending_approval",
        decisionId: "dec_p1",
        reasons: [{ type: "escalated", text: "vendor not on allowlist" }],
        explanation: { summary: "vendor not on allowlist", hint: "shotoku approve dec_p1" },
      },
    });
    const out = formatDecision(entry);
    expect(out).toContain("shotoku approve dec_p1");
  });
});

describe("formatAnchorNotice", () => {
  it("warns when a chained ledger has no anchor", async () => {
    const { formatAnchorNotice } = await import("../format.js");
    expect(
      formatAnchorNotice({ recordCount: 5, legacyRecordCount: 0, headHash: "h", anchor: "missing" }),
    ).toBe(
      "⚠ No ledger anchor: deleted final records cannot be detected. It is recreated on the next decision.",
    );
  });

  it("says nothing when the anchor is there, or the ledger is empty or all legacy", async () => {
    const { formatAnchorNotice } = await import("../format.js");
    expect(formatAnchorNotice({ recordCount: 5, legacyRecordCount: 0, headHash: "h", anchor: "signed" })).toBeUndefined();
    expect(formatAnchorNotice({ recordCount: 0, legacyRecordCount: 0, headHash: "h", anchor: "missing" })).toBeUndefined();
    expect(formatAnchorNotice({ recordCount: 3, legacyRecordCount: 3, headHash: "h", anchor: "missing" })).toBeUndefined();
  });
});

describe("policy changes and refused answers in history", () => {
  const change = (previousHash: string | null, at: string): PolicyChangeEntry => ({
    kind: "policy_change",
    changeId: "pol_1",
    timestamp: at,
    previousHash,
    policyHash: "sha256:cd34cd34cd34cd34cd34",
  });

  it("puts a policy change between the decisions it separates", () => {
    const refused = makeEntry({ decisionId: "dec_a", timestamp: "2026-06-18T10:00:00.000Z" });
    const approved = makeEntry({ decisionId: "dec_b", timestamp: "2026-06-18T11:00:00.000Z" });
    const lines = formatHistoryTable([refused, approved], {
      policyChanges: [change("sha256:ab12ab12ab12ab12ab12", "2026-06-18T11:00:00.000Z")],
    }).split("\n");

    expect(lines[0]).toContain("dec_a");
    expect(lines[1]).toMatch(/^⟳ {2}POLICY CHANGED {2}sha256:ab12ab12ab12 → sha256:cd34cd34cd34 {2}.* ago$/);
    expect(lines[2]).toContain("dec_b");
  });

  it("names the first fingerprint a ledger records", () => {
    const out = formatHistoryTable([makeEntry()], {
      policyChanges: [change(null, "2026-06-18T10:00:00.000Z")],
    });
    expect(out.split("\n")[0]).toMatch(/^⟳ {2}POLICY RECORDED {2}sha256:cd34cd34cd34 {2}/);
  });

  it("shows an answer refused for its identity", () => {
    const rejection: ApprovalRejectedEntry = {
      kind: "approval_rejected",
      attemptId: "atr_1",
      decisionId: "dec_001",
      verdict: "approved",
      via: "telegram:444",
      reason: "telegram:444 is not an approver for this decision (needs: cfo)",
      timestamp: "2026-06-18T10:05:00.000Z",
    };
    const out = formatHistoryTable([makeEntry()], { rejections: [rejection] });
    expect(out).toContain(
      "⊘  REFUSED ANSWER  dec_001  telegram:444 tried to approve: not an approver (needs: cfo)",
    );
  });

  it("shows the policy fingerprint and approvers of a decision", () => {
    const out = formatDecision(
      makeEntry({ policyHash: "sha256:cd34cd34cd34cd34", approvers: ["cfo", "cli:ops@desk"] }),
    );
    expect(out).toContain("  Policy:   sha256:cd34cd34cd34");
    expect(out).toContain("  Approvers: cfo, cli:ops@desk");
  });
});

describe("formatPolicyWarnings", () => {
  it("prints nothing without warnings", () => {
    expect(formatPolicyWarnings([])).toBe("");
  });

  it("lists each warning under one heading", () => {
    expect(
      formatPolicyWarnings([
        { code: "no_approvers", text: "rules[2] (notes__delete) can ask a human but has no approvers" },
      ]),
    ).toBe("⚠ Policy warnings:\n  • rules[2] (notes__delete) can ask a human but has no approvers");
  });
});
