import { describe, expect, it } from "vitest";
import type { DoctorReport, Finding } from "../doctor/check.js";
import { formatDoctor } from "../doctor/format.js";

const report = (...findings: Finding[]): DoctorReport => ({ user: "issa", findings });

describe("formatDoctor", () => {
  it("leads with the verdict and what the agent can do", () => {
    const text = formatDoctor(
      report({
        subject: "Policy",
        reach: "reachable",
        path: "/home/issa/shotoku/policy.yaml",
        notes: ["Writable: the agent can change its own limits."],
      }),
    );

    expect(text.split("\n")[0]).toBe("✗ NOT ENFORCED  for an agent with a terminal running as issa");
    expect(text).toContain("  ✗ Policy  /home/issa/shotoku/policy.yaml");
    expect(text).toContain("Writable: the agent can change its own limits.");
    expect(text).toContain("→ ");
  });

  it("asks for the real paths when the check is incomplete", () => {
    const text = formatDoctor(report({ subject: "Ledger", reach: "unknown", notes: ["Not found."] }));
    expect(text.split("\n")[0]).toMatch(/^◷ INCOMPLETE/);
    expect(text).toContain("--policy <path> --ledger <path> --upstreams <path>");
  });

  it("says what a pass does not cover", () => {
    const text = formatDoctor(report({ subject: "Ledger", reach: "out_of_reach", notes: [] }));
    expect(text.split("\n")[0]).toMatch(/^✓ OUT OF REACH/);
    expect(text).toContain("Not checked:");
    expect(text).toContain("admin rights");
  });
});
